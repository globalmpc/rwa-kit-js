/** Batched balance checks must still check every holder, and fall back rather than skip. */
import { createRpc } from "@globalmpc/evm-log-walker";
import { decodeFunctionData, encodeFunctionData, erc20Abi, keccak256, multicall3Abi } from "viem";
import { describe, expect, it } from "vitest";
import { verifyBalances } from "../src/chain.js";
import { decodeBalanceBatch, encodeBalanceBatch } from "../src/multicall.js";
import { MULTICALL3_RUNTIME } from "../src/multicall3-runtime.js";
import { fakeChain, holder, mint, TOKEN, type FakeChainOptions } from "./fake-chain.js";

const HOLDERS = Array.from({ length: 250 }, (_, index) => ({ address: holder(index + 1), balance: 1_000n - BigInt(index) }));
const TRANSFERS = HOLDERS.map((entry) => mint(entry.address, entry.balance, 20));

async function verify(options: FakeChainOptions, batchSize?: number, holders = HOLDERS) {
  const chain = fakeChain({ transfers: TRANSFERS, ...options });
  const rpc = createRpc({ urls: "https://r.example", fetch: chain.fetch, retries: 0 });
  const progress: number[] = [];
  const result = await verifyBalances(rpc, {
    token: TOKEN,
    block: 500,
    holders,
    onProgress: ({ checked }) => progress.push(checked),
    ...(batchSize !== undefined ? { batchSize } : {}),
  });
  const ethCalls = chain.calls.filter((call) => call.method === "eth_call").length;
  return { result, ethCalls, progress };
}

describe("the Multicall3 encoding", () => {
  it("matches viem", () => {
    const addresses = HOLDERS.slice(0, 3).map((entry) => entry.address);
    const expected = encodeFunctionData({
      abi: multicall3Abi,
      functionName: "aggregate3",
      args: [addresses.map((address) => ({ target: TOKEN, allowFailure: false, callData: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [address] }) }))],
    });
    const actual = encodeBalanceBatch(TOKEN, addresses);
    expect(actual).toBe(expected);
    expect(decodeFunctionData({ abi: multicall3Abi, data: actual }).functionName).toBe("aggregate3");
  });

  it("refuses an answer that is not one balance per holder", () => {
    for (const answer of ["0x", "nonsense", `0x${"0".repeat(63)}1`, `0x${"f".repeat(128)}`, null]) {
      expect(() => decodeBalanceBatch(answer, 2)).toThrow(/did not return 2/);
    }
  });
});

describe("verifyBalances with Multicall3", () => {
  it("checks every holder in a few calls", async () => {
    const { result, ethCalls, progress } = await verify({ multicall: true });
    expect(result).toMatchObject({ verified: true, checked: 250 });
    // totalSupply, then 250 holders in batches of 100.
    expect(ethCalls).toBe(4);
    expect(progress.at(-1)).toBe(250);
  });

  it("finds a mismatch inside a batch", async () => {
    const { result } = await verify({ multicall: true, balanceOverrides: { [holder(137)]: 5n } });
    expect(result.verified).toBe(false);
    expect(result.mismatches.map((entry) => entry.address)).toEqual([holder(137)]);
  });

  it("splits a batch the endpoint refuses and still checks everyone", async () => {
    const { result, progress } = await verify({ multicall: true, maxBatch: 30 });
    expect(result).toMatchObject({ verified: true, checked: 250 });
    expect(progress).toHaveLength(250);
  });

  it("reads one by one when the endpoint refuses every batch", async () => {
    const { result } = await verify({ multicall: true, maxBatch: 0 }, 4, HOLDERS.slice(0, 8));
    expect(result.checked).toBe(8);
    expect(result.mismatches).toEqual([]);
  });

  it("does not split on a rate limit", async () => {
    const chain = fakeChain({ transfers: TRANSFERS, multicall: true });
    const limited = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number; params: { to?: string; data?: string }[] };
      if (body.params[0]?.data?.startsWith("0x82ad56cb")) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32005, message: "rate limit exceeded" } }));
      }
      return chain.fetch(url, init);
    }) as unknown as typeof globalThis.fetch;
    const rpc = createRpc({ urls: "https://r.example", fetch: limited, retries: 0 });
    await expect(verifyBalances(rpc, { token: TOKEN, block: 500, holders: HOLDERS })).rejects.toThrow(/rate limit/);
  });

  it("uses one call per holder without Multicall3, or with a batch size of 1", async () => {
    expect((await verify({})).ethCalls).toBe(251);
    expect((await verify({ multicall: true }, 1)).ethCalls).toBe(251);
  });

  it("reads each balance from the token when the Multicall3 address holds anything but the canonical code", async () => {
    const { result, ethCalls } = await verify({ multicall: "impostor" });
    expect(ethCalls).toBe(251);
    expect(result.verified).toBe(true);
  });

  it("pins the canonical Multicall3 code, by the code hash the chains report", () => {
    // `codeHash` from eth_getProof for 0xcA11bde05977b3631167028862bE2a173976CA11 on Ethereum, BNB Smart
    // Chain and Polygon, 2026-12-14: computed by the nodes, not from the constant under test.
    expect(keccak256(MULTICALL3_RUNTIME)).toBe("0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891");
  });

  it("rejects a batch size of zero", async () => {
    await expect(verify({}, 0)).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
  });
});
