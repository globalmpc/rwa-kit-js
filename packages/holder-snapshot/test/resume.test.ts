/** An interrupted snapshot continues from a checkpoint, and is verified like any other. */
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRpc } from "@globalmpc/evm-log-walker";
import { describe, expect, it } from "vitest";
import { parseCheckpoint, serializeCheckpoint, type SnapshotCheckpoint } from "../src/checkpoint.js";
import { EXIT, runHolderSnapshot } from "../src/cli/holder-snapshot.js";
import { takeSnapshot, type SnapshotOptions } from "../src/snapshot.js";
import { fakeChain, holder, mint, TOKEN, TREASURY, type FakeChainOptions, type FakeTransfer } from "./fake-chain.js";
import { memoryIo } from "./io.js";

const HISTORY: FakeTransfer[] = [
  mint(TREASURY, 1_000n, 10),
  { blockNumber: 6_000, from: TREASURY, to: holder(1), value: 300n },
  { blockNumber: 12_000, from: TREASURY, to: holder(2), value: 200n },
  { blockNumber: 18_000, from: holder(1), to: holder(3), value: 100n },
];

const chain = (options: FakeChainOptions = {}) => fakeChain({ head: 20_000, transfers: HISTORY, ...options });
const rpcFor = (options: FakeChainOptions = {}) => createRpc({ urls: "https://r.example", fetch: chain(options).fetch, retries: 0 });
const base: SnapshotOptions = { token: TOKEN, block: 20_000, fromBlock: 10 };

/** The checkpoint left when the endpoint stops answering part way. */
async function interrupted(): Promise<SnapshotCheckpoint> {
  let latest: (() => SnapshotCheckpoint) | undefined;
  await expect(
    takeSnapshot(rpcFor({ logsFailFrom: 12_000 }), { ...base, onCheckpoint: ({ checkpoint }) => void (latest = checkpoint) }),
  ).rejects.toThrow(/backend unavailable/);
  return parseCheckpoint(serializeCheckpoint(latest!()));
}

describe("resuming a snapshot", () => {
  it("gives the same result as an uninterrupted one, reading only what is left", async () => {
    const checkpoint = await interrupted();
    expect(checkpoint.nextBlock).toBe(10_010);
    const rest = chain();
    const resumed = await takeSnapshot(createRpc({ urls: "https://r.example", fetch: rest.fetch }), { ...base, resume: checkpoint });
    expect(resumed).toEqual(await takeSnapshot(rpcFor(), base));
    expect(resumed.verification.verified).toBe(true);
    const first = rest.calls.find((call) => call.method === "eth_getLogs")?.params[0] as { fromBlock: string };
    expect(Number(first.fromBlock)).toBe(10_010);
  });

  it("counts the transfers of the checkpoint in its progress", async () => {
    const checkpoint = await interrupted();
    expect(checkpoint.transfers).toBeGreaterThan(0);
    const seen: number[] = [];
    await takeSnapshot(rpcFor(), { token: TOKEN, resume: checkpoint, onProgress: ({ transfers }) => void seen.push(transfers) });
    expect(seen[0]).toBeGreaterThanOrEqual(checkpoint.transfers);
    expect(seen.at(-1)).toBe(HISTORY.length);
  });

  it("refuses to build a checkpoint once a later batch has been applied", async () => {
    let first: (() => SnapshotCheckpoint) | undefined;
    let batches = 0;
    await takeSnapshot(rpcFor(), {
      ...base,
      onCheckpoint: ({ checkpoint }) => {
        batches++;
        first ??= checkpoint;
        if (batches === 1) expect(() => checkpoint()).not.toThrow();
      },
    });
    expect(batches).toBeGreaterThan(1);
    expect(() => first!()).toThrow(/after a later batch was applied/);
  });

  it("works out the history start's origin again instead of trusting the checkpoint's", async () => {
    const unconfirmed = { confirmCreation: false };
    let latest: (() => SnapshotCheckpoint) | undefined;
    await expect(
      takeSnapshot(rpcFor({ ...unconfirmed, logsFailFrom: 12_000 }), { token: TOKEN, block: 20_000, onCheckpoint: ({ checkpoint }) => void (latest = checkpoint) }),
    ).rejects.toThrow(/backend unavailable/);
    const checkpoint = parseCheckpoint(serializeCheckpoint(latest!()));
    expect(checkpoint.fromBlockOrigin).toBe("creation-unconfirmed");

    for (const forged of ["creation", "given"] as const) {
      const snapshot = await takeSnapshot(rpcFor(unconfirmed), { token: TOKEN, resume: { ...checkpoint, fromBlockOrigin: forged } });
      expect(snapshot.source.fromBlockOrigin).toBe("creation-unconfirmed");
      expect(snapshot.verification.verified).toBe(false);
    }
    // A start that is not the creation block needs the caller to vouch for it.
    await expect(takeSnapshot(rpcFor(unconfirmed), { token: TOKEN, resume: { ...checkpoint, fromBlock: 5 } })).rejects.toThrow(/pass fromBlock 5/);
  });

  it("cannot be paid from when the checkpoint was edited", async () => {
    const checkpoint = await interrupted();
    checkpoint.holders.find((entry) => entry.address === TREASURY)!.balance += 1n;
    const snapshot = await takeSnapshot(rpcFor(), { token: TOKEN, resume: checkpoint });
    expect(snapshot.verification.verified).toBe(false);
  });

  it("works from a checkpoint of a finished replay", async () => {
    let latest: (() => SnapshotCheckpoint) | undefined;
    const whole = await takeSnapshot(rpcFor(), { ...base, onCheckpoint: ({ checkpoint }) => void (latest = checkpoint) });
    expect(latest!().nextBlock).toBe(20_001);
    expect(await takeSnapshot(rpcFor(), { ...base, resume: latest!() })).toEqual(whole);
  });

  it.each([
    ["another token", { token: holder(5) }],
    ["another block", { block: 19_000 }],
    ["another start", { fromBlock: 11 }],
  ])("refuses %s", async (_name, change) => {
    const resume = await interrupted();
    await expect(takeSnapshot(rpcFor(), { token: TOKEN, resume, ...change })).rejects.toMatchObject({ code: "E_INVALID_ARGUMENT" });
  });

  it("refuses another chain", async () => {
    const resume = await interrupted();
    await expect(takeSnapshot(rpcFor({ chainId: 1 }), { token: TOKEN, resume })).rejects.toThrow(/chain 56/);
  });

  it.each([
    ["not JSON", "{"],
    ["another kind", "{}"],
  ])("refuses a file that is %s", (_name, text) => {
    expect(() => parseCheckpoint(text)).toThrow(/checkpoint file/);
  });

  it.each([
    ["a token", { token: "x" }],
    ["an origin", { fromBlockOrigin: "guess" }],
    ["holders", { holders: 1 }],
    ["a holder", { holders: [{ address: holder(1), balance: "0" }] }],
    ["a next block", { nextBlock: 30_000 }],
    ["a count", { transfers: -1 }],
    ["unique holders", { holders: [{ address: holder(1), balance: "1" }, { address: holder(1), balance: "1" }] }],
  ])("refuses a checkpoint without %s", async (_name, change) => {
    const text = JSON.stringify({ ...JSON.parse(serializeCheckpoint(await interrupted())), ...change });
    expect(() => parseCheckpoint(text)).toThrow(/checkpoint file/);
  });
});

describe("--checkpoint", () => {
  const argv = ["snapshot", "--token", TOKEN, "--block", "20000", "--from-block", "10", "--rpc", "https://r.example", "--checkpoint", "c.json", "--out", "snap.json"];

  it("saves on an interruption, resumes on the next run, then removes the file", async () => {
    const first = memoryIo(chain({ logsFailFrom: 12_000 }).fetch);
    expect(await runHolderSnapshot(argv, first.io)).toBe(EXIT.FAILED);
    expect(parseCheckpoint(first.files.get("c.json")!).nextBlock).toBe(10_010);

    const second = memoryIo(chain().fetch);
    second.files.set("c.json", first.files.get("c.json")!);
    expect(await runHolderSnapshot(argv, second.io)).toBe(EXIT.OK);
    expect(second.err.join("\n")).toContain("resuming     from block 10010 of 20000");
    expect(second.files.has("c.json")).toBe(false);
    expect(second.files.has("snap.json")).toBe(true);
  });

  it("refuses a bad --batch-size before the replay, not after it", async () => {
    const { fetch } = chain();
    const methods: string[] = [];
    const counting = ((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string } | { method: string }[];
      methods.push(...(Array.isArray(body) ? body : [body]).map((call) => call.method));
      return fetch(url, init);
    }) as typeof fetch;
    const run = memoryIo(counting);
    expect(await runHolderSnapshot([...argv, "--batch-size", "0"], run.io)).not.toBe(EXIT.OK);
    expect(run.err.join("\n")).toContain("batchSize must be a positive integer");
    expect(methods).not.toContain("eth_getLogs");
    await expect(takeSnapshot(rpcFor(), { ...base, sample: 0 })).rejects.toThrow(/sample must be a positive integer/);
  });

  it("reports the endpoint's failure when the last save on an interruption fails too", async () => {
    const run = memoryIo(chain({ logsFailFrom: 12_000 }).fetch);
    const write = run.io.writeFile!;
    let writes = 0;
    run.io.writeFile = async (path, data) => {
      if (++writes > 1) throw Object.assign(new Error(`ENOSPC: ${path}`), { code: "ENOSPC" });
      await write(path, data);
    };
    expect(await runHolderSnapshot(argv, run.io)).toBe(EXIT.FAILED);
    expect(writes).toBeGreaterThan(1);
    expect(run.err.join("\n")).toContain("backend unavailable");
    expect(run.err.join("\n")).not.toContain("ENOSPC");
    // The last save that worked stands.
    expect(parseCheckpoint(run.files.get("c.json")!).nextBlock).toBe(5_010);
  });

  it("goes on replaying when a periodic save fails, and says so once", async () => {
    const run = memoryIo(chain().fetch);
    const write = run.io.writeFile!;
    let attempts = 0;
    run.io.writeFile = async (path, data) => {
      if (path === "c.json") {
        attempts++;
        throw Object.assign(new Error(`ENOSPC: ${path}`), { code: "ENOSPC" });
      }
      await write(path, data);
    };
    let clock = 0;
    run.io.now = () => (clock += 60_000);
    expect(await runHolderSnapshot(argv, run.io)).toBe(EXIT.OK);
    expect(attempts).toBeGreaterThan(1);
    expect(run.files.has("snap.json")).toBe(true);
    expect(run.err.filter((line) => line.startsWith("checkpoint   not saved to c.json (ENOSPC"))).toHaveLength(1);
  });

  it("saves on an interruption a state whose periodic save failed", async () => {
    const run = memoryIo(chain({ logsFailFrom: 12_000 }).fetch);
    const write = run.io.writeFile!;
    let failing = true;
    run.io.writeFile = async (path, data) => {
      // The save of the last batch before the endpoint dies fails once; the disk is then freed.
      if (path === "c.json" && failing && parseCheckpoint(data).nextBlock === 10_010) {
        failing = false;
        throw Object.assign(new Error(`ENOSPC: ${path}`), { code: "ENOSPC" });
      }
      await write(path, data);
    };
    let clock = 0;
    run.io.now = () => (clock += 60_000);
    expect(await runHolderSnapshot(argv, run.io)).toBe(EXIT.FAILED);
    expect(run.err.join("\n")).toContain("checkpoint   not saved to c.json (ENOSPC");
    expect(parseCheckpoint(run.files.get("c.json")!).nextBlock).toBe(10_010);
  });

  it("refuses a checkpoint and an output that name the same file, before reading anything", async () => {
    for (const [checkpoint, out] of [["snap.json", "snap.json"], ["./snap.json", "snap.json"], ["Snap.JSON", "snap.json"]] as const) {
      const run = memoryIo(chain().fetch);
      const same = argv.map((arg) => (arg === "c.json" ? checkpoint : arg === "snap.json" ? out : arg));
      if (checkpoint === "Snap.JSON" && process.platform !== "darwin" && process.platform !== "win32") continue;
      expect(await runHolderSnapshot(same, run.io)).toBe(EXIT.USAGE);
      expect(run.err.join("\n")).toContain("--checkpoint and --out must name different files");
      expect(run.files.size).toBe(0);
    }
  });

  it("refuses an output that reaches the checkpoint through a symlink or a hard link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "holder-snapshot-paths-"));
    try {
      const refused = async (checkpoint: string, out: string): Promise<void> => {
        const run = memoryIo(chain().fetch);
        const same = argv.map((arg) => (arg === "c.json" ? checkpoint : arg === "snap.json" ? out : arg));
        expect(await runHolderSnapshot(same, run.io)).toBe(EXIT.USAGE);
        expect(run.err.join("\n")).toContain("--checkpoint and --out must name different files");
      };
      const checkpoint = join(dir, "c.json");
      symlinkSync("c.json", join(dir, "latest.json"));
      await refused(checkpoint, join(dir, "latest.json"));
      writeFileSync(checkpoint, "{}");
      await refused(checkpoint, join(dir, "latest.json"));
      linkSync(checkpoint, join(dir, "hard.json"));
      await refused(checkpoint, join(dir, "hard.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows a symlink before it collapses `..`, so a path through a link cannot hide the checkpoint", async () => {
    const dir = mkdtempSync(join(tmpdir(), "holder-snapshot-dotdot-"));
    try {
      mkdirSync(join(dir, "other", "dir"), { recursive: true });
      mkdirSync(join(dir, "work"));
      symlinkSync(join(dir, "other", "dir"), join(dir, "work", "alias"));
      const checkpoint = join(dir, "other", "c.json");
      const out = `${join(dir, "work", "alias")}/../c.json`;
      const run = memoryIo(chain().fetch);
      const same = argv.map((arg) => (arg === "c.json" ? checkpoint : arg === "snap.json" ? out : arg));
      expect(await runHolderSnapshot(same, run.io)).toBe(EXIT.USAGE);
      expect(run.err.join("\n")).toContain("--checkpoint and --out must name different files");
      expect(run.files.size).toBe(0);

      const elsewhere = argv.map((arg) => (arg === "c.json" ? join(dir, "work", "c.json") : arg === "snap.json" ? out : arg));
      const other = memoryIo(chain().fetch);
      expect(await runHolderSnapshot(elsewhere, other.io)).not.toBe(EXIT.USAGE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports progress of a long run on stderr, and nothing for a quick one", async () => {
    const quick = memoryIo(chain().fetch);
    await runHolderSnapshot(argv, quick.io);
    expect(quick.err).toEqual([]);

    const slow = memoryIo(chain().fetch);
    let clock = 0;
    slow.io.now = () => (clock += 60_000);
    await runHolderSnapshot([...argv, "--json"], slow.io);
    expect(slow.err.some((line) => line.startsWith("replaying    to block"))).toBe(true);
    expect(slow.err.some((line) => line.startsWith("checking     "))).toBe(true);
    expect(() => JSON.parse(slow.out.join("\n")) as unknown).not.toThrow();

    const recheck = memoryIo(chain().fetch);
    recheck.io.now = () => (clock += 60_000);
    recheck.files.set("snap.json", slow.files.get("snap.json")!);
    await runHolderSnapshot(["distribute", "--token", TOKEN, "--snapshot", "snap.json", "--pool", "10", "--decimals", "6", "--rpc", "https://r.example", "--batch-size", "2"], recheck.io);
    expect(recheck.err.some((line) => line.startsWith("rechecking   "))).toBe(true);
  });

  it("does not start over when the checkpoint cannot be read", async () => {
    const run = memoryIo(chain().fetch);
    run.io.readFile = async () => {
      throw Object.assign(new Error("EACCES: c.json"), { code: "EACCES" });
    };
    expect(await runHolderSnapshot(argv, run.io)).toBe(EXIT.FAILED);
    expect(run.files.has("snap.json")).toBe(false);
  });

  it("writes and removes a real file", async () => {
    const { mkdtemp, readdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "holder-snapshot-"));
    const path = join(directory, "c.json");
    const run = (fetch: typeof globalThis.fetch) =>
      runHolderSnapshot(
        ["snapshot", "--token", TOKEN, "--block", "20000", "--from-block", "10", "--rpc", "https://r.example", "--checkpoint", path],
        { stdout: () => {}, stderr: () => {}, env: {}, fetch },
      );
    try {
      expect(await run(chain({ logsFailFrom: 12_000 }).fetch)).toBe(EXIT.FAILED);
      expect(await readdir(directory)).toEqual(["c.json"]);
      expect(await run(chain().fetch)).toBe(EXIT.OK);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
