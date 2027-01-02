import {
  createBlockTimestampCache,
  findCreationBlock,
  groupByUtcDay,
  resolveBlock,
  utcDay,
  walkLogs,
  type BlockTag,
  type Hex,
  type Log,
  type Rpc,
} from "@globalmpc/evm-log-walker";
import { assertSingleChain, maskError, publishableLabel, readChainId } from "./endpoints.js";
import { StatsError } from "./errors.js";
import { utcDateRange } from "./format.js";
import { computeHolderCounts } from "./metrics/holders.js";
import { splitGas } from "./metrics/gas.js";
import { computeReturnRate, type DayWallets } from "./metrics/retention.js";
import { countTransactions } from "./metrics/transactions.js";
import { activeWalletSet } from "./metrics/wallets.js";
import type { DayRecord, Report } from "./schema.js";
import { decodeTransfer, TRANSFER_TOPIC, type Transfer } from "./transfers.js";
import { fetchTransactionSummaries, type TxSummary } from "./tx.js";

// Bumped by hand alongside package.json's "version" at release time; recorded on every report so
// a reader knows which computation rules produced it.
const PACKAGE_VERSION = "0.2.1";

// The longest lookback retention uses (`return30d`), so the earliest day it needs before the first
// published day.
const RETENTION_LOOKBACK_DAYS = 30;


export interface ReportOptions {
  /** The endpoint client. With fallback endpoints it must come from `connectSameChain`. */
  rpc: Rpc;
  address: Hex;
  /**
   * How the endpoint (or endpoints) are named in the report. Default: by position, `"endpoint-1"`.
   * Plain text such as `"my node"` is kept as given. Every URL inside it is replaced by a position
   * name, because a keyed provider can put the key anywhere in the address, the subdomain included.
   */
  sourceLabel?: string;
  /** First block of the walk. Defaults to the contract's creation block, which needs an archive endpoint. */
  fromBlock?: number;
  /**
   * Set when an explicit `fromBlock` is the contract's creation block. Holders are only computed
   * when the walk is known to start there: `fromBlock` omitted (found by `findCreationBlock`) or
   * this flag set. Otherwise `holders` and `holdersAsOfBlock` are `null` for every day.
   *
   * The flag is trusted, not checked: verifying it would need the same archive-state lookup that
   * passing a stored creation block exists to avoid. A wrong claim is caught only if a balance
   * later goes negative, so pass it only for a block that came from `findCreationBlock`.
   */
  fromBlockIsCreation?: boolean;
  /** Last block, inclusive, or a tag resolved once at the start. Default `"finalized"`. */
  toBlock?: number | BlockTag;
  /** How many of the most recent UTC days to publish: a whole number, 1 or more. Default 30. The walk always starts at `fromBlock`. */
  days?: number;
  /** Largest block span per `eth_getLogs` call, passed through to `evm-log-walker`. */
  chunkSize?: number;
  label?: string;
  /** Overrides the clock, in milliseconds since epoch. For tests only. */
  now?: () => number;
}

/**
 * Reads every `Transfer` log for `address` from `fromBlock` to `toBlock` and turns it into a
 * `Report`: daily transactions, active wallets, cumulative holders, 7-day and 30-day wallet
 * return, and the sponsored-vs-user-paid gas split, one entry per UTC day.
 *
 * Holders are replayed from `fromBlock` regardless of `days`, because a holder count is cumulative
 * since the contract's creation, not a per-day figure — see `metrics/holders.ts`. `days` only
 * trims how much of that computed history is included in the returned report. Holders are only
 * computed when the walk is known to start at the creation block (`fromBlock` omitted, or
 * `fromBlockIsCreation: true`): a replay that starts late can miss balances without any transfer
 * ever going negative, and would publish a plausible but too-low count. Otherwise
 * `holders`/`holdersAsOfBlock` are `null` for every day. A return rate also requires full coverage
 * of the preceding UTC days, so a window that includes a partial first day yields `null`.
 *
 * Days run from the first day with a `Transfer` log to the UTC day of `toBlock`, so quiet recent
 * days are published as empty days rather than dropped.
 *
 * With a client from `connectSameChain`, an error it throws has the endpoints' keys masked and
 * carries no cause, even when the walker quotes a value an endpoint sent in a successful answer.
 */
export async function computeReport(options: ReportOptions): Promise<Report> {
  try {
    return await buildReport(options);
  } catch (error) {
    throw maskError(options.rpc, error);
  }
}

async function buildReport(options: ReportOptions): Promise<Report> {
  const { rpc } = options;
  const windowDays = options.days ?? 30;
  if (!Number.isSafeInteger(windowDays) || windowDays < 1) {
    throw new StatsError("E_INVALID_ARGUMENT", `days must be a whole number, 1 or more, got ${String(windowDays)}`);
  }
  assertSingleChain(rpc);
  const chainId = await readChainId(rpc);
  const toBlock = await resolveBlock(rpc, options.toBlock ?? "finalized");
  const fromBlock = options.fromBlock ?? (await findCreationBlock(rpc, options.address)).blockNumber;
  const startsAtCreation = options.fromBlock === undefined || options.fromBlockIsCreation === true;
  const sourceLabel = publishableLabel(rpc, options.sourceLabel ?? rpc.urls.map((_, index) => `endpoint-${index + 1}`).join(", "));

  const logs = await collectTransfers(rpc, {
    address: options.address,
    fromBlock,
    toBlock,
    ...(options.chunkSize !== undefined ? { chunkSize: options.chunkSize } : {}),
  });

  const nowMs = (options.now ?? Date.now)();
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);

  const cache = createBlockTimestampCache(rpc);
  const logsByDay = await groupByUtcDay(logs, cache);
  const lastDate = utcDay(await cache.timestamp(toBlock));
  const firstDate = logsByDay.keys().next().value ?? lastDate;
  const allDates = utcDateRange(firstDate, lastDate);

  const transfersByDay = new Map<string, Transfer[]>(
    allDates.map((date) => [date, (logsByDay.get(date) ?? []).map(decodeTransfer)]),
  );
  const holdersByDay = startsAtCreation
    ? computeHolderCounts(transfersByDay, allDates)
    : new Map<string, number | null>(allDates.map((date) => [date, null]));
  const holdersAsOfByDay = holdersAsOfBlocks(allDates, logsByDay, fromBlock);

  // Receipts are only needed for the published days and the window retention looks back over;
  // holders come from the logs alone.
  const computedDates = allDates.slice(-(windowDays + RETENTION_LOOKBACK_DAYS));
  const txSummaries = await fetchTransactionSummaries(
    rpc,
    computedDates.flatMap((date) => hashesOf(logsByDay, date)),
  );

  const walletsByDay: DayWallets[] = computedDates.map((date) => ({
    date,
    wallets: activeWalletSet(hashesOf(logsByDay, date), txSummaries),
  }));
  const return7d = computeReturnRate(walletsByDay, 7);
  const return30d = computeReturnRate(walletsByDay, 30);

  // Only the first rate in each window can depend on a partial first day.
  // Skip the extra header read if neither rate will appear in the report.
  const firstPublished = Math.max(0, computedDates.length - windowDays);
  const boundaries = [[7, return7d], [30, return30d]] as const;
  if (
    !startsAtCreation && fromBlock > 0 && computedDates[0] === firstDate &&
    boundaries.some(([n, rates]) => n >= firstPublished && rates[n] != null)
  ) {
    // The preceding block must fall before the first date. Its header may
    // be missing or its timestamp may be outside the supported Date range.
    const priorDate = await cache.timestamp(fromBlock - 1).then(utcDay).catch(() => null);
    if (priorDate === null || priorDate >= firstDate) {
      for (const [n, rates] of boundaries) {
        if (n < rates.length) rates[n] = null;
      }
    }
  }

  const days = buildDayRecords({
    dates: computedDates,
    logsByDay,
    txSummaries,
    holdersByDay,
    holdersAsOfByDay,
    walletsByDay,
    return7d,
    return30d,
    todayUtc,
    sourceLabel,
  });

  return {
    package: "@globalmpc/dapp-stats",
    version: PACKAGE_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    chain: { chainId },
    contract: options.label !== undefined ? { address: options.address, label: options.label } : { address: options.address },
    days: days.slice(-windowDays),
  };
}

/**
 * Every `Transfer` log in the range. Stops at the first batch holding a four-topic one, so a
 * contract this package cannot read fails then, not after the whole history has been walked.
 */
async function collectTransfers(
  rpc: Rpc,
  range: { address: Hex; fromBlock: number; toBlock: number; chunkSize?: number },
): Promise<Log[]> {
  const logs: Log[] = [];
  for await (const batch of walkLogs({ rpc, topics: [TRANSFER_TOPIC], ...range })) {
    for (const log of batch.logs) {
      if (log.topics.length === 4 && log.topics[0]?.toLowerCase() === TRANSFER_TOPIC) {
        throw new StatsError(
          "E_UNSUPPORTED_CONTRACT",
          `${range.address} emits a four-topic Transfer event, as ERC-721 (NFT) contracts do; this package reads ERC-20 tokens only ` +
            `(first seen in ${log.transactionHash}#${log.logIndex})`,
        );
      }
      logs.push(log);
    }
  }
  return logs;
}

function hashesOf(logsByDay: DayLogs, date: string): Hex[] {
  return (logsByDay.get(date) ?? []).map((log) => log.transactionHash);
}

type DayLogs = ReadonlyMap<string, readonly { blockNumber: number; transactionHash: Hex }[]>;

/**
 * The last block the holder replay has incorporated as of the end of each date. A day with no
 * activity carries the previous day's block forward; before any activity it is `fromBlock`, which
 * the walk covered and found no transfers in.
 */
function holdersAsOfBlocks(dates: readonly string[], logsByDay: DayLogs, fromBlock: number): Map<string, number> {
  const result = new Map<string, number>();
  let lastKnownBlock = fromBlock;
  for (const date of dates) {
    for (const log of logsByDay.get(date) ?? []) {
      if (log.blockNumber > lastKnownBlock) lastKnownBlock = log.blockNumber;
    }
    result.set(date, lastKnownBlock);
  }
  return result;
}

interface BuildDaysInput {
  dates: readonly string[];
  logsByDay: DayLogs;
  txSummaries: ReadonlyMap<Hex, TxSummary>;
  holdersByDay: ReadonlyMap<string, number | null>;
  holdersAsOfByDay: ReadonlyMap<string, number>;
  walletsByDay: readonly DayWallets[];
  return7d: readonly (number | null)[];
  return30d: readonly (number | null)[];
  todayUtc: string;
  sourceLabel: string;
}

/** One `DayRecord` per date in `dates`, in order. */
function buildDayRecords(input: BuildDaysInput): DayRecord[] {
  const days: DayRecord[] = [];
  for (const [index, date] of input.dates.entries()) {
    const dayLogs = input.logsByDay.get(date) ?? [];
    const hashes = hashesOf(input.logsByDay, date);
    let blockRange: DayRecord["blockRange"] = null;
    if (dayLogs.length > 0) {
      let lowest = dayLogs[0]!.blockNumber;
      let highest = lowest;
      for (const log of dayLogs) {
        if (log.blockNumber < lowest) lowest = log.blockNumber;
        if (log.blockNumber > highest) highest = log.blockNumber;
      }
      blockRange = { fromBlock: lowest, toBlock: highest };
    }
    const holders = input.holdersByDay.get(date) ?? null;
    days.push({
      date,
      stage: date === input.todayUtc ? "provisional" : "final",
      blockRange,
      source: { rpc: input.sourceLabel, methods: ["eth_getLogs", "eth_getTransactionReceipt", "eth_getBlockByNumber"] },
      transactions: countTransactions(hashes),
      activeWallets: input.walletsByDay[index]!.wallets.size,
      holders,
      holdersAsOfBlock: holders === null ? null : (input.holdersAsOfByDay.get(date) ?? null),
      return7d: input.return7d[index] ?? null,
      return30d: input.return30d[index] ?? null,
      gas: splitGas(hashes, input.txSummaries),
    });
  }
  return days;
}
