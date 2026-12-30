import { describe, expect, it } from "vitest";
import type { Hex } from "@globalmpc/evm-log-walker";
import { decodeTransfer, TRANSFER_TOPIC, uniqueTransfers, type Transfer } from "../src/transfers.js";
import { address, hash, OTHER_TOKEN, PAYER, TOKEN } from "./fake-chain.js";

const topic = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

describe("decodeTransfer", () => {
  it("decodes an ERC-20 Transfer, lower-casing addresses", () => {
    const transfer = decodeTransfer({
      address: TOKEN,
      topics: [TRANSFER_TOPIC, topic(0xc0de), topic(0xa1)],
      data: "0x64",
      blockNumber: 7,
      transactionHash: hash(1),
      transactionIndex: 4,
      logIndex: 3,
    });
    expect(transfer).toEqual({
      token: TOKEN,
      from: "0x000000000000000000000000000000000000c0de",
      to: "0x00000000000000000000000000000000000000a1",
      amount: 100n,
      blockNumber: 7,
      transactionHash: hash(1),
      transactionIndex: 4,
      logIndex: 3,
    });
  });

  it("rejects an ERC-721 Transfer, which has the same signature and four topics", () => {
    expect(() =>
      decodeTransfer({ address: TOKEN, topics: [TRANSFER_TOPIC, topic(1), topic(2), topic(3)], data: "0x", blockNumber: 1, transactionHash: hash(1), transactionIndex: 0, logIndex: 0 }),
    ).toThrow(expect.objectContaining({ code: "E_MALFORMED_TRANSFER" }));
  });
});

describe("uniqueTransfers", () => {
  const base: Transfer = { token: TOKEN, from: PAYER, to: address(0xa1), amount: 5n, blockNumber: 1, transactionHash: hash(1), transactionIndex: 0, logIndex: 0 };

  it("keeps two transfers of the same amount in one transaction: two log indexes are two payments", () => {
    expect(uniqueTransfers([base, { ...base, logIndex: 1 }])).toEqual({ transfers: [base, { ...base, logIndex: 1 }], dropped: 0 });
  });

  it("orders transfers by block, then position in the block, then log index, not by hash", () => {
    const later = { ...base, transactionHash: hash(1), transactionIndex: 9 };
    const earlier = { ...base, transactionHash: hash(2), transactionIndex: 1 };
    expect(uniqueTransfers([later, earlier]).transfers).toEqual([earlier, later]);
  });

  it("collapses the same log read twice, whatever the hash's letter case", () => {
    const again = { ...base, transactionHash: hash(1).toUpperCase().replace("0X", "0x") as Hex };
    expect(uniqueTransfers([base, again]).dropped).toBe(1);
  });

  it("collapses copies that differ only in the letter case of their addresses", () => {
    const upper = (value: Hex) => `0x${value.slice(2).toUpperCase()}` as Hex;
    const again = { ...base, token: upper(base.token), from: upper(base.from), to: upper(base.to) };
    expect(uniqueTransfers([base, again])).toEqual({ transfers: [base], dropped: 1 });
  });

  it("keeps the same log index in two transactions: the hash is part of the identity", () => {
    const other = { ...base, transactionHash: hash(2), to: address(9), amount: 999n };
    expect(uniqueTransfers([base, other]).dropped).toBe(0);
  });

  // One log cannot have paid two ways. Keeping the first copy made the answer depend on which
  // read happened to come first, so every field a copy could disagree on is refused, by name.
  const conflicts: [string, Partial<Transfer>][] = [
    ["token", { token: OTHER_TOKEN }],
    ["from", { from: address(0xdead) }],
    ["to", { to: address(9) }],
    ["amount", { amount: 999n }],
    ["blockNumber", { blockNumber: 2 }],
    ["transactionIndex", { transactionIndex: 1 }],
  ];
  it.each(conflicts)("refuses two copies of one log that disagree on %s", (field, change) => {
    const copy = { ...base, ...change };
    for (const transfers of [[base, copy], [copy, base]]) {
      expect(() => uniqueTransfers(transfers)).toThrow(expect.objectContaining({ code: "E_MALFORMED_TRANSFER" }));
      expect(() => uniqueTransfers(transfers)).toThrow(new RegExp(`different ${field}\\b`));
    }
  });

  it("names every field the copies disagree on", () => {
    const copy = { ...base, to: address(9), amount: 999n };
    expect(() => uniqueTransfers([base, copy])).toThrow(/different to, amount;/);
  });

  it("refuses a disagreeing copy even after exact copies have collapsed", () => {
    expect(() => uniqueTransfers([base, { ...base }, { ...base, amount: 6n }])).toThrow(
      expect.objectContaining({ code: "E_MALFORMED_TRANSFER" }),
    );
    expect(() => uniqueTransfers([{ ...base, amount: 6n }, { ...base, amount: 6n }, base])).toThrow(
      expect.objectContaining({ code: "E_MALFORMED_TRANSFER" }),
    );
  });

  it("accepts no transfers and one transfer", () => {
    expect(uniqueTransfers([])).toEqual({ transfers: [], dropped: 0 });
    expect(uniqueTransfers([base])).toEqual({ transfers: [base], dropped: 0 });
  });
});
