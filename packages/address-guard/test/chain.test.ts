/**
 * Every endpoint of one history must serve one chain: the client fails over call by call, so a
 * fallback elsewhere would otherwise supply the history a verdict rests on.
 */
import { createRpc } from "@globalmpc/evm-log-walker";
import { describe, expect, it } from "vitest";
import { connectSameChain } from "../src/chain.js";
import { EXIT, runAddressGuard, type CliIo } from "../src/cli/address-guard.js";
import { rpcLogSource } from "../src/sources.js";
import { fakeChain, GENUINE, OWNER, TOKEN, type FakeChainOptions } from "./fake-chain.js";

const FIRST = "https://first.example/first-secret-key";
const SECOND = "https://second.example/second-secret-key";

/** Routes each endpoint to its own fake chain; an endpoint with none is down. */
function endpoints(first: FakeChainOptions | undefined, second: FakeChainOptions) {
  const chains = new Map([
    [FIRST, first === undefined ? undefined : fakeChain(first)],
    [SECOND, fakeChain(second)],
  ]);
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const chain = chains.get(String(url));
    if (chain === undefined) throw new Error(`connect refused for ${String(url)}`);
    return chain.fetch(url, init);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, second: chains.get(SECOND)! };
}

async function run(argv: string[], over: Partial<CliIo>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAddressGuard(argv, {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    env: {},
    ...over,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const check = ["check", GENUINE, "--owner", OWNER, "--token", TOKEN, "--rpc", FIRST, "--rpc", SECOND];
const paid = [{ blockNumber: 10, from: OWNER, to: GENUINE, valueRaw: 1n }];

describe("connectSameChain", () => {
  it("returns the shared chain id, and the history names it", async () => {
    const { fetch } = endpoints({ head: 100 }, { head: 100 });
    const { rpc, chainId } = await connectSameChain({ urls: [FIRST, SECOND], fetch, retries: 0 });
    expect(chainId).toBe(56);
    const { source } = await rpcLogSource(rpc, { tokens: [TOKEN] }).fetch(OWNER);
    expect(source.chainId).toBe(56);
  });

  it("refuses endpoints on different chains, naming them by position", async () => {
    const { fetch, second } = endpoints({ chainId: 56 }, { chainId: 1 });
    await expect(connectSameChain({ urls: [FIRST, SECOND], fetch, retries: 0 })).rejects.toMatchObject({
      code: "E_INVALID_ARGUMENT",
      message: expect.stringContaining("endpoint-1: 56, endpoint-2: 1"),
    });
    expect(second.calls.map((call) => call.method)).toEqual(["eth_chainId"]);
  });

  it("refuses when an endpoint does not answer, without printing its key", async () => {
    const { fetch } = endpoints(undefined, { chainId: 1 });
    const error = await connectSameChain({ urls: [FIRST, SECOND], fetch, retries: 0 }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "E_NO_SOURCE", message: expect.stringContaining("endpoint-1") });
    expect((error as Error).message).not.toContain("first-secret-key");
    expect((error as Error).cause).toBeUndefined();
  });

  it("masks a key sent in a header when the endpoint echoes it back", async () => {
    const refusing = (async (_url: string | URL | Request, init?: RequestInit) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      const key = new Headers(init?.headers).get("x-api-key") ?? "";
      const message = `invalid API key: ${key.toUpperCase()} (sent with token ${key})`;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    for (const options of [
      { urls: [{ url: "https://first.example", headers: { "x-api-key": "HeaderKey123abc" } }] },
      { urls: ["https://first.example"], headers: { "x-api-key": "HeaderKey123abc" } },
    ]) {
      const error = await connectSameChain({ ...options, fetch: refusing, retries: 0 }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "E_NO_SOURCE" });
      expect((error as Error).message).toContain("[redacted]");
      expect((error as Error).message).not.toMatch(/HeaderKey123abc/i);
    }
  });

  it("names an endpoint by position, not by a host that may be the key", async () => {
    const keyed = "https://HostKey987xyz.rpc.example";
    const unreachable = (async (url: string | URL | Request) => {
      throw new Error(`connect ECONNREFUSED ${new URL(String(url)).hostname}`);
    }) as unknown as typeof globalThis.fetch;
    const refusing = (async (_url: string | URL | Request, init?: RequestInit) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "unauthorized" } }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    for (const fetch of [unreachable, refusing]) {
      const error = await connectSameChain({ urls: [keyed], fetch, retries: 0 }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "E_NO_SOURCE" });
      expect((error as Error).message).toMatch(/^endpoint-1 did not report its chain id: /);
      expect((error as Error).message).not.toMatch(/HostKey987xyz/i);
    }
  });

  it("is required by rpcLogSource once there is a fallback", () => {
    const rpc = createRpc({ urls: [FIRST, SECOND] });
    expect(() => rpcLogSource(rpc, { tokens: [TOKEN] })).toThrow(/connectSameChain/);
  });

  it("asks a single unchecked endpoint for its chain id", async () => {
    const chain = fakeChain({ chainId: 97, head: 100 });
    const rpc = createRpc({ urls: FIRST, fetch: chain.fetch });
    const { source } = await rpcLogSource(rpc, { tokens: [TOKEN] }).fetch(OWNER);
    expect(source.chainId).toBe(97);
  });
});

describe("the command line and chains", () => {
  it("gives no verdict when the endpoints are on different chains", async () => {
    const { fetch } = endpoints({ chainId: 56, transfers: paid }, { chainId: 1, transfers: paid });
    const { code, out, err } = await run(check, { fetch });
    expect(code).toBe(EXIT.USAGE);
    expect(out).toBe("");
    expect(err).toContain("different chains");
    expect(err).not.toContain("secret-key");
  });

  it("prints the chain id in the summary and in JSON", async () => {
    const { fetch } = endpoints({ head: 100, transfers: paid }, { head: 100, transfers: paid });
    const text = await run(check, { fetch });
    expect(text.code).toBe(EXIT.TRUSTED);
    expect(text.out).toContain("chain 56");
    const json = await run([...check, "--json"], { fetch });
    expect(JSON.parse(json.out)).toMatchObject({ source: { chainId: 56 } });
  });
});

describe("--max-blocks and progress", () => {
  const argv = ["check", GENUINE, "--owner", OWNER, "--token", TOKEN, "--rpc", FIRST, "--json"];
  const chain = () => fakeChain({ head: 999, maxLogSpan: 50, transfers: paid }).fetch;

  it("limits the window to the most recent blocks", async () => {
    const { out } = await run([...argv, "--max-blocks", "100"], { fetch: chain() });
    expect(JSON.parse(out)).toMatchObject({ source: { fromBlock: 900, toBlock: 999 } });
  });

  it("warns when --from-block falls outside the window", async () => {
    const { err } = await run([...argv, "--max-blocks", "100", "--from-block", "0"], { fetch: chain() });
    expect(err).toContain("warning: --from-block 0 is outside the window, so blocks were read from 900");
  });

  it("reports progress on stderr a bounded number of times, leaving stdout as JSON", async () => {
    const { out, err } = await run(argv, { fetch: chain() });
    expect(() => JSON.parse(out) as unknown).not.toThrow();
    const outgoing = err.split("\n").filter((line) => line.startsWith("reading outgoing"));
    expect(outgoing.length).toBeGreaterThan(1);
    expect(outgoing.length).toBeLessThanOrEqual(11);
    expect(outgoing.at(-1)).toBe("reading outgoing transfers: 100% (blocks 0-999)");
    expect(err).toContain("reading incoming transfers: 100%");
  });

  it("says nothing about a read that finishes in one batch", async () => {
    const { err } = await run(argv, { fetch: fakeChain({ head: 100, transfers: paid }).fetch });
    expect(err).toBe("");
  });

  it("rejects a window of zero blocks", async () => {
    const { code, err } = await run([...argv, "--max-blocks", "0"], { fetch: chain() });
    expect(code).toBe(EXIT.USAGE);
    expect(err).toContain("--max-blocks must be at least 1");
  });
});
