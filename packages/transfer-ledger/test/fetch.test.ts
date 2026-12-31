import { createRpc } from "@globalmpc/evm-log-walker";
import { describe, expect, it } from "vitest";
import { fetchTransfersByRange, fetchTransfersByTransaction } from "../src/fetch.js";
import { TRANSFER_TOPIC } from "../src/transfers.js";
import { address, createFakeChain, hash, OTHER_TOKEN, PAYER, TOKEN } from "./fake-chain.js";

const OTHER_SENDER = address(0xdead);

function chain() {
  return createFakeChain([
    {
      hash: hash(1),
      blockNumber: 100,
      logs: [
        { to: address(1), amount: 10n },
        { to: address(2), amount: 20n },
        { token: OTHER_TOKEN, to: address(3), amount: 99n }, // a different token in the same transaction
        { from: OTHER_SENDER, to: PAYER, amount: 30n }, // a transfer into the payer, not a payout
        { to: address(4), amount: 5n, topics: [TRANSFER_TOPIC, hash(5), hash(6), hash(7)] }, // ERC-721 shape
      ],
    },
    { hash: hash(2), blockNumber: 105, succeeded: false, logs: [{ to: address(5), amount: 50n }] },
    { hash: hash(3), blockNumber: 110, logs: [{ to: address(6), amount: 60n }] },
  ]);
}

describe("fetchTransfersByTransaction", () => {
  it("keeps only the token's ERC-20 transfers, from the payer when one is given, keyed by log index", async () => {
    const { fetch } = chain();
    const rpc = createRpc({ urls: "http://a", fetch });
    const result = await fetchTransfersByTransaction(rpc, { token: TOKEN, payers: [PAYER], transactionHashes: [hash(1), hash(3)] });
    expect(result.transfers.map((t) => [t.to, t.amount, t.logIndex])).toEqual([
      [address(1), 10n, 0],
      [address(2), 20n, 1],
      [address(6), 60n, 0],
    ]);
  });

  it("without a payer, counts every transfer of the token in the transactions", async () => {
    const { fetch } = chain();
    const result = await fetchTransfersByTransaction(createRpc({ urls: "http://a", fetch }), { token: TOKEN, transactionHashes: [hash(1)] });
    expect(result.transfers.map((t) => t.to)).toEqual([address(1), address(2), PAYER]);
  });

  it("reports a reverted transaction, which moved nothing", async () => {
    const { fetch } = chain();
    const result = await fetchTransfersByTransaction(createRpc({ urls: "http://a", fetch }), { token: TOKEN, transactionHashes: [hash(2)] });
    expect(result.transactions).toEqual([{ hash: hash(2), succeeded: false, blockNumber: 105 }]);
    expect(result.transfers).toEqual([]);
  });

  it("reads each transaction once even when it is listed twice", async () => {
    const { fetch, calls } = chain();
    await fetchTransfersByTransaction(createRpc({ urls: "http://a", fetch }), { token: TOKEN, transactionHashes: [hash(1), hash(1).toUpperCase().replace("0X", "0x") as never] });
    expect(calls.filter((c) => c.method === "eth_getTransactionReceipt")).toHaveLength(1);
  });

  it("names a transaction the endpoint does not know, and rejects malformed arguments before any call", async () => {
    const { fetch, calls } = chain();
    const rpc = createRpc({ urls: "http://a", fetch });
    await expect(fetchTransfersByTransaction(rpc, { token: TOKEN, transactionHashes: [hash(77)] })).rejects.toThrow(/no receipt/);
    const before = calls.length;
    await expect(fetchTransfersByTransaction(rpc, { token: TOKEN, transactionHashes: ["0x12" as never] })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    await expect(fetchTransfersByTransaction(rpc, { token: "0x1" as never, transactionHashes: [hash(1)] })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    await expect(fetchTransfersByTransaction(rpc, { token: TOKEN, transactionHashes: [] })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    expect(calls.length).toBe(before);
  });
});

describe("a multisend contract that pulls the total in first", () => {
  const CONTRACT = address(0x5e5e);
  const pulled = () =>
    createFakeChain([
      {
        hash: hash(8),
        blockNumber: 120,
        logs: [
          { from: PAYER, to: CONTRACT, amount: 30n }, // the pull
          { from: CONTRACT, to: address(1), amount: 10n },
          { from: CONTRACT, to: address(2), amount: 20n },
        ],
      },
    ]);

  it("counts the contract's payouts and leaves out the move between the two payers", async () => {
    const { fetch } = pulled();
    const result = await fetchTransfersByTransaction(createRpc({ urls: "http://a", fetch }), { token: TOKEN, payers: [PAYER, CONTRACT], transactionHashes: [hash(8)] });
    expect(result.transfers.map((t) => [t.from, t.to])).toEqual([
      [CONTRACT, address(1)],
      [CONTRACT, address(2)],
    ]);
  });

  it("over a block range, ignores the shared contract's payouts for other senders", async () => {
    const { fetch } = createFakeChain([
      {
        hash: hash(8),
        blockNumber: 120,
        logs: [
          { from: PAYER, to: CONTRACT, amount: 30n },
          { from: CONTRACT, to: address(1), amount: 10n },
          { from: CONTRACT, to: address(2), amount: 20n },
        ],
      },
      {
        // Someone else's round through the same contract: their wallet pulls, the contract pays.
        hash: hash(9),
        blockNumber: 121,
        logs: [
          { from: address(0xbeef), to: CONTRACT, amount: 7n },
          { from: CONTRACT, to: address(77), amount: 7n },
        ],
      },
    ]);
    const result = await fetchTransfersByRange(createRpc({ urls: "http://a", fetch }), { token: TOKEN, payers: [PAYER, CONTRACT], fromBlock: 0, toBlock: 200 });
    expect(result.transfers.map((t) => t.to)).toEqual([address(1), address(2)]);
  });

  it("does the same over a block range", async () => {
    const { fetch } = pulled();
    const result = await fetchTransfersByRange(createRpc({ urls: "http://a", fetch }), { token: TOKEN, payers: [PAYER, CONTRACT], fromBlock: 0, toBlock: 200 });
    expect(result.transfers.map((t) => t.to)).toEqual([address(1), address(2)]);
  });

  // Anyone can put a zero-value Transfer(wallet -> contract, 0) into a transaction where the
  // shared contract pays somebody else's round; that must not make those payouts this wallet's.
  it("ignores the shared contract's payouts when the wallet's only move into it is zero-value", async () => {
    const { fetch } = createFakeChain([
      {
        hash: hash(9),
        blockNumber: 121,
        logs: [
          { from: PAYER, to: CONTRACT, amount: 0n },
          { from: CONTRACT, to: address(1), amount: 10n },
          { from: CONTRACT, to: address(2), amount: 20n },
        ],
      },
    ]);
    const rpc = createRpc({ urls: "http://a", fetch });
    const byRange = await fetchTransfersByRange(rpc, { token: TOKEN, payers: [PAYER, CONTRACT], fromBlock: 0, toBlock: 200 });
    expect(byRange.transfers).toEqual([]);
    const byTransaction = await fetchTransfersByTransaction(rpc, { token: TOKEN, payers: [PAYER, CONTRACT], transactionHashes: [hash(9)] });
    expect(byTransaction.transfers).toEqual([]);
  });
});

describe("a receipt with a malformed field", () => {
  type Receipt = Record<string, unknown> & { logs: Record<string, unknown>[] };

  const topicOf = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
  const validReceipt = (): Receipt => ({
    transactionHash: hash(0xabc),
    blockNumber: "0x64",
    blockHash: hash(999),
    transactionIndex: "0x0",
    status: "0x1",
    logs: [
      {
        address: TOKEN,
        topics: [TRANSFER_TOPIC, topicOf(PAYER), topicOf(address(1))],
        data: `0x${(10n).toString(16).padStart(64, "0")}`,
        blockNumber: "0x64",
        blockHash: hash(999),
        transactionHash: hash(0xabc),
        transactionIndex: "0x0",
        logIndex: "0x0",
        removed: false,
      },
    ],
  });

  const fetchReceipt = (receipt: Receipt): typeof globalThis.fetch =>
    async (_input, init) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: receipt }));
    };

  const read = (receipt: Receipt) =>
    fetchTransfersByTransaction(createRpc({ urls: "http://a", fetch: fetchReceipt(receipt) }), {
      token: TOKEN,
      transactionHashes: [hash(0xabc)],
    });

  it("is E_MALFORMED_TX, the receipt code, so a caller can switch endpoints on it", async () => {
    const receipt = validReceipt();
    receipt["blockNumber"] = null;
    await expect(read(receipt)).rejects.toMatchObject({ code: "E_MALFORMED_TX" });
  });

  it("counts the payout of a well-formed receipt, whatever case the hashes use", async () => {
    const receipt = validReceipt();
    receipt["transactionHash"] = hash(0xabc).toUpperCase().replace("0X", "0x");
    (receipt.logs[0] as Record<string, unknown>)["transactionHash"] = receipt["transactionHash"];
    const result = await read(receipt);
    expect(result.transactions).toEqual([{ hash: hash(0xabc), succeeded: true, blockNumber: 100 }]);
    expect(result.transfers.map((t) => [t.to, t.amount])).toEqual([[address(1), 10n]]);
  });

  it.each([
    ["a receipt for another transaction", (r: Receipt) => (r["transactionHash"] = hash(2))],
    ["a receipt with no transaction hash", (r: Receipt) => delete r["transactionHash"]],
    ["a garbage status", (r: Receipt) => (r["status"] = "garbage")],
    ["no status", (r: Receipt) => delete r["status"]],
    ["a status other than 0x0 or 0x1", (r: Receipt) => (r["status"] = "0x2")],
    ["a log from another transaction", (r: Receipt) => ((r.logs[0] as Record<string, unknown>)["transactionHash"] = hash(2))],
    ["a log from another block", (r: Receipt) => ((r.logs[0] as Record<string, unknown>)["blockNumber"] = "0x65")],
    [
      "a log from a competing block at the same height",
      (r: Receipt) => ((r.logs[0] as Record<string, unknown>)["blockHash"] = hash(1000)),
    ],
    ["a receipt with no block hash", (r: Receipt) => delete r["blockHash"]],
    ["a log with no block hash", (r: Receipt) => delete (r.logs[0] as Record<string, unknown>)["blockHash"]],
    ["a log at another transaction index", (r: Receipt) => ((r.logs[0] as Record<string, unknown>)["transactionIndex"] = "0x1")],
    ["a topic that is not 32 bytes", (r: Receipt) => ((r.logs[0] as Record<string, unknown>)["topics"] = [TRANSFER_TOPIC, "0x12", topicOf(address(1))])],
    [
      "two logs with the same logIndex",
      (r: Receipt) => r.logs.push({ ...(r.logs[0] as Record<string, unknown>) }),
    ],
  ])("rejects %s instead of counting its logs as payouts", async (_name, mutate) => {
    const receipt = validReceipt();
    mutate(receipt);
    await expect(read(receipt)).rejects.toMatchObject({ code: "E_MALFORMED_TX" });
  });

  it("reports a reverted transaction as moved nothing, even when the receipt still carries logs", async () => {
    const receipt = validReceipt();
    receipt["status"] = "0x00"; // padded spelling of 0x0
    const result = await read(receipt);
    expect(result.transactions).toEqual([{ hash: hash(0xabc), succeeded: false, blockNumber: 100 }]);
    expect(result.transfers).toEqual([]);
  });
});

describe("fetchTransfersByRange", () => {
  it("asks eth_getLogs for the token's transfers from the payer only, and skips reverted transactions", async () => {
    const { fetch, calls } = chain();
    const result = await fetchTransfersByRange(createRpc({ urls: "http://a", fetch }), { token: TOKEN, payers: [PAYER], fromBlock: 0, toBlock: 200 });
    expect(result.transfers.map((t) => t.to)).toEqual([address(1), address(2), address(6)]);
    const filter = calls.find((c) => c.method === "eth_getLogs")?.params[0] as { topics: string[][] };
    expect(filter.topics[1]).toEqual([`0x${PAYER.slice(2).padStart(64, "0")}`]);
  });

  it("refuses two disagreeing copies of one log answered in different chunks", async () => {
    // One log identity, answered about twice across a chunk boundary: in the first chunk as the
    // payer paying address(1) 10 at block 50, in the second as paying address(9) 999 at block
    // 150. Neither copy can be preferred, so the read fails instead of returning whichever the
    // walk happened to meet first.
    const topicOf = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;
    const log = (to: string, amount: bigint, blockNumber: number) => ({
      address: TOKEN,
      topics: [TRANSFER_TOPIC, topicOf(PAYER), topicOf(to)],
      data: `0x${amount.toString(16).padStart(64, "0")}`,
      blockNumber: `0x${blockNumber.toString(16)}`,
      blockHash: hash(999),
      transactionHash: hash(1),
      transactionIndex: "0x0",
      logIndex: "0x0",
      removed: false,
    });
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [{ fromBlock: string }] };
      const from = Number.parseInt(body.params[0].fromBlock, 16);
      const result = body.method === "eth_getLogs" ? [from < 100 ? log(address(1), 10n, 50) : log(address(9), 999n, 150)] : null;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        headers: { "content-type": "application/json" },
      });
    };
    await expect(
      fetchTransfersByRange(createRpc({ urls: "http://a", fetch }), { token: TOKEN, payers: [PAYER], fromBlock: 0, toBlock: 199, chunkSize: 100 }),
    ).rejects.toMatchObject({ code: "E_MALFORMED_TRANSFER" });
  });
});
