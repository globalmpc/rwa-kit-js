import { describe, expect, it } from "vitest";
import type { Hex } from "@globalmpc/evm-log-walker";
import { parseSavedTransfers, reconcile, selectPayouts, serializeTransfers } from "../src/index.js";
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

describe("selectPayouts", () => {
  const base: Transfer = { token: TOKEN, from: PAYER, to: address(0xa1), amount: 5n, blockNumber: 1, transactionHash: hash(1), transactionIndex: 0, logIndex: 0 };

  // The offline library workflow `examples/check.mjs` ships: parse a saved file, select payouts,
  // reconcile. A second copy of the log naming a different sender would be filtered out by the
  // payer rule, so the disagreement has to be refused before filtering — otherwise this workflow
  // reports clean on a file the CLI rejects.
  it("refuses a disagreeing copy the payer rule would filter out, through the public saved-file workflow", () => {
    const strangerCopy = { ...base, from: address(0xdead) };
    for (const transfers of [[base, strangerCopy], [strangerCopy, base]]) {
      const saved = parseSavedTransfers(serializeTransfers(TOKEN, transfers, "saved", 56, [PAYER]));
      expect(() => selectPayouts(saved.transfers, saved.payers as Hex[])).toThrow(
        expect.objectContaining({ code: "E_MALFORMED_TRANSFER" }),
      );
      expect(() => selectPayouts(saved.transfers, saved.payers as Hex[])).toThrow(/different from;/);
    }
  });

  it("refuses disagreeing copies even when neither copy is a payout", () => {
    const one = { ...base, from: address(0xdead) };
    const two = { ...base, from: address(0xbeef) };
    expect(() => selectPayouts([one, two], [PAYER])).toThrow(expect.objectContaining({ code: "E_MALFORMED_TRANSFER" }));
  });

  it("keeps exact copies, so repeated inputs are still counted downstream", () => {
    const selected = selectPayouts([base, { ...base }], [PAYER]);
    expect(selected).toEqual([base, base]);
    const result = reconcile([{ recipient: base.to, amount: base.amount, line: 2 }], selected);
    expect(result.clean).toBe(true);
    expect(result.repeatedInputs).toBe(1);
  });

  it("still applies the payer rule to agreeing transfers", () => {
    const other = { ...base, from: address(0xdead), logIndex: 1 };
    expect(selectPayouts([base, other], [PAYER])).toEqual([base]);
    expect(selectPayouts([], [PAYER])).toEqual([]);
  });

  // A shared multisend pays for many senders. The wallet merely moving the token somewhere in
  // the same transaction does not make the contract's payouts the wallet's round: a zero-value
  // transferFrom needs no allowance on a standard ERC-20, so anyone can put
  // Transfer(wallet -> contract, 0) into a transaction where the contract pays a round that
  // matches the intent list, and the round would report clean with the wallet having paid 0.
  // The contract's payouts count only when the wallet actually funded that contract, in that
  // transaction, in the same token, with a positive amount.
  describe("a shared multisend contract", () => {
    const CONTRACT = address(0x5e5e);
    const OTHER_CONTRACT = address(0xbeef);
    const leg = (change: Partial<Transfer>): Transfer => ({ ...base, from: PAYER, to: CONTRACT, amount: 30n, logIndex: 0, ...change });
    const payout = (change: Partial<Transfer>): Transfer => ({
      ...base,
      from: CONTRACT,
      to: address(1),
      amount: 10n,
      logIndex: 1,
      ...change,
    });
    const payouts = [payout({}), payout({ to: address(2), amount: 20n, logIndex: 2 })];

    it("does not count the contract's payouts on a zero-value funding leg, so the round is not clean", () => {
      const selected = selectPayouts([leg({ amount: 0n }), ...payouts], [PAYER, CONTRACT]);
      expect(selected).toEqual([]);
      const result = reconcile(
        [
          { recipient: address(1), amount: 10n, line: 2 },
          { recipient: address(2), amount: 20n, line: 3 },
        ],
        selected,
      );
      expect(result.clean).toBe(false);
      expect(result.paidTotal).toBe(0n);
    });

    it("does not count them when the wallet paid someone else in the transaction instead", () => {
      // The wallet's own move still counts as its payout; the contract's do not join it.
      expect(selectPayouts([leg({ to: address(0xdead) }), ...payouts], [PAYER, CONTRACT])).toEqual([leg({ to: address(0xdead) })]);
      // A direct payment to a recipient is the wallet's own payout, but it funds no contract.
      expect(selectPayouts([leg({ to: address(1), amount: 10n }), ...payouts], [PAYER, CONTRACT])).toEqual([
        leg({ to: address(1), amount: 10n }),
      ]);
    });

    it("does not count them when the wallet funded a different contract, or in a different token or transaction", () => {
      expect(selectPayouts([leg({ to: OTHER_CONTRACT }), ...payouts], [PAYER, CONTRACT, OTHER_CONTRACT])).toEqual([]);
      expect(selectPayouts([leg({ token: OTHER_TOKEN }), ...payouts], [PAYER, CONTRACT])).toEqual([]);
      expect(selectPayouts([leg({ transactionHash: hash(2) }), ...payouts], [PAYER, CONTRACT])).toEqual([]);
      expect(selectPayouts([leg({ amount: -30n }), ...payouts], [PAYER, CONTRACT])).toEqual([]);
    });

    it("counts them when the wallet funded the contract positively in the same transaction, leaving the leg out", () => {
      expect(selectPayouts([leg({}), ...payouts], [PAYER, CONTRACT])).toEqual(payouts);
      // A zero leg beside a positive one changes nothing, and exact copies still count downstream.
      expect(selectPayouts([leg({ amount: 0n, logIndex: 3 }), leg({}), leg({}), ...payouts], [PAYER, CONTRACT])).toEqual(payouts);
    });

    it("attributes each contract by its own funding leg when several are listed", () => {
      const otherPayout = payout({ from: OTHER_CONTRACT, to: address(3), amount: 7n, logIndex: 3 });
      const transfers = [leg({}), leg({ to: OTHER_CONTRACT, amount: 7n, logIndex: 4 }), ...payouts, otherPayout];
      expect(selectPayouts(transfers, [PAYER, CONTRACT, OTHER_CONTRACT])).toEqual([...payouts, otherPayout]);
      expect(selectPayouts(transfers.slice(1), [PAYER, CONTRACT, OTHER_CONTRACT])).toEqual([otherPayout]);
    });

    it("matches the funding leg whatever the letter case of the addresses and the hash", () => {
      const upper = (value: Hex) => `0x${value.slice(2).toUpperCase()}` as Hex;
      const mixed = [
        leg({ token: upper(TOKEN), from: upper(PAYER), to: upper(CONTRACT), transactionHash: upper(hash(0xabc)) }),
        payout({ from: upper(CONTRACT), transactionHash: hash(0xabc) }),
      ];
      expect(selectPayouts(mixed, [upper(PAYER), upper(CONTRACT)])).toEqual([mixed[1]]);
    });

    it("applies the same rule through the public saved-file workflow", () => {
      const saved = parseSavedTransfers(serializeTransfers(TOKEN, [leg({ amount: 0n }), ...payouts], "saved", 56, [PAYER, CONTRACT]));
      expect(selectPayouts(saved.transfers, saved.payers as Hex[])).toEqual([]);
    });

    it("refuses to save a funding leg of another token, which the file would relabel as its own", () => {
      // In memory the leg funds the contract in OTHER_TOKEN, so the payouts do not count. The
      // saved file names one token for every entry; writing this leg into a TOKEN file would
      // bring it back as a TOKEN funding leg and the re-check would report the round clean.
      expect(selectPayouts([leg({ token: OTHER_TOKEN }), ...payouts], [PAYER, CONTRACT])).toEqual([]);
      expect(() => serializeTransfers(TOKEN, [leg({ token: OTHER_TOKEN }), ...payouts], "saved", 56, [PAYER, CONTRACT])).toThrow(
        expect.objectContaining({ code: "E_INVALID_ARGUMENT" }),
      );
      // The same token in another letter case is still the file's token, and saves fine.
      const upper = (value: Hex) => `0x${value.slice(2).toUpperCase()}` as Hex;
      const saved = parseSavedTransfers(serializeTransfers(TOKEN, [leg({ token: upper(TOKEN) }), ...payouts], "saved", 56, [PAYER, CONTRACT]));
      expect(selectPayouts(saved.transfers, saved.payers as Hex[])).toHaveLength(payouts.length);
    });
  });
});
