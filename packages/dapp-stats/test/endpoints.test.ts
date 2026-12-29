import { createRpc, type Hex } from "@globalmpc/evm-log-walker";
import { describe, expect, it } from "vitest";
import { runDappStats } from "../src/cli/dapp-stats.js";
import { ZERO_ADDRESS } from "../src/hex.js";
import { maskedFetch, publishableLabel } from "../src/endpoints.js";
import { computeReport, connectSameChain } from "../src/index.js";
import { createSecretMask, maskUrls } from "../src/redact.js";
import { TRANSFER_TOPIC } from "../src/transfers.js";
import { createFakeChain, DEFAULT_ADDRESS } from "./fake-chain.js";

const W1: Hex = "0x1111111111111111111111111111111111111111";
const HASH: Hex = `0x${"1".repeat(64)}`;
const KEY = "not-a-real-key-for-tests";
const KEYED = [
  `https://rpc.example/v2/${KEY}`,
  `https://${KEY}.rpc.example/`,
  `https://rpc.example/?apikey=${KEY}`,
];

function chain(chainId: number) {
  return createFakeChain({
    chainId,
    head: 10,
    transfers: [{ blockNumber: 10, transactionHash: HASH, logIndex: 0, from: ZERO_ADDRESS, to: W1, value: 100n }],
    transactions: new Map([[HASH, { from: W1, blockNumber: 10, gasPrice: 1n }]]),
  });
}

function capture(fetch: typeof globalThis.fetch) {
  const out: string[] = [];
  const err: string[] = [];
  const files = new Map<string, string>();
  return {
    out,
    err,
    files,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      fetch,
      env: {},
      mkdir: (async () => undefined) as unknown as typeof import("node:fs/promises").mkdir,
      writeFile: (async (path: unknown, data: unknown) => {
        files.set(String(path), String(data));
      }) as unknown as typeof import("node:fs/promises").writeFile,
    },
  };
}

/** Answers `eth_chainId` and then fails every other call the way `fail` says. */
function failingAfterChainId(fail: (url: string) => Response): typeof globalThis.fetch {
  return async (input, init) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string };
    if (body.method !== "eth_chainId") return fail(String(input));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x38" }));
  };
}

const rpcError = (message: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message, data: message } }));

describe("endpoints on different chains", () => {
  const first = chain(56);
  const second = chain(1);
  /** The first endpoint answers its chain id and then goes down; the second is on another chain. */
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (!String(input).startsWith("http://a")) return second.fetch(input, init);
    if (String(init?.body).includes("eth_chainId")) return first.fetch(input, init);
    throw new Error("down");
  };

  it("are refused before anything is read", async () => {
    await expect(connectSameChain({ urls: ["http://a", "http://b"], fetch })).rejects.toThrow("endpoint-1: 56, endpoint-2: 1");
  });

  it("make the command fail without writing a report", async () => {
    const { err, files, io } = capture(fetch);
    expect(await runDappStats([DEFAULT_ADDRESS, "--rpc", "http://a", "--rpc", "http://b", "--out", "/tmp/out", "--from", "0"], io)).toBe(2);
    expect(err.join("\n")).toContain("E_INVALID_ARGUMENT: the endpoints are on different chains");
    expect(files.size).toBe(0);
  });

  it("cannot be slipped past with a plain createRpc client", async () => {
    const rpc = createRpc({ urls: ["http://a", "http://b"], fetch });
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toThrow("connectSameChain");
  });

  it("allows fallbacks on one chain, sending each request to the real address", async () => {
    const seen: string[] = [];
    const same = chain(56);
    const { rpc, chainId } = await connectSameChain({
      urls: KEYED,
      fetch: async (input, init) => {
        seen.push(String(input));
        return same.fetch(input, init);
      },
    });
    expect(chainId).toBe(56);
    expect(seen).toEqual(KEYED);
    expect(rpc.urls).toEqual(["https://endpoint-1.invalid", "https://endpoint-2.invalid", "https://endpoint-3.invalid"]);
    const report = await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 });
    expect(report.days[0]?.source.rpc).toBe("endpoint-1, endpoint-2, endpoint-3");
  });
});

describe("keys", () => {
  const failures: [string, (url: string) => Response][] = [
    ["a JSON-RPC error echoing the key", () => rpcError(`invalid api key ${KEY}`)],
    ["an error echoing the whole address", (url) => rpcError(`cannot serve ${url}`)],
    ["an error echoing part of the key", () => rpcError(`unknown key ${KEY.slice(0, 12)}`)],
    ["a key cut by the length limit", () => rpcError(`${"x ".repeat(95)}${KEY}`)],
    ["a plain-text HTTP refusal", () => new Response(`no such key: ${KEY.toUpperCase()}`, { status: 401 })],
  ];

  describe.each(KEYED)("in %s", (url) => {
    it.each(failures)("are not printed after %s", async (_name, fail) => {
      const { out, err, io } = capture(failingAfterChainId(fail));
      expect(await runDappStats([DEFAULT_ADDRESS, "--rpc", url, "--out", "/tmp/out", "--from", "0"], io)).toBe(2);
      const printed = [...out, ...err].join("\n").toLowerCase();
      expect(printed).toContain("endpoint-1");
      expect(printed).not.toContain(KEY.slice(0, 8).toLowerCase());
    });

    it("do not reach the written files", async () => {
      const { files, io } = capture(chain(56).fetch);
      expect(await runDappStats([DEFAULT_ADDRESS, "--rpc", url, "--out", "/tmp/out", "--from", "0"], io)).toBe(0);
      expect(files.size).toBe(2);
      for (const content of files.values()) expect(content.toLowerCase()).not.toContain(KEY.toLowerCase());
    });
  });

  it("are masked in an error whose property name is written with an escape", async () => {
    // Valid JSON that parses to `error` without the text ever containing `"error"`.
    const escaped = () => new Response(`{"jsonrpc":"2.0","id":1,"\\u0065rror":{"code":-32000,"message":"invalid api key ${KEY}"}}`);
    const { rpc } = await connectSameChain({ urls: KEYED[0]!, fetch: failingAfterChainId(escaped), retries: 0 });
    const error = (await rpc.call("eth_blockNumber", []).catch((thrown: unknown) => thrown)) as Error;
    expect(error.message).toContain("invalid api key [redacted]");
    expect(JSON.stringify(error.cause)).not.toContain(KEY);
  });

  it("are not carried by a transport failure, its cause included", async () => {
    const fetch: typeof globalThis.fetch = async (input) => {
      throw new TypeError("fetch failed", { cause: new Error(`getaddrinfo ENOTFOUND ${new URL(String(input)).hostname}`) });
    };
    const error = await connectSameChain({ urls: KEYED[1]!, fetch, retries: 0 }).catch((thrown: unknown) => thrown as Error);
    const everything = `${(error as Error).stack} ${String(((error as Error).cause as Error | undefined)?.stack)}`;
    expect(everything.toLowerCase()).not.toContain(KEY.toLowerCase());
    expect(everything).toContain("ENOTFOUND [redacted]");
  });

  it("in a header are masked", () => {
    const mask = createSecretMask([{ url: "https://rpc.example", headers: { authorization: `Bearer ${KEY}` } }]);
    expect(mask(`bad token ${KEY}`)).toBe("bad token [redacted]");
  });

  it("are not echoed by a usage error", async () => {
    const { err, io } = capture(chain(56).fetch);
    expect(await runDappStats([DEFAULT_ADDRESS, KEYED[0]!, "--out", "/tmp/out"], io)).toBe(1);
    expect(err.join("\n")).not.toContain(KEY);
  });

  it("do not stop the walker adapting to a range limit", async () => {
    const working = chain(56);
    let refused = false;
    const { rpc } = await connectSameChain({
      urls: KEYED[0]!,
      fetch: async (input, init) => {
        if (!refused && String(init?.body).includes("eth_getLogs")) {
          refused = true;
          return rpcError("block range is too large");
        }
        return working.fetch(input, init);
      },
    });
    const report = await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 });
    expect(report.days.at(-1)).toBeDefined();
    expect(refused).toBe(true);
  });
});

describe("unsupported input", () => {
  it.each([0, -1, 1.5, Number.NaN])("refuses days: %s before any call", async (days) => {
    const fake = chain(56);
    const rpc = createRpc({ urls: "http://a", fetch: fake.fetch });
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, days })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    expect(fake.calls).toHaveLength(0);
  });

  it("names a contract with four-topic Transfer events as unsupported", async () => {
    const fake = chain(56);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await fake.fetch(input, init);
      if (!String(init?.body).includes("eth_getLogs")) return response;
      const body = (await response.json()) as { result: { topics: string[] }[] };
      for (const log of body.result) log.topics = [TRANSFER_TOPIC, log.topics[1]!, log.topics[2]!, HASH];
      return new Response(JSON.stringify(body));
    };
    const rpc = createRpc({ urls: "http://a", fetch });
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toMatchObject({ code: "E_UNSUPPORTED_CONTRACT" });
  });
});

describe("keys, in every place a provider can put them", () => {
  it("are masked in the whole body of an HTTP refusal whose error is null", async () => {
    const refusal = () => new Response(JSON.stringify({ error: null, message: `invalid api key ${KEY}` }), { status: 401 });
    const { rpc } = await connectSameChain({ urls: KEYED[0]!, fetch: failingAfterChainId(refusal), retries: 0 });
    const error = (await rpc.call("eth_blockNumber", []).catch((thrown: unknown) => thrown)) as Error;
    expect(`${error.message} ${error.stack} ${JSON.stringify(error.cause)}`.toLowerCase()).not.toContain(KEY.toLowerCase());
    expect(error.message).toContain("[redacted]");
  });

  it("are not quoted when a chain id answer is not a chain id", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: `auth failed for ${KEY}` }));
    };
    const error = (await connectSameChain({ urls: KEYED[0]!, fetch, retries: 0 }).catch((thrown: unknown) => thrown)) as Error;
    expect(error).toMatchObject({ code: "E_INVALID_ARGUMENT" });
    expect(error.message).toContain("endpoint-1");
    expect(`${error.stack} ${String(error.cause)}`).not.toContain(KEY);
  });

  it("are not carried by a body that fails while it is read", async () => {
    const fetch: typeof globalThis.fetch = async (input) =>
      new Response(new ReadableStream({ start: (controller) => controller.error(new Error(`socket closed reading ${String(input)}`)) }));
    const error = (await connectSameChain({ urls: KEYED[0]!, fetch, retries: 0 }).catch((thrown: unknown) => thrown)) as Error;
    const everything = `${error.message} ${error.stack} ${String((error.cause as Error | undefined)?.stack)}`;
    expect(everything).not.toContain(KEY);
  });

  it("are masked when short, as a path segment or a subdomain", () => {
    const mask = createSecretMask([{ url: "https://rpc.example/v2/KEY-ONE" }, { url: "https://k3y9.rpc.example/" }]);
    expect(mask("invalid api key KEY-ONE")).toBe("invalid api key [redacted]");
    expect(mask("unknown host k3y9")).toBe("unknown host [redacted]");
    expect(mask("route v2 is fine")).toBe("route v2 is fine");
    // The token after a header's scheme word is a secret on its own; the scheme word is not.
    const headerMask = createSecretMask([{ url: "https://rpc.example", headers: { authorization: "Bearer k3y9" } }]);
    expect(headerMask("token k3y9 rejected")).toBe("token [redacted] rejected");
    expect(headerMask("send a Bearer token")).toBe("send a Bearer token");
  });

  it("are checked and sent from headers copied before the first probe", async () => {
    const working = chain(56);
    const endpointHeaders = { "x-route": "chain-56" };
    const shared = { "x-api-key": "shared-key-1" };
    const sent: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      sent.push(`${new Headers(init?.headers).get("x-route")} ${new Headers(init?.headers).get("x-api-key")}`);
      endpointHeaders["x-route"] = "chain-1"; // the caller changes them while a check is pending
      shared["x-api-key"] = "changed";
      return working.fetch(input, init);
    };
    const { rpc } = await connectSameChain({ urls: [{ url: "https://a.example", headers: endpointHeaders }, "https://b.example"], headers: shared, fetch });
    await rpc.call("eth_chainId", []);
    expect(sent.every((line) => line === "chain-56 shared-key-1" || line === "null shared-key-1")).toBe(true);
    expect(sent.at(-1)).toBe("chain-56 shared-key-1");
  });
});

describe("a source label", () => {
  it.each([
    ["https://rpc.example/v1,archive?apikey=PRIVATE_TOKEN", "<url>"],
    ["https://a.example/k1, https://b.example/k2", "<url>, <url>"],
    ["https://a.example/k1,https://b.example/k2", "<url>,<url>"],
    ["primary (https://a.example/?key=PRIVATE_TOKEN).", "primary (<url>)."],
    ["https://rpc.example/team's-node?apikey=PRIVATE_TOKEN", "<url>"],
    ["https://rpc.example/customer's-node/v2/PRIVATE_TOKEN", "<url>"],
    ["'https://a.example/?key=PRIVATE_TOKEN'", "'<url>'"],
  ])("replaces each whole URL that is not an endpoint: %s", async (sourceLabel, expected) => {
    const rpc = createRpc({ urls: "http://a", fetch: chain(56).fetch });
    const report = await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0, sourceLabel });
    expect(report.days[0]?.source.rpc).toBe(expected);
    expect(JSON.stringify(report)).not.toContain("PRIVATE_TOKEN");
  });
});

describe("masking keeps what a refusal means", () => {
  const refusingFirstLogs = (answer: () => Response) => {
    const working = chain(56);
    let logCalls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(init?.body).includes("eth_getLogs") && ++logCalls === 1) return answer();
      return working.fetch(input, init);
    };
    return { fetch, logCalls: () => logCalls };
  };

  it("still retries a range limit whose wording an endpoint parameter would mask", async () => {
    const refusing = refusingFirstLogs(() => rpcError("block range"));
    const { rpc } = await connectSameChain({ urls: `https://rpc.example/?mode=range&apikey=${KEY}`, fetch: refusing.fetch, retries: 0 });
    const report = await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 });
    expect(report.days.at(-1)).toBeDefined();
    expect(refusing.logCalls()).toBeGreaterThan(1);
  });

  it("does not retry a rate limit whose wording an endpoint parameter would mask", async () => {
    const refusing = refusingFirstLogs(() => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "rate limit reached" } })));
    const { rpc } = await connectSameChain({ urls: `https://rpc.example/?tier=rate&apikey=${KEY}`, fetch: refusing.fetch, retries: 0 });
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toThrow(/limit or key problem, not the block range/);
    expect(refusing.logCalls()).toBe(1);
  });
});

describe("--days", () => {
  it("refuses a value too large to count with before any endpoint is asked", async () => {
    const fake = chain(56);
    const { err, io } = capture(fake.fetch);
    expect(await runDappStats([DEFAULT_ADDRESS, "--rpc", "http://a", "--out", "/tmp/out", "--days", "9007199254740992"], io)).toBe(1);
    expect(err.join("\n")).toContain("--days expects a positive integer");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("an apostrophe in a URL", () => {
  it("does not end it in a diagnostic, and a closing quote stays outside", () => {
    expect(maskUrls("cannot reach 'https://rpc.example/team's-node/PRIVATE_TOKEN'")).toBe("cannot reach '<url>'");
  });
});

describe("keys in a successful answer", () => {
  /** A connected client whose endpoint answers `method` with `result` once the chain is checked. */
  async function answering(url: string, method: string, result: (body: Record<string, unknown>) => unknown) {
    const working = chain(56);
    let connected = false;
    const { rpc } = await connectSameChain({
      urls: url,
      retries: 0,
      fetch: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as { id: number; method: string };
        if (connected && body.method === method) {
          const real = (await (await working.fetch(input, init)).json()) as Record<string, unknown>;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: result(real) }));
        }
        return working.fetch(input, init);
      },
    });
    connected = true;
    return rpc;
  }

  it("are not quoted when the walker cannot read a value", async () => {
    const rpc = await answering(KEYED[0]!, "eth_getBlockByNumber", (real) => ({ ...(real["result"] as object), number: `auth failed for ${KEY}` }));
    const error = (await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 }).catch((thrown: unknown) => thrown)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toContain(KEY);
  });

  it("are not quoted by a later chain id that is not one, and another chain is refused", async () => {
    const diagnostic = await answering(KEYED[0]!, "eth_chainId", () => `auth failed for ${KEY}`);
    const error = (await computeReport({ rpc: diagnostic, address: DEFAULT_ADDRESS, fromBlock: 0 }).catch((thrown: unknown) => thrown)) as Error;
    // The client's own check on its first request after connecting catches it first.
    expect(error.message).toContain("did not confirm its chain id");
    expect(`${error.message} ${error.stack}`).not.toContain(KEY);
    const moved = await answering(KEYED[0]!, "eth_chainId", () => "0x1");
    await expect(computeReport({ rpc: moved, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toThrow(/now serves chain 1, not 56/);
  });

  it("are masked when echoed as a number", async () => {
    const refusal = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "bad key", data: { key: 987654321 } } }));
    const { rpc } = await connectSameChain({ urls: "https://rpc.example/?apikey=987654321", fetch: failingAfterChainId(refusal), retries: 0 });
    const error = (await rpc.call("eth_blockNumber", []).catch((thrown: unknown) => thrown)) as Error;
    expect(JSON.stringify(error.cause)).not.toContain("987654321");
    expect(error).toMatchObject({ rpcCode: -32000 });
  });
});

describe("masking keeps the protocol and the meaning", () => {
  const refusingFirst = (method: string, answer: () => Response) => {
    const working = chain(56);
    let calls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(init?.body).includes(method) && ++calls === 1) return answer();
      return working.fetch(input, init);
    };
    return { fetch, calls: () => calls };
  };

  it("keeps the message field when an endpoint parameter is named like it", async () => {
    const refusing = refusingFirst("eth_getLogs", () => rpcError("block range too large"));
    const { rpc } = await connectSameChain({ urls: `https://rpc.example/?mode=message&apikey=${KEY}`, fetch: refusing.fetch, retries: 0 });
    expect((await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).days.at(-1)).toBeDefined();
    expect(refusing.calls()).toBeGreaterThan(1);
  });

  it("keeps a range limit's meaning in a message longer than the walker reads", async () => {
    const refusing = refusingFirst("eth_getLogs", () => rpcError(`block range ${"x".repeat(250)}`));
    const { rpc } = await connectSameChain({ urls: `https://rpc.example/?mode=range&apikey=${KEY}`, fetch: refusing.fetch, retries: 0 });
    expect((await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).days.at(-1)).toBeDefined();
    expect(refusing.calls()).toBeGreaterThan(1);
  });

  it("keeps an archive refusal's meaning when the endpoint is named archive", async () => {
    const refusing = refusingFirst("eth_getCode", () => rpcError("archive access required"));
    const { rpc } = await connectSameChain({ urls: `https://archive.rpc.example/${KEY}`, fetch: refusing.fetch, retries: 0 });
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS })).rejects.toMatchObject({ code: "E_NO_ARCHIVE_STATE" });
  });

  it("keeps its copy of the walker's no-archive wording identical to the walker's", async () => {
    const { readFile } = await import("node:fs/promises");
    const literal = (source: string, name: string) => new RegExp(String.raw`const ${name} = (\/.+\/[a-z]*);`).exec(source)?.[1];
    const walker = literal(await readFile(new URL("../../evm-log-walker/src/creation-block.ts", import.meta.url), "utf8"), "NO_ARCHIVE_PATTERN");
    const ours = literal(await readFile(new URL("../src/endpoints.ts", import.meta.url), "utf8"), "NO_ARCHIVE");
    expect(walker).toBeDefined();
    expect(ours).toBe(walker);
  });
});

describe("an answer's own fields", () => {
  it("are rebuilt from the protocol's only, so a forged top-level httpStatus does not reach the error", async () => {
    const forged = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, httpStatus: `key ${KEY}`, error: { code: -32000, message: "denied" } }));
    const { rpc } = await connectSameChain({ urls: KEYED[0]!, fetch: failingAfterChainId(forged), retries: 0 });
    const error = (await rpc.call("eth_blockNumber", []).catch((thrown: unknown) => thrown)) as Error & { httpStatus?: unknown };
    expect(error.httpStatus).toBeUndefined();
    expect(`${error.message} ${JSON.stringify(error)} ${JSON.stringify(error.cause)}`).not.toContain(KEY);
  });

  it("mask a numeric key in diagnostic fields named id or code", async () => {
    const echo = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "bad key", data: { id: 987654321, code: 987654321 } } }));
    const { rpc } = await connectSameChain({ urls: "https://rpc.example/?apikey=987654321", fetch: failingAfterChainId(echo), retries: 0 });
    const error = (await rpc.call("eth_blockNumber", []).catch((thrown: unknown) => thrown)) as Error;
    expect(JSON.stringify(error.cause)).not.toContain("987654321");
    expect(error).toMatchObject({ rpcCode: -32000 });
  });

  it("mask a query key written with a plus sign as sent", () => {
    const plus = ["abc123", "def456"].join("+");
    const mask = createSecretMask([{ url: `https://rpc.example/?apikey=${plus}` }]);
    expect(mask(`invalid key ${plus}`)).toBe("invalid key [redacted]");
  });
});

describe("a source label naming an endpoint the walker accepts", () => {
  it("is replaced whole even with a space in its path", async () => {
    const url = "https://rpc.example/team node/PRIVATE_TOKEN";
    const { rpc } = await connectSameChain({ urls: url, fetch: chain(56).fetch });
    const report = await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0, sourceLabel: `primary: ${url}` });
    expect(report.days[0]?.source.rpc).toBe("primary: endpoint-1");
  });

  it("keeps a built-in public endpoint's host, which holds no key", async () => {
    const { rpc } = await connectSameChain({ urls: "https://bsc-rpc.publicnode.com", fetch: chain(56).fetch });
    const report = await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0, sourceLabel: "bsc-rpc.publicnode.com" });
    expect(report.days[0]?.source.rpc).toBe("bsc-rpc.publicnode.com");
  });
});

describe("a fallback", () => {
  /** Two endpoints on chain 56 at the start; the first then stops serving logs. */
  function pair(secondLater: number) {
    const working = chain(56);
    let connected = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      const second = String(input).startsWith("https://b.example");
      if (connected && !second && body.method === "eth_getLogs") throw new TypeError("fetch failed");
      if (connected && second && body.method === "eth_chainId") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: `0x${secondLater.toString(16)}` }));
      }
      return working.fetch(input, init);
    };
    return { fetch, connect: () => (connected = true) };
  }

  it("that moved to another chain is not read from", async () => {
    const endpoints = pair(1);
    const { rpc } = await connectSameChain({ urls: ["https://a.example", "https://b.example"], fetch: endpoints.fetch, retries: 0 });
    endpoints.connect();
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toThrow(/endpoint-2 now serves chain 1, not 56/);
  });

  it("still on the same chain is read from", async () => {
    const endpoints = pair(56);
    const { rpc } = await connectSameChain({ urls: ["https://a.example", "https://b.example"], fetch: endpoints.fetch, retries: 0 });
    endpoints.connect();
    expect((await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).days.at(-1)).toBeDefined();
  });
});

describe("an HTTP refusal without an error object", () => {
  it("keeps a rate limit's meaning when an endpoint parameter would mask its wording", async () => {
    const working = chain(56);
    let logCalls = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(init?.body).includes("eth_getLogs") && ++logCalls === 1) return new Response(JSON.stringify({ message: "rate limit reached" }), { status: 403 });
      return working.fetch(input, init);
    };
    const { rpc } = await connectSameChain({ urls: `https://rpc.example/?tier=rate&apikey=${KEY}`, fetch, retries: 0 });
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toThrow(/not the block range/);
    expect(logCalls).toBe(1);
  });
});

describe("a four-topic log", () => {
  it("with another event's signature is malformed, not an unsupported contract", async () => {
    const fake = chain(56);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await fake.fetch(input, init);
      if (!String(init?.body).includes("eth_getLogs")) return response;
      const body = (await response.json()) as { result: { topics: string[] }[] };
      for (const log of body.result) log.topics = [HASH, log.topics[1]!, log.topics[2]!, HASH];
      return new Response(JSON.stringify(body));
    };
    const rpc = createRpc({ urls: "http://a", fetch });
    // The walker rejects a log off its topic filter before it reaches the report.
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toMatchObject({ code: "E_RPC" });
  });
});

describe("review: labels, codes, failover state, cut keys, topic case", () => {
  it("leaves a longer URL that starts with an endpoint's address whole for the URL scan", async () => {
    const { rpc } = await connectSameChain({ urls: "https://rpc.example", fetch: chain(56).fetch });
    for (const [label, expected] of [
      ["https://rpc.example/v2/PRIVATE_TOKEN", "<url>"],
      ["https://rpc.example", "endpoint-1"],
      ["from https://rpc.example.", "from endpoint-1."],
    ] as const) {
      const report = await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0, sourceLabel: label });
      expect(report.days[0]?.source.rpc).toBe(expected);
      expect(JSON.stringify(report)).not.toContain("PRIVATE_TOKEN");
    }
  });

  it("drops an error code that is a numeric key", async () => {
    const echo = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 987654321, message: "bad key" } }));
    const { rpc } = await connectSameChain({ urls: "https://rpc.example/?apikey=987654321", fetch: failingAfterChainId(echo), retries: 0 });
    const error = (await rpc.call("eth_blockNumber", []).catch((thrown: unknown) => thrown)) as Error & { rpcCode?: number };
    expect(error.rpcCode).toBeUndefined();
    expect(`${JSON.stringify(error)} ${JSON.stringify(error.cause)} ${error.message}`).not.toContain("987654321");
  });

  it("checks the last endpoint checked while connecting before it serves anything", async () => {
    const working = chain(56);
    let connected = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      const second = String(input).startsWith("https://b.example");
      if (connected && !second) throw new TypeError("fetch failed"); // the first stops answering
      if (connected && second && body.method === "eth_chainId") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x1" }));
      return working.fetch(input, init);
    };
    const { rpc } = await connectSameChain({ urls: ["https://a.example", "https://b.example"], fetch, retries: 0 });
    connected = true;
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toThrow(/endpoint-2 now serves chain 1, not 56/);
  });

  it("masks the start of a key the walker's length limit cut", async () => {
    const working = chain(56);
    let connected = false;
    const { rpc } = await connectSameChain({
      urls: KEYED[0]!,
      retries: 0,
      fetch: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as { id: number; method: string };
        if (connected && body.method === "eth_getBlockByNumber") {
          // Quoted as JSON and cut at 200 characters, this leaves the key's first seven.
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { number: `${"x".repeat(192)}${KEY}`, timestamp: "0x1" } }));
        }
        return working.fetch(input, init);
      },
    });
    connected = true;
    const error = (await computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 }).catch((thrown: unknown) => thrown)) as Error;
    expect(error.message).toContain("[truncated]");
    expect(error.message).not.toContain(KEY.slice(0, 7));
    expect(createSecretMask([{ url: KEYED[0]! }])(`value xxxx${KEY.slice(0, 5)} [truncated]`)).toBe("value xxxx[redacted] [truncated]");
  });

  it("calls a four-topic Transfer written in capitals an unsupported contract", async () => {
    const fake = chain(56);
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await fake.fetch(input, init);
      if (!String(init?.body).includes("eth_getLogs")) return response;
      const body = (await response.json()) as { result: { topics: string[] }[] };
      for (const log of body.result) log.topics = [`0x${TRANSFER_TOPIC.slice(2).toUpperCase()}`, log.topics[1]!, log.topics[2]!, HASH];
      return new Response(JSON.stringify(body));
    };
    const rpc = createRpc({ urls: "http://a", fetch });
    await expect(computeReport({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 })).rejects.toMatchObject({ code: "E_UNSUPPORTED_CONTRACT" });
  });

  it("rejects failover probes with non-ok HTTP status or JSON-RPC error even when result matches", async () => {
    const working = chain(56);
    let connected = false;
    let probeMode: "http503" | "rpcError" = "http503";
    let sentLogsToB = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      const second = String(input).startsWith("https://b.example");
      if (connected && !second) throw new TypeError("fetch failed");
      if (connected && second && body.method === "eth_chainId") {
        if (probeMode === "http503") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x38" }), { status: 503 });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "stale" }, result: "0x38" }));
      }
      if (connected && second && body.method === "eth_getLogs") sentLogsToB = true;
      return working.fetch(input, init);
    };
    const { rpc } = await connectSameChain({ urls: ["https://a.example", "https://b.example"], fetch, retries: 0 });
    connected = true;
    await expect(rpc.call("eth_getLogs", [])).rejects.toThrow(/endpoint-2 did not confirm its chain id/);
    expect(sentLogsToB).toBe(false);

    probeMode = "rpcError";
    await expect(rpc.call("eth_getLogs", [])).rejects.toThrow(/endpoint-2 did not confirm its chain id/);
    expect(sentLogsToB).toBe(false);
  });

  it("re-probes chain id on retry after a transport failure on the same endpoint", async () => {
    const working = chain(56);
    let connected = false;
    let phase: "initial" | "failLogs" | "movedToChain1" = "initial";
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      if (connected) {
        if (body.method === "eth_getLogs" && phase === "failLogs") {
          phase = "movedToChain1";
          return new Response("restarting", { status: 503 });
        }
        if (body.method === "eth_chainId" && phase === "movedToChain1") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x1" }));
        }
      }
      return working.fetch(input, init);
    };
    const { rpc } = await connectSameChain({ urls: ["https://a.example"], fetch, retries: 1, backoffMs: 0 });
    connected = true;
    await rpc.call("eth_getBlockByNumber", ["finalized", false]); // confirms https://a.example on chain 56
    phase = "failLogs";
    await expect(rpc.call("eth_getLogs", [])).rejects.toThrow(/endpoint-1 now serves chain 1, not 56/);
  });

  it("masks long uninterrupted text without [truncated] in linear time", () => {
    const mask = createSecretMask([{ url: KEYED[0]! }]);
    const huge = "a".repeat(100_000);
    const start = performance.now();
    expect(mask(huge)).toBe(huge);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("masks unrelated URLs with spaces or quotes in path and splits comma-separated known URLs", () => {
    const rpcSingle = createRpc({ urls: "http://a", fetch: chain(56).fetch });
    expect(publishableLabel(rpcSingle, "https://rpc.example/team node/PRIVATE_TOKEN")).toBe("<url>");
    expect(publishableLabel(rpcSingle, 'https://rpc.example/team"node/PRIVATE_TOKEN')).toBe("<url>");

    const rpcPair = createRpc({ urls: ["https://a.example", "https://b.example"], fetch: chain(56).fetch });
    expect(publishableLabel(rpcPair, "https://a.example,https://b.example")).toBe("endpoint-1,endpoint-2");
    expect(publishableLabel(rpcPair, "https://a.example, https://b.example")).toBe("endpoint-1, endpoint-2");
  });

  it("masks credentials embedded in structured headers such as Cookie and Digest", () => {
    const mask = createSecretMask([{ url: "https://rpc.example", headers: { Cookie: "a=1; session=abc123.def456" } }], {
      Authorization: 'Digest username="alice", nonce="dcd98b7102dd"',
    });
    expect(mask("rejected session abc123.def456 for dcd98b7102dd")).toBe("rejected session [redacted] for [redacted]");
  });

  it("converts non-string JSON-RPC error.message into a masked string instead of throwing TypeError", async () => {
    const echo = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: { reason: "denied", key: KEY } } }));
    const { rpc } = await connectSameChain({ urls: KEYED[0]!, fetch: failingAfterChainId(echo), retries: 0 });
    const error = (await rpc.call("eth_blockNumber", []).catch((thrown: unknown) => thrown)) as Error & { code?: string; rpcCode?: number };
    expect(error.code).toBe("E_RPC");
    expect(error.rpcCode).toBe(-32000);
    expect(error.message).toContain('"reason":"denied"');
    expect(error.message).not.toContain(KEY);
  });

  it("shares a single eth_chainId probe across concurrent requests and skips probes once confirmed", async () => {
    const working = chain(56);
    let connected = false;
    let probes = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (connected && body.method === "eth_chainId") probes += 1;
      return working.fetch(input, init);
    };
    const { rpc } = await connectSameChain({ urls: ["https://a.example"], fetch, retries: 0 });
    connected = true;
    await Promise.all(Array.from({ length: 8 }, () => rpc.call("eth_getBlockByNumber", ["finalized", false])));
    expect(probes).toBe(1);
    await Promise.all(Array.from({ length: 8 }, () => rpc.call("eth_getBlockByNumber", ["finalized", false])));
    expect(probes).toBe(1);
  });
});

describe("review: re-probe on every switch, one parse, foreign label URLs", () => {
  it("asks a confirmed fallback its chain again when the client comes back to it from another endpoint", async () => {
    const chainOf = new Map([
      ["https://a.example", "0x38"],
      ["https://b.example", "0x38"],
    ]);
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
    let sentToBOnChain1 = false;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const host = String(input);
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      const answer = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      if (body.method === "eth_chainId") return answer(chainOf.get(host));
      if (host === "https://a.example" && body.method === "eth_getBlockByNumber") {
        await slow;
        return answer(null);
      }
      if (host === "https://a.example" && body.method === "eth_gasPrice") return new Response("down", { status: 503 });
      if (host === "https://b.example" && chainOf.get(host) === "0x1") sentToBOnChain1 = true;
      return answer("0x1");
    };
    const { rpc } = await connectSameChain({ urls: ["https://a.example", "https://b.example"], fetch, retries: 0, backoffMs: 0 });
    await rpc.call("eth_blockNumber", []); // A probed and confirmed
    const pending = rpc.call("eth_getBlockByNumber", ["latest", false]); // still on A
    await rpc.call("eth_gasPrice", []); // A refuses; B probed and confirmed
    releaseSlow();
    await pending; // the slow call succeeds on A, so the client prefers A again
    chainOf.set("https://b.example", "0x1");
    await expect(rpc.call("eth_gasPrice", [])).rejects.toThrow(/endpoint-2 now serves chain 1, not 56/);
    expect(sentToBOnChain1).toBe(false);
  });

  it.each([
    ["a result", { jsonrpc: "2.0", id: 1, result: "0x38" }, 200],
    ["an error", { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "denied" } }, 200],
    ["a refused request", { message: "denied" }, 403],
  ] as const)("parses %s once in the wrapper", async (_kind, answer, status) => {
    const stub: typeof globalThis.fetch = async () => new Response(JSON.stringify(answer), { status });
    const wrapped = maskedFetch(stub, new Map(), createSecretMask([{ url: KEYED[0]! }]), {});
    const parse = JSON.parse;
    let calls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      calls += 1;
      return parse(...args);
    }) as typeof JSON.parse;
    try {
      await wrapped("https://endpoint-1.invalid", { method: "POST", body: "{}" });
    } finally {
      JSON.parse = parse;
    }
    expect(calls).toBe(1);
  });

  it("names a URL in the label that is not one of the client's endpoints <url>", async () => {
    const { rpc } = await connectSameChain({ urls: ["https://a.example", "https://b.example"], fetch: chain(56).fetch });
    expect(publishableLabel(rpc, "https://a.example, https://other.example/PRIVATE_TOKEN")).toBe("endpoint-1, <url>");
    expect(publishableLabel(rpc, "mirror https://other.example/x")).toBe("mirror <url>");
  });

  it("tolerates an unreachable endpoint at connect time when a fallback answers, and probes it if it recovers", async () => {
    const working56 = chain(56);
    const working1 = chain(1);
    let aUp = false;
    let bUp = true;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).startsWith("https://a.example")) {
        if (!aUp) return new Response("rate limited", { status: 429 });
        return working1.fetch(input, init);
      }
      if (!bUp) return new Response("down", { status: 503 });
      return working56.fetch(input, init);
    };
    const { rpc, chainId } = await connectSameChain({ urls: ["https://a.example", "https://b.example"], fetch, retries: 0 });
    expect(chainId).toBe(56);
    await expect(rpc.call("eth_getBlockByNumber", ["finalized", false])).resolves.toBeDefined();

    // If endpoint-1 recovers on a different chain, the per-request probe still catches it.
    aUp = true;
    bUp = false;
    await expect(rpc.call("eth_getBlockByNumber", ["finalized", false])).rejects.toThrow(/endpoint-1 now serves chain 1, not 56/);

    // Fails if no endpoint answers.
    await expect(connectSameChain({ urls: ["https://a.example"], fetch: async () => new Response("down", { status: 503 }), retries: 0 })).rejects.toThrow(
      /HTTP 503/,
    );
  });

  it("does not abort a shared in-flight probe when the first caller's signal aborts", async () => {
    const working = chain(56);
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === "eth_chainId") {
        await probeGate;
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      }
      return working.fetch(input, init);
    };
    const wrapped = maskedFetch(fetchImpl, new Map([["https://endpoint-1.invalid", "https://a.example"]]), createSecretMask([]), { chainId: 56 });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = wrapped("https://endpoint-1.invalid", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["finalized", false] }),
      signal: firstController.signal,
    });
    const second = wrapped("https://endpoint-1.invalid", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_getBlockByNumber", params: ["finalized", false] }),
      signal: secondController.signal,
    });
    firstController.abort();
    releaseProbe();
    await expect(second).resolves.toBeInstanceOf(Response);
    await first;
  });
});
