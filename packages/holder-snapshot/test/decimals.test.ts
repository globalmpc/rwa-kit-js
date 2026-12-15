/** A saved file's decimals decide what a minimum balance means, so a recheck reads them back. */
import { createRpc } from "@globalmpc/evm-log-walker";
import { describe, expect, it } from "vitest";
import { EXIT, runHolderSnapshot } from "../src/cli/holder-snapshot.js";
import { parseSnapshot, recheckSnapshot, serializeSnapshot, takeSnapshot } from "../src/snapshot.js";
import { fakeChain, holder, mint, TOKEN, TREASURY, type FakeChainOptions, type FakeTransfer } from "./fake-chain.js";
import { memoryIo } from "./io.js";

const E18 = 10n ** 18n;
const HISTORY: FakeTransfer[] = [
  mint(TREASURY, 500n * E18, 10),
  { blockNumber: 20, from: TREASURY, to: holder(1), value: 50n * E18 },
];

const chain = (options: FakeChainOptions = {}) => fakeChain({ transfers: HISTORY, ...options });
const rpcFor = (options: FakeChainOptions = {}) => createRpc({ urls: "https://r.example", fetch: chain(options).fetch, retries: 0 });

async function saved(options: FakeChainOptions = {}, decimals?: number): Promise<string> {
  return serializeSnapshot(await takeSnapshot(rpcFor(options), { token: TOKEN, block: 500, ...(decimals !== undefined ? { decimals } : {}) }));
}

const edited = (text: string, decimals: number) => JSON.stringify({ ...JSON.parse(text), decimals });

async function distribute(file: string, options: FakeChainOptions = {}, extra: string[] = []) {
  const run = memoryIo(chain(options).fetch);
  run.files.set("snap.json", file);
  const code = await runHolderSnapshot(
    ["distribute", "--token", TOKEN, "--snapshot", "snap.json", "--pool", "100", "--decimals", "6", "--min-balance", "100", "--rpc", "https://r.example", "--out", "p.csv", ...extra],
    run.io,
  );
  return { code, csv: run.files.get("p.csv"), out: run.out.join("\n"), err: run.err.join("\n") };
}

describe("an edited decimals value", () => {
  it("stops the payout", async () => {
    const result = await distribute(edited(await saved(), 6));
    expect(result.code).toBe(EXIT.UNVERIFIED);
    expect(result.csv).toBeUndefined();
    expect(result.err).toContain("the snapshot file says 6 decimals, but the token's decimals() is 18");
  });

  it("is refused by recheckSnapshot", async () => {
    const snapshot = parseSnapshot(edited(await saved(), 6));
    await expect(recheckSnapshot(rpcFor(), snapshot, { token: TOKEN })).rejects.toMatchObject({ code: "E_UNVERIFIED" });
  });

  it("is refused offline too when the caller states the decimals", async () => {
    const result = await distribute(edited(await saved(), 6), {}, ["--offline", "--snapshot-decimals", "18"]);
    expect(result.code).toBe(EXIT.UNVERIFIED);
    expect(result.csv).toBeUndefined();
  });

  it("cannot be trusted offline: a minimum balance then needs the caller's decimals", async () => {
    const result = await distribute(edited(await saved(), 6), {}, ["--offline"]);
    expect(result.code).not.toBe(EXIT.OK);
    expect(result.csv).toBeUndefined();
    expect(result.err).toContain("--offline with --min-balance needs --snapshot-decimals");
    const stated = await distribute(await saved(), {}, ["--offline", "--snapshot-decimals", "18"]);
    expect(stated.code).toBe(EXIT.OK);
    expect(stated.csv).toBe(`recipient,amount\n${TREASURY},100\n`);
  });

  it("leaves an untouched file paying only holders above the minimum", async () => {
    const result = await distribute(await saved());
    expect(result.code).toBe(EXIT.OK);
    expect(result.csv).toBe(`recipient,amount\n${TREASURY},100\n`);
  });
});

describe.each([
  ["answers nothing", { decimals: null }],
  ["reverts", { decimalsReverts: true }],
] as const)("a token whose decimals() %s", (_name, options) => {
  it("is not paid from until the decimals are stated", async () => {
    const result = await distribute(await saved(options, 18), options);
    expect(result.code).toBe(EXIT.UNVERIFIED);
    expect(result.csv).toBeUndefined();
    expect(result.err).toContain("--snapshot-decimals");
  });

  it("is paid from when the stated decimals agree with the file", async () => {
    const result = await distribute(await saved(options, 18), options, ["--snapshot-decimals", "18"]);
    expect(result.code).toBe(EXIT.OK);
    expect(result.out).toContain("--snapshot-decimals was used");
  });

  it("is refused when they do not", async () => {
    const result = await distribute(edited(await saved(options, 18), 6), options, ["--snapshot-decimals", "18"]);
    expect(result.code).toBe(EXIT.UNVERIFIED);
  });
});

describe("a decimals() read the endpoint could not serve", () => {
  it("is an endpoint failure, not a token without decimals", async () => {
    const good = chain().fetch;
    const failing = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number; params: { data?: string }[] };
      if (body.params[0]?.data === "0x313ce567") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "missing trie node" } }));
      }
      return good(url, init);
    }) as unknown as typeof globalThis.fetch;
    const rpc = createRpc({ urls: "https://r.example", fetch: failing, retries: 0 });
    await expect(recheckSnapshot(rpc, parseSnapshot(await saved()), { token: TOKEN, decimals: 18 })).rejects.toThrow(/missing trie node/);
  });
});
