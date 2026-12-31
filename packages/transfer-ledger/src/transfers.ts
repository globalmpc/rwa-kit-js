import type { Log } from "@globalmpc/evm-log-walker";
import { LedgerError } from "./errors.js";
import { hexToBigInt, isAddress, normalizeAddress, topicToAddress, type Hex } from "./hex.js";

/** `keccak256("Transfer(address,address,uint256)")`. */
export const TRANSFER_TOPIC: Hex = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * One token transfer. Its identity is `transactionHash` plus `logIndex`: one multisend
 * transaction carries many transfers, so the hash alone cannot tell them apart.
 */
export interface Transfer {
  token: Hex;
  from: Hex;
  to: Hex;
  amount: bigint;
  blockNumber: number;
  transactionHash: Hex;
  /** Position of the transaction in its block, for chain order. */
  transactionIndex: number;
  logIndex: number;
}

/** The only identity a transfer has: `<transactionHash>:<logIndex>`. */
export function transferKey(transfer: Pick<Transfer, "transactionHash" | "logIndex">): string {
  return `${transfer.transactionHash.toLowerCase()}:${transfer.logIndex}`;
}

/**
 * Decodes a `Transfer(address indexed from, address indexed to, uint256 value)` log. Throws
 * `E_MALFORMED_TRANSFER` for anything else, including an ERC-721 `Transfer`, which has the same
 * signature but four topics.
 */
export function decodeTransfer(
  log: Pick<Log, "address" | "topics" | "data" | "blockNumber" | "transactionHash" | "transactionIndex" | "logIndex">,
): Transfer {
  const where = `log ${log.transactionHash}#${log.logIndex}`;
  if (log.topics.length !== 3 || log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) {
    throw new LedgerError("E_MALFORMED_TRANSFER", `${where} is not an ERC-20 Transfer(address,address,uint256) event`);
  }
  if (!isAddress(log.address)) {
    throw new LedgerError("E_MALFORMED_TRANSFER", `${where} has a malformed contract address`);
  }
  return {
    token: normalizeAddress(log.address),
    from: topicToAddress(log.topics[1] as Hex),
    to: topicToAddress(log.topics[2] as Hex),
    amount: hexToBigInt(log.data, `${where} value`),
    blockNumber: log.blockNumber,
    transactionHash: log.transactionHash.toLowerCase() as Hex,
    transactionIndex: log.transactionIndex,
    logIndex: log.logIndex,
  };
}

/** True for a log that is an ERC-20 `Transfer` (three topics, the Transfer signature). */
export function isErc20Transfer(log: Pick<Log, "topics">): boolean {
  return log.topics.length === 3 && log.topics[0]?.toLowerCase() === TRANSFER_TOPIC;
}

/**
 * Removes repeated copies of the same transfer (same transaction hash and log index), which
 * appear when the same transaction is fetched twice or two inputs overlap. Two different log
 * indexes are two payments, even with the same amount in the same transaction; only the same log
 * read twice is collapsed. Returns the unique transfers in chain order and how many copies were
 * dropped.
 *
 * Copies of one log must agree on every other field (addresses compared without regard to letter
 * case). Two records with the same identity but a different token, sender, recipient, amount or
 * position cannot both be that log: one read is wrong, and keeping whichever came first would
 * make the verdict depend on input order — clean one way round, missing and unexpected the
 * other. That throws `E_MALFORMED_TRANSFER` instead, so no round is judged on a read that
 * contradicts itself.
 */
export function uniqueTransfers(transfers: readonly Transfer[]): { transfers: Transfer[]; dropped: number } {
  const unique = [...copiesByKey(transfers).values()].sort(
    (a, b) => a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex || a.logIndex - b.logIndex,
  );
  return { transfers: unique, dropped: transfers.length - unique.length };
}

/**
 * The first copy of each transfer by identity, refusing copies that disagree (see
 * `uniqueTransfers`). No sorting: callers that only need the agreement check, such as
 * `selectPayouts`, do not pay for chain order they would throw away.
 */
function copiesByKey(transfers: readonly Transfer[]): Map<string, Transfer> {
  const byKey = new Map<string, Transfer>();
  for (const transfer of transfers) {
    const key = transferKey(transfer);
    const kept = byKey.get(key);
    if (kept === undefined) {
      byKey.set(key, transfer);
      continue;
    }
    const differing = differingFields(kept, transfer);
    if (differing.length > 0) {
      throw new LedgerError(
        "E_MALFORMED_TRANSFER",
        `transfer ${kept.transactionHash.toLowerCase()}#${kept.logIndex} was read twice with a different ${differing.join(", ")}; ` +
          "the copies disagree, so neither can be counted",
      );
    }
  }
  return byKey;
}

/** The fields on which two copies of one transfer disagree, in the order `Transfer` declares them. */
function differingFields(kept: Transfer, copy: Transfer): string[] {
  const differing: string[] = [];
  if (normalizeAddress(kept.token) !== normalizeAddress(copy.token)) differing.push("token");
  if (normalizeAddress(kept.from) !== normalizeAddress(copy.from)) differing.push("from");
  if (normalizeAddress(kept.to) !== normalizeAddress(copy.to)) differing.push("to");
  if (kept.amount !== copy.amount) differing.push("amount");
  if (kept.blockNumber !== copy.blockNumber) differing.push("blockNumber");
  if (kept.transactionIndex !== copy.transactionIndex) differing.push("transactionIndex");
  return differing;
}

/**
 * Keeps the transfers that are payouts of one payer's round. `payers[0]` is the payout wallet;
 * further payers are contracts that pay on its behalf, such as a multisend that pulls the total in
 * first and pays recipients from itself. Such a contract is often shared by many senders, so a
 * transfer from it counts only inside a transaction in which the payout wallet funded that
 * contract: a positive transfer from the wallet to that contract, in the same token. The wallet
 * merely moving the token somewhere in the transaction is not enough — a zero-value
 * `transferFrom` needs no allowance on a standard ERC-20, so anyone could put
 * `Transfer(wallet -> contract, 0)` into a transaction where the shared contract pays a round
 * matching the intent list, and the round would report clean with the wallet having paid
 * nothing. Each listed contract is attributed by its own funding leg, so funding one contract
 * does not bring in another's payouts. Attribution is per transaction: if two wallets fund
 * the same contract in one transaction, every transfer out of it counts for either wallet, so
 * a round that relies on the verdict belongs in transactions dedicated to a single sender.
 * Transfers between payers are steps of the payout, not payments, and are left out.
 *
 * Copies of one log are checked for agreement first, before any filtering:
 * a disagreeing copy the payer rule would have dropped — say, the same log read once from the
 * payout wallet and once from a stranger — must fail the read, not vanish and leave a clean round
 * behind. The check's result is thrown away and the original transfers are filtered, so exact
 * copies stay in the result and still count as repeated inputs downstream.
 */
export function selectPayouts(transfers: readonly Transfer[], payers: readonly Hex[]): Transfer[] {
  copiesByKey(transfers);
  const listed = new Set(payers.map(normalizeAddress));
  const wallet = normalizeAddress(payers[0] as Hex);
  // One entry per (transaction, token, contract) the wallet funded positively. Addresses and
  // hashes are compared without regard to letter case, as everywhere else in this package.
  const funded = new Set<string>();
  for (const transfer of transfers) {
    const to = normalizeAddress(transfer.to);
    if (normalizeAddress(transfer.from) === wallet && transfer.amount > 0n && to !== wallet && listed.has(to)) {
      funded.add(`${transfer.transactionHash.toLowerCase()}:${normalizeAddress(transfer.token)}:${to}`);
    }
  }
  return transfers.filter((transfer) => {
    const from = normalizeAddress(transfer.from);
    return (
      listed.has(from) &&
      !listed.has(normalizeAddress(transfer.to)) &&
      (from === wallet || funded.has(`${transfer.transactionHash.toLowerCase()}:${normalizeAddress(transfer.token)}:${from}`))
    );
  });
}
