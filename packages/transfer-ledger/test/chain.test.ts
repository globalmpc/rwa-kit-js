import { createRpc, RpcError } from "@globalmpc/evm-log-walker";
import { describe, expect, it } from "vitest";
import { connectSameChain } from "../src/chain.js";
import { fetchTransfersByRange, fetchTransfersByTransaction } from "../src/fetch.js";
import { EXIT, runTransferLedger } from "../src/cli/transfer-ledger.js";
import { address, createFakeChain, hash, PAYER, TOKEN } from "./fake-chain.js";

const ROUND = [{ hash: hash(1), blockNumber: 100, logs: [{ to: address(1), amount: 1_500_000n }] }];

/** Routes each endpoint to its own fake chain; an endpoint missing from the map refuses with HTTP 401. */
function endpoints(byUrl: Record<string, ReturnType<typeof createFakeChain>>): typeof globalThis.fetch {
  return async (input, init) => {
    const chain = byUrl[String(input)];
    if (chain === undefined) return new Response("unauthorized", { status: 401 });
    return chain.fetch(input, init);
  };
}

function capture(fetchImpl: typeof globalThis.fetch) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      fetch: fetchImpl,
      env: {},
      readFile: async () => `recipient,amount\n${address(1)},1.5\n`,
      writeFile: async () => {},
    },
  };
}

describe("connectSameChain", () => {
  it("refuses a malformed later endpoint before it asks the first one anything", async () => {
    let requests = 0;
    const fetch: typeof globalThis.fetch = async () => {
      requests += 1;
      throw new Error("unreachable");
    };
    const error = await connectSameChain({ urls: ["http://127.0.0.1:9/KEY", "bsc.example/KEY2"], fetch, retries: 3 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("endpoint 2 of 2");
    expect((error as Error).message).toContain("http(s)");
    expect((error as Error).message).not.toContain("KEY");
    expect(requests).toBe(0);
  });

  it("names the endpoint that failed by its position when two share an origin", async () => {
    const fetch = endpoints({ "http://one/a": createFakeChain(ROUND) });
    const error = await connectSameChain({ urls: ["http://one/a", "http://one/b"], fetch, retries: 0 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("endpoint-2");
    expect((error as Error).message).not.toContain("endpoint-1");
    expect((error as Error).message).not.toMatch(/http:\/\/one/);
  });

  it("throws a fresh error, so neither its stack nor a cause carries the provider's echo", async () => {
    const key = "AbCdSecretKey9";
    const echoing: typeof globalThis.fetch = async (_input, init) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: `invalid API key ${key}` } }), {
        headers: { "content-type": "application/json" },
      });
    };
    const error = await connectSameChain({ urls: [`http://one/v1/${key}`], fetch: echoing, retries: 0 }).catch((caught: unknown) => caught);
    // Still an RpcError, so a caller can tell a refusal from a transport failure.
    expect(error).toBeInstanceOf(RpcError);
    expect(error).toMatchObject({ code: "E_RPC", method: "eth_chainId", rpcCode: -32000, refused: true, url: "endpoint-1" });
    expect((error as Error).message).toContain("[redacted]");
    expect((error as Error).stack ?? "").not.toContain(key);
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain(key);
  });

  it("masks a key sent in a header when the provider echoes it back", async () => {
    const fake = "tok_ABC123xyz";
    const echoing: typeof globalThis.fetch = async (_input, init) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      const sent = new Headers(init?.headers);
      const token = (sent.get("authorization") ?? sent.get("x-api-key") ?? "").replace(/^Bearer /, "");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: `invalid token ${token.toUpperCase()} (${token})` } }), {
        headers: { "content-type": "application/json" },
      });
    };
    for (const options of [
      { urls: [{ url: "https://rpc.example", headers: { authorization: `Bearer ${fake}` } }] },
      { urls: ["https://rpc.example"], headers: { "x-api-key": fake } },
    ]) {
      const error = await connectSameChain({ ...options, fetch: echoing, retries: 0 }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "E_RPC" });
      expect((error as Error).message).toContain("[redacted]");
      expect((error as Error).message).not.toMatch(/tok_ABC123xyz/i);
      expect((error as Error).stack ?? "").not.toMatch(/tok_ABC123xyz/i);
    }
  });

  it("names a malformed fallback by its configured position in the whole list", async () => {
    const fetch = endpoints({ "http://one/a": createFakeChain(ROUND) });
    const error = await connectSameChain({ urls: ["http://one/a", "ftp://one/b"], fetch, retries: 0 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("endpoint 2 of 2");
    expect((error as Error).message).not.toMatch(/endpoint-1|endpoint 1 of/);
  });

  it("builds the client from the endpoints it checked, not from options changed while it waits", async () => {
    const chain = createFakeChain(ROUND);
    const byUrl = endpoints({ "http://one/": chain, "http://two/": chain });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetch: typeof globalThis.fetch = async (input, init) => {
      await gate;
      return byUrl(input, init);
    };
    const urls = ["http://one/", "http://two/"];
    const options = { urls, fetch };
    const pending = connectSameChain(options);
    urls[0] = "http://elsewhere/";
    options.urls = ["http://elsewhere/"];
    release();
    const { rpc } = await pending;
    expect(rpc.urls).toEqual(["http://one/", "http://two/"]);
  });

  it("returns the shared chain id when every endpoint agrees", async () => {
    const fetch = endpoints({ "http://one/": createFakeChain(ROUND), "http://two/": createFakeChain(ROUND) });
    const { rpc, chainId } = await connectSameChain({ urls: ["http://one/", "http://two/"], fetch });
    expect(chainId).toBe(56);
    const { transfers } = await fetchTransfersByTransaction(rpc, { token: TOKEN, payers: [PAYER], transactionHashes: [hash(1)] });
    expect(transfers).toHaveLength(1);
  });

  it("refuses endpoints on different chains, naming each by position", async () => {
    const fetch = endpoints({ "http://one/": createFakeChain(ROUND), "http://two/": createFakeChain(ROUND, { chainId: 1 }) });
    await expect(connectSameChain({ urls: ["http://one/", "http://two/"], fetch })).rejects.toMatchObject({
      code: "E_INVALID_ARGUMENT",
      message: expect.stringContaining("endpoint-1: 56, endpoint-2: 1"),
    });
  });

  it("refuses when an endpoint does not answer, since it could serve unchecked reads later", async () => {
    const fetch = endpoints({ "http://two/": createFakeChain(ROUND, { chainId: 1 }) });
    await expect(connectSameChain({ urls: ["http://one/", "http://two/"], fetch })).rejects.toThrow();
  });
});

describe("fetch functions", () => {
  it("refuse a client with fallback endpoints that was not checked by connectSameChain", async () => {
    const rpc = createRpc({ urls: ["http://one/", "http://two/"], fetch: createFakeChain(ROUND).fetch });
    await expect(fetchTransfersByTransaction(rpc, { token: TOKEN, transactionHashes: [hash(1)] })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    await expect(fetchTransfersByRange(rpc, { token: TOKEN, payers: [PAYER], fromBlock: 0 })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
  });
});

describe("transfer-ledger CLI with endpoints on different chains", () => {
  const RANGE = ["--intent", "payouts.csv", "--decimals", "6", "--token", TOKEN, "--payer", PAYER, "--from", "0", "--to", "200"];

  it("errors with no report when the first endpoint fails and the fallback is on another chain", { timeout: 15_000 }, async () => {
    const fallback = createFakeChain(ROUND, { chainId: 1 });
    const down: typeof globalThis.fetch = async (input, init) => {
      if (String(input) === "http://one/") throw new TypeError("fetch failed");
      return fallback.fetch(input, init);
    };
    const run = capture(down);
    const code = await runTransferLedger([...RANGE, "--rpc", "http://one/", "--rpc", "http://two/"], run.io);
    expect(code).toBe(EXIT.FAILED);
    expect(run.out).toEqual([]);
  });

  it("errors with no report when both endpoints answer but on different chains", async () => {
    const run = capture(endpoints({ "http://one/": createFakeChain(ROUND), "http://two/": createFakeChain(ROUND, { chainId: 1 }) }));
    const code = await runTransferLedger([...RANGE, "--rpc", "http://one/", "--rpc", "http://two/", "--json"], run.io);
    expect(code).toBe(EXIT.FAILED);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("endpoints are on different chains");
  });

  it("names every endpoint by position in the summary", async () => {
    const run = capture(endpoints({ "http://one/": createFakeChain(ROUND), "http://two/": createFakeChain(ROUND) }));
    const code = await runTransferLedger([...RANGE, "--rpc", "http://one/", "--rpc", "http://two/"], run.io);
    expect(code).toBe(EXIT.CLEAN);
    expect(run.out).toContain("source       endpoint-1, endpoint-2");
  });
});
