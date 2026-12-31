import { createRpc, type Hex } from "@globalmpc/evm-log-walker";
import { expect, it } from "vitest";
import { computeReturnRate } from "../src/metrics/retention.js";
import { computeReport } from "../src/report.js";
import { ZERO_ADDRESS } from "../src/hex.js";
import { createFakeChain, DEFAULT_ADDRESS, type FakeTransfer } from "./fake-chain.js";

// Two synthetic spellings of the same 20 bytes.
const mixed: Hex = `0x${"aB".repeat(20)}`;
const lower = mixed.toLowerCase() as Hex;

async function report(events: { day: number; wallet: Hex; signer?: Hex; burn?: boolean }[]) {
  const transactions = new Map<Hex, { from: Hex; blockNumber: number; gasPrice: bigint }>();
  const transfers: FakeTransfer[] = events.map(({ day, wallet, signer = wallet, burn }, i) => {
    const blockNumber = day * 28_800 + 100 + i;
    const transactionHash = ("0x" + (i + 1).toString(16).padStart(64, "0")) as Hex;
    transactions.set(transactionHash, { from: signer, blockNumber, gasPrice: 1n });
    return {
      blockNumber,
      transactionHash,
      logIndex: 0,
      from: burn ? wallet : ZERO_ADDRESS,
      to: burn ? ZERO_ADDRESS : wallet,
      value: 1n,
    };
  });
  const head = transfers.at(-1)!.blockNumber;
  const chain = createFakeChain({ head, genesisTimestamp: 0, blockTime: 3, transfers, transactions });
  const result = await computeReport({
    rpc: createRpc({ urls: "http://fixture.invalid", fetch: chain.fetch }),
    address: DEFAULT_ADDRESS,
    fromBlock: 0,
    fromBlockIsCreation: true,
    toBlock: head,
    days: 31,
    now: () => 32 * 86_400_000,
  });
  return result.days.at(-1)!;
}

it("counts one signer and one holder for two mints to the same account", async () => {
  const day = await report([
    { day: 0, wallet: lower },
    { day: 0, wallet: mixed },
  ]);
  expect(day).toMatchObject({ transactions: 2, activeWallets: 1, holders: 1 });
});

it("recognizes the returning signer over both complete UTC windows", async () => {
  const day = await report([
    { day: 0, wallet: lower },
    { day: 26, wallet: lower },
    { day: 30, wallet: lower, signer: mixed },
  ]);
  expect(day).toMatchObject({ return7d: 1, return30d: 1, holders: 1 });
});

it("keeps holder history available following a burn in a different address encoding", async () => {
  const day = await report([
    { day: 0, wallet: lower },
    { day: 1, wallet: mixed, signer: lower, burn: true },
    { day: 2, wallet: lower },
  ]);
  expect(day.holders).toBe(1);
});

it("does not merge distinct addresses", async () => {
  const day = await report([
    { day: 0, wallet: lower },
    { day: 0, wallet: DEFAULT_ADDRESS },
  ]);
  expect(day).toMatchObject({ transactions: 2, activeWallets: 2, holders: 2 });
});

it("deduplicates raw wallet sets passed directly to computeReturnRate", () => {
  const result = computeReturnRate(
    [
      { date: "1970-01-01", wallets: new Set([lower]) },
      { date: "1970-01-02", wallets: new Set([mixed, lower, DEFAULT_ADDRESS]) },
    ],
    1,
  );
  expect(result).toEqual([null, 0.5]);
});
