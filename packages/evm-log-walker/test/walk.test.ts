import { describe, expect, it } from "vitest";
import { RpcError } from "../src/errors.js";
import { createRpc } from "../src/rpc.js";
import { collectLogs, walkLogs, type Checkpoint, type Log } from "../src/walk.js";
import { createFakeChain, DEFAULT_ADDRESS, OTHER_ADDRESS, OTHER_TOPIC, TRANSFER_TOPIC } from "./fake-chain.js";

const MATCHING_BLOCKS = [10, 4_999, 5_000, 12_345, 20_000];

function chainWithLogs(options: Parameters<typeof createFakeChain>[0] = {}) {
  return createFakeChain({
    head: 21_000,
    logs: [
      ...MATCHING_BLOCKS.map((blockNumber) => ({ blockNumber })),
      { blockNumber: 100, address: OTHER_ADDRESS },
      { blockNumber: 200, topics: [OTHER_TOPIC] },
    ],
    ...options,
  });
}

const identity = (log: Log) => `${log.transactionHash}:${log.logIndex}`;

describe("walkLogs", () => {
  it("walks the range in chunks, filters by address and topic, and decodes quantities", async () => {
    const chain = chainWithLogs();
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs, summary } = await collectLogs({ rpc, address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC], fromBlock: 0 });

    expect(logs.map((log) => log.blockNumber)).toEqual(MATCHING_BLOCKS);
    expect(logs[0]).toMatchObject({ address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC], logIndex: 0, transactionIndex: 0, removed: false });
    expect(summary).toEqual({
      fromBlock: 0,
      toBlock: chain.finalized,
      batches: 5,
      logs: 5,
      calls: 5,
      rejectedCalls: 0,
      finalChunkSize: 5_000,
    });
  });

  it("shrinks the chunk when the endpoint caps the block span, then grows it back", async () => {
    const chain = chainWithLogs({ maxLogSpan: 1_000 });
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs, summary } = await collectLogs({ rpc, address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC], fromBlock: 0 });

    expect(logs.map((log) => log.blockNumber)).toEqual(MATCHING_BLOCKS);
    expect(new Set(logs.map(identity)).size).toBe(logs.length);
    // 5 000, 2 500 and 1 250 refused before 625 is accepted; later regrowth to 1 250 is refused again.
    expect(summary.rejectedCalls).toBeGreaterThanOrEqual(3);
    expect(summary.finalChunkSize).toBeLessThanOrEqual(1_000);
    expect(summary.calls).toBe(summary.batches + summary.rejectedCalls);
  });

  it("collects a large accepted batch without exceeding the function argument limit", async () => {
    const batchSize = 150_000;
    const chain = createFakeChain({
      head: 2,
      logs: [
        { blockNumber: 0 },
        ...Array.from({ length: batchSize }, () => ({ blockNumber: 1 })),
        { blockNumber: 2 },
      ],
    });
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs, summary } = await collectLogs({ rpc, fromBlock: 0, toBlock: 2, chunkSize: 1 });

    expect(logs).toHaveLength(batchSize + 2);
    expect(logs[0]!.blockNumber).toBe(0);
    expect(logs[1]!.blockNumber).toBe(1);
    expect(logs.at(-1)!.blockNumber).toBe(2);
    expect(logs.every((log, index) => log.logIndex === index)).toBe(true);
    expect(summary).toMatchObject({ batches: 3, calls: 3, rejectedCalls: 0, logs: batchSize + 2 });
  });

  it("shrinks the chunk when the endpoint caps the result count", async () => {
    const chain = createFakeChain({ head: 200, logs: [1, 2, 3, 4, 5].map((blockNumber) => ({ blockNumber })), maxLogResults: 2 });
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs, summary } = await collectLogs({ rpc, fromBlock: 0, toBlock: "latest" });

    expect(logs.map((log) => log.blockNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(summary.rejectedCalls).toBeGreaterThan(0);
  });

  it("shrinks the chunk when the endpoint refuses a span with an HTTP 403", async () => {
    const chain = chainWithLogs({ maxLogSpan: 50_000, httpRefusal: { aboveSpan: 2_000, status: 403 } });
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs, summary } = await collectLogs({ rpc, address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC], fromBlock: 0 });

    expect(logs.map((log) => log.blockNumber)).toEqual(MATCHING_BLOCKS);
    expect(summary.rejectedCalls).toBeGreaterThan(0);
    expect(summary.finalChunkSize).toBeLessThanOrEqual(2_000);
  });

  it("halves on a key-worded 403 only when the wording also names the span", async () => {
    const chain = chainWithLogs({ maxLogSpan: 50_000, httpRefusal: { aboveSpan: 2_000, status: 403, body: "Unauthorized: this block range requires an API key" } });
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs, summary } = await collectLogs({ rpc, address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC], fromBlock: 0 });

    expect(logs.map((log) => log.blockNumber)).toEqual(MATCHING_BLOCKS);
    expect(summary.finalChunkSize).toBeLessThanOrEqual(2_000);
  });

  it("never halves on a rate limit, or on a key problem that says nothing about the span", async () => {
    const wordings = [
      { logsFailure: { code: -32000, message: "daily request count exceeded, request rate limited" } },
      { logsFailure: { code: -32005, message: "rate limit exceeded" } },
      { logsFailure: { code: -32005, message: "project ID request rate exceeded" } },
      { maxLogSpan: 50_000, httpRefusal: { aboveSpan: 0, status: 403, body: "unauthorized: invalid api key" } },
      { maxLogSpan: 50_000, httpRefusal: { aboveSpan: 0, status: 403, body: "too many requests" } },
    ];
    for (const options of wordings) {
      const chain = chainWithLogs(options);
      const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

      const failure = await collectLogs({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0 }).then(() => null, (error: unknown) => error);

      expect(failure).toBeInstanceOf(RpcError);
      expect(chain.callsFor("eth_getLogs")).toHaveLength(1);
    }
  });

  it("matches the endpoint's own words, not the endpoint's name, when deciding to halve", async () => {
    const chain = chainWithLogs({ logsFailure: { code: -32601, message: "the method eth_getLogs does not exist" } });
    const rpc = createRpc({ urls: "https://too-large.example", fetch: chain.fetch });

    await expect(collectLogs({ rpc, fromBlock: 0 })).rejects.toBeInstanceOf(RpcError);
    expect(chain.callsFor("eth_getLogs")).toHaveLength(1);
  });

  it("reports a log with a malformed hash or quantity as E_RPC", async () => {
    const good = {
      address: DEFAULT_ADDRESS,
      topics: [TRANSFER_TOPIC],
      data: "0x",
      blockNumber: "0xa",
      blockHash: `0x${"1".repeat(64)}`,
      transactionHash: `0x${"2".repeat(64)}`,
      transactionIndex: "0x0",
      logIndex: "0x0",
    };
    const elements: unknown[] = [{ ...good, transactionHash: null }, { ...good, blockHash: "0x12" }, { ...good, logIndex: "latest" }, null, 1];
    for (const element of elements) {
      const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
        const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
        const result = method === "eth_getLogs" ? [element] : { number: "0x64" };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
      };
      const rpc = createRpc({ urls: "http://a", fetch: fetchImpl });

      await expect(collectLogs({ rpc, fromBlock: 0, toBlock: 100 })).rejects.toMatchObject({ code: "E_RPC" });
    }
  });

  it("rejects logs the endpoint should not have returned for the request", async () => {
    const good = {
      address: DEFAULT_ADDRESS,
      topics: [TRANSFER_TOPIC],
      data: "0x",
      blockNumber: "0xa",
      blockHash: `0x${"1".repeat(64)}`,
      transactionHash: `0x${"2".repeat(64)}`,
      transactionIndex: "0x0",
      logIndex: "0x0",
    };
    const cases: { logs: unknown[]; options?: object }[] = [
      // Another contract's log, though the filter named one address.
      { logs: [{ ...good, address: OTHER_ADDRESS }] },
      // Outside the chunk range, on either side.
      { logs: [{ ...good, blockNumber: "0x65" }] },
      { logs: [{ ...good, blockNumber: "0x4" }], options: { fromBlock: 5 } },
      // Off the topic filter, and missing the filtered topic entirely.
      { logs: [{ ...good, topics: [OTHER_TOPIC] }] },
      { logs: [{ ...good, topics: [] }] },
      // A wildcard position still requires a topic to be present there.
      { logs: [{ ...good, topics: [TRANSFER_TOPIC] }], options: { topics: [TRANSFER_TOPIC, null] } },
      { logs: [{ ...good, topics: [] }], options: { topics: [null] } },
      { logs: [{ ...good, topics: [TRANSFER_TOPIC] }], options: { topics: [TRANSFER_TOPIC, []] } },
      // The same log twice in one batch.
      { logs: [good, { ...good }] },
    ];
    for (const { logs, options } of cases) {
      const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
        const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
        const result = method === "eth_getLogs" ? logs : { number: "0x64" };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
      };
      const rpc = createRpc({ urls: "http://a", fetch: fetchImpl });

      await expect(
        collectLogs({ rpc, address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC], fromBlock: 0, toBlock: 100, ...options }),
      ).rejects.toMatchObject({ code: "E_RPC" });
    }
  });

  it("matches a checksummed address and topic against a lowercase filter", async () => {
    // Hex letters, so uppercasing really changes the spelling (unlike DEFAULT_ADDRESS).
    const requested = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd" as const;
    const returned = "0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd";
    expect(returned.toLowerCase()).toBe(requested);
    expect(returned).not.toBe(requested);
    const log = (blockNumber: string, logIndex: string) => ({
      address: returned,
      topics: [TRANSFER_TOPIC.toUpperCase().replace("0X", "0x")],
      data: "0x",
      blockNumber,
      blockHash: `0x${"1".repeat(64)}`,
      transactionHash: `0x${"2".repeat(64)}`,
      transactionIndex: "0x0",
      logIndex,
    });
    const serving = (batches: unknown[][]) => {
      let call = 0;
      const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
        const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
        const result = method === "eth_getLogs" ? batches[call++] : { number: "0x64" };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
      };
      return createRpc({ urls: "http://a", fetch: fetchImpl });
    };
    const options = { address: requested, topics: [TRANSFER_TOPIC], fromBlock: 0, toBlock: 1, chunkSize: 1 };

    const { logs } = await collectLogs({ rpc: serving([[log("0x0", "0x0")], [log("0x1", "0x1")]]), ...options });
    expect(logs.map((entry) => entry.address)).toEqual([returned, returned]);
  });

  it("tracks duplicate identities per batch only, so streaming stays memory-bounded", async () => {
    const log = (blockNumber: string) => ({
      address: DEFAULT_ADDRESS,
      topics: [TRANSFER_TOPIC],
      data: "0x",
      blockNumber,
      blockHash: `0x${"1".repeat(64)}`,
      transactionHash: `0x${"2".repeat(64)}`,
      transactionIndex: "0x0",
      logIndex: "0x0",
    });
    let call = 0;
    const batches = [[log("0x0")], [log("0x1")]];
    const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
      const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
      const result = method === "eth_getLogs" ? batches[call++] : { number: "0x64" };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
    };
    const rpc = createRpc({ urls: "http://a", fetch: fetchImpl });

    // The same identity in a later batch is not retained from the earlier one; a repeat
    // inside one batch is still rejected (covered above).
    const { logs } = await collectLogs({
      rpc,
      address: DEFAULT_ADDRESS,
      topics: [TRANSFER_TOPIC],
      fromBlock: 0,
      toBlock: 1,
      chunkSize: 1,
    });
    expect(logs).toHaveLength(2);
  });

  it("snapshots the caller's address and topic arrays for the whole walk", async () => {
    const log = (blockNumber: string, logIndex: string) => ({
      address: DEFAULT_ADDRESS,
      topics: [TRANSFER_TOPIC, OTHER_TOPIC],
      data: "0x",
      blockNumber,
      blockHash: `0x${"1".repeat(64)}`,
      transactionHash: `0x${"2".repeat(64)}`,
      transactionIndex: "0x0",
      logIndex,
    });
    const batches = [[log("0x0", "0x0")], [log("0x1", "0x1")]];
    const filters: Record<string, unknown>[] = [];
    let call = 0;
    const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
      const { id, method, params } = JSON.parse(String(init?.body)) as {
        id: number;
        method: string;
        params: Record<string, unknown>[];
      };
      if (method === "eth_getLogs") filters.push(params[0]!);
      const result = method === "eth_getLogs" ? batches[call++] : { number: "0x64" };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
    };
    const rpc = createRpc({ urls: "http://a", fetch: fetchImpl });
    const address = [DEFAULT_ADDRESS];
    const alternatives = [TRANSFER_TOPIC];
    const topics: (typeof TRANSFER_TOPIC | typeof OTHER_TOPIC | (typeof TRANSFER_TOPIC)[] | null)[] = [alternatives, null];
    const walk = walkLogs({ rpc, address, topics, fromBlock: 0, toBlock: 1, chunkSize: 1 });

    const first = await walk.next();
    expect(first.done).toBe(false);
    // Mutating every caller-owned array mid-walk must change neither the next request
    // nor what validation accepts.
    address[0] = OTHER_ADDRESS;
    alternatives[0] = OTHER_TOPIC;
    topics[1] = TRANSFER_TOPIC;
    topics.push(TRANSFER_TOPIC);

    const second = await walk.next();
    expect(second.done).toBe(false);
    if (!second.done) expect(second.value.logs).toHaveLength(1);
    expect(filters).toHaveLength(2);
    expect(filters[1]).toMatchObject({ address: [DEFAULT_ADDRESS], topics: [[TRANSFER_TOPIC], null] });
    expect((await walk.next()).done).toBe(true);
  });

  it("matches multi-address filters, topic alternatives, and later topic positions", async () => {
    const base = {
      data: "0x",
      blockNumber: "0xa",
      blockHash: `0x${"1".repeat(64)}`,
      transactionIndex: "0x0",
    };
    const logs = [
      { ...base, address: OTHER_ADDRESS, topics: [OTHER_TOPIC, TRANSFER_TOPIC], transactionHash: `0x${"2".repeat(64)}`, logIndex: "0x0" },
      { ...base, address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC, TRANSFER_TOPIC], transactionHash: `0x${"3".repeat(64)}`, logIndex: "0x1" },
    ];
    const serving = (result: unknown[]) => {
      const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
        const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: method === "eth_getLogs" ? result : { number: "0x64" } }), {
          status: 200,
        });
      };
      return createRpc({ urls: "http://a", fetch: fetchImpl });
    };
    const options = {
      address: [DEFAULT_ADDRESS, OTHER_ADDRESS],
      topics: [[TRANSFER_TOPIC, OTHER_TOPIC], TRANSFER_TOPIC],
      fromBlock: 0,
      toBlock: 100,
    };

    await expect(collectLogs({ rpc: serving(logs), ...options })).resolves.toMatchObject({ logs: [{}, {}] });
    // Second position off the filter.
    await expect(
      collectLogs({ rpc: serving([{ ...logs[0], topics: [OTHER_TOPIC, OTHER_TOPIC] }]), ...options }),
    ).rejects.toMatchObject({ code: "E_RPC" });
  });

  it("accepts any address and topic when the filter leaves them open", async () => {
    const chain = chainWithLogs();
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs } = await collectLogs({ rpc, topics: [null], fromBlock: 0, toBlock: 300 });

    expect(logs.map((log) => log.blockNumber)).toEqual([10, 100, 200]);
  });

  it("treats an empty address list as no restriction, as the wire filter does", async () => {
    // `address: []` is sent as-is and endpoints read it as every address, so validation must
    // not reject the logs that come back for it.
    const log = {
      address: OTHER_ADDRESS,
      topics: [TRANSFER_TOPIC],
      data: "0x",
      blockNumber: "0xa",
      blockHash: `0x${"1".repeat(64)}`,
      transactionHash: `0x${"2".repeat(64)}`,
      transactionIndex: "0x0",
      logIndex: "0x0",
    };
    const fetchImpl: typeof globalThis.fetch = async (_input, init) => {
      const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
      const result = method === "eth_getLogs" ? [log] : { number: "0x64" };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
    };
    const rpc = createRpc({ urls: "http://a", fetch: fetchImpl });

    const { logs } = await collectLogs({ rpc, address: [], topics: [TRANSFER_TOPIC], fromBlock: 0, toBlock: 100 });

    expect(logs.map((entry) => entry.address)).toEqual([OTHER_ADDRESS]);
  });

  it("gives up with E_LOGS_UNAVAILABLE when even the smallest chunk is refused", async () => {
    const chain = chainWithLogs({ maxLogSpan: null });
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    await expect(collectLogs({ rpc, fromBlock: 0 })).rejects.toMatchObject({
      code: "E_LOGS_UNAVAILABLE",
      message: expect.stringContaining("refused eth_getLogs for 1 block(s)"),
    });
    // 5 000 halves down to 1: 13 refused calls.
    expect(chain.callsFor("eth_getLogs")).toHaveLength(13);
  });

  it("checkpoints after each handled batch, and a resume from one neither repeats nor skips logs", async () => {
    const chain = chainWithLogs();
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });
    const filter = { rpc, address: DEFAULT_ADDRESS, topics: [TRANSFER_TOPIC] };
    const batches: Log[][] = [];
    const checkpoints: Checkpoint[] = [];

    for await (const batch of walkLogs({ ...filter, fromBlock: 0, onCheckpoint: (cp) => void checkpoints.push(cp) })) {
      batches.push(batch.logs);
      // The checkpoint for this batch has not fired yet: it fires once the consumer asks for the next one.
      expect(checkpoints).toHaveLength(batches.length - 1);
    }
    expect(checkpoints.map((cp) => cp.nextBlock)).toEqual([5_000, 10_000, 15_000, 20_000, chain.finalized + 1]);
    expect(checkpoints.every((cp) => cp.toBlock === chain.finalized)).toBe(true);

    // Simulate a restart after the second checkpoint was stored.
    const handled = batches.slice(0, 2).flat();
    const { logs: rest } = await collectLogs({ ...filter, fromBlock: checkpoints[1]!.nextBlock });

    expect(handled.map((log) => log.blockNumber)).toEqual([10, 4_999, 5_000]);
    expect(rest.map((log) => log.blockNumber)).toEqual([12_345, 20_000]);
  });

  it("resolves toBlock from a tag once, or takes a number as is", async () => {
    const chain = chainWithLogs();
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const latest = await collectLogs({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0, toBlock: "latest" });
    expect(latest.summary.toBlock).toBe(21_000);

    const bounded = await collectLogs({ rpc, address: DEFAULT_ADDRESS, fromBlock: 0, toBlock: 100 });
    expect(bounded.summary.toBlock).toBe(100);
    expect(bounded.logs.map((log) => log.blockNumber)).toEqual([10]);
  });

  it("returns an empty summary when fromBlock is past toBlock", async () => {
    const chain = chainWithLogs();
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    const { logs, summary } = await collectLogs({ rpc, fromBlock: 500, toBlock: 100 });

    expect(logs).toEqual([]);
    expect(summary.calls).toBe(0);
  });

  it("propagates errors that are not range limits", async () => {
    const chain = chainWithLogs({ logsFailure: { code: -32601, message: "the method eth_getLogs does not exist" } });
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    await expect(collectLogs({ rpc, fromBlock: 0 })).rejects.toBeInstanceOf(RpcError);
    expect(chain.callsFor("eth_getLogs")).toHaveLength(1);
  });

  it("stops when the signal is aborted", async () => {
    const chain = chainWithLogs();
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    await expect(collectLogs({ rpc, fromBlock: 0, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(chain.callsFor("eth_getLogs")).toHaveLength(0);
  });

  it("rejects unusable arguments before making a call", async () => {
    const chain = chainWithLogs();
    const rpc = createRpc({ urls: "http://a", fetch: chain.fetch });

    await expect(collectLogs({ rpc, fromBlock: -1 })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    await expect(collectLogs({ rpc, fromBlock: 0, chunkSize: 0 })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    await expect(collectLogs({ rpc, fromBlock: 0, chunkSize: 10, minChunkSize: 20 })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    await expect(collectLogs({ rpc, fromBlock: 0, address: "0x1234" })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    await expect(collectLogs({ rpc, fromBlock: 0, topics: ["0xabc"] })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
    expect(chain.calls).toHaveLength(0);
  });
});
