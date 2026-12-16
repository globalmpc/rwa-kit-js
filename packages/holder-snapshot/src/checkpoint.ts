/**
 * The state of an interrupted history replay, so it can continue where it stopped instead of from
 * the token's creation. It carries no authority: a resumed snapshot is checked against the token's
 * own `balanceOf` and `totalSupply` like any other, so an edited holder or balance cannot be paid
 * from.
 */
import type { Holder } from "./balances.js";
import { SnapshotError } from "./errors.js";
import { isAddress, normalizeAddress, type Address } from "./hex.js";

export const CHECKPOINT_FORMAT = 1;
const KIND = "@globalmpc/holder-snapshot checkpoint";

export interface SnapshotCheckpoint {
  kind: typeof KIND;
  format: typeof CHECKPOINT_FORMAT;
  chainId: number;
  token: Address;
  /** The snapshot block the replay is heading for. */
  block: number;
  fromBlock: number;
  fromBlockOrigin: "creation" | "creation-unconfirmed" | "given";
  /** First block not yet replayed. `block + 1` when the replay is complete. */
  nextBlock: number;
  /** Transfers applied so far. */
  transfers: number;
  /** Balances after every block before `nextBlock`. */
  holders: Holder[];
}

export function newCheckpoint(fields: Omit<SnapshotCheckpoint, "kind" | "format">): SnapshotCheckpoint {
  return { kind: KIND, format: CHECKPOINT_FORMAT, ...fields };
}

export function serializeCheckpoint(checkpoint: SnapshotCheckpoint): string {
  return `${JSON.stringify(checkpoint, (_key, value) => (typeof value === "bigint" ? value.toString() : value))}\n`;
}

/** Reads a file written by `serializeCheckpoint`. Throws `E_SNAPSHOT_FORMAT` on anything else. */
export function parseCheckpoint(text: string): SnapshotCheckpoint {
  const bad = (why: string, cause?: unknown) =>
    new SnapshotError("E_SNAPSHOT_FORMAT", `the checkpoint file ${why}`, cause === undefined ? undefined : { cause });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw bad("is not valid JSON", error);
  }
  const file = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (file["kind"] !== KIND || file["format"] !== CHECKPOINT_FORMAT) throw bad("was not written by this version of this package");
  const integer = (name: string): number => {
    const value = file[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw bad(`has no usable ${name}`);
    return value;
  };
  const token = file["token"];
  const origin = file["fromBlockOrigin"];
  const holders = file["holders"];
  if (!isAddress(token)) throw bad("has no usable token");
  if (origin !== "creation" && origin !== "creation-unconfirmed" && origin !== "given") throw bad("has no usable fromBlockOrigin");
  if (!Array.isArray(holders)) throw bad("has no usable holders");
  const checkpoint = newCheckpoint({
    chainId: integer("chainId"),
    token: normalizeAddress(token),
    block: integer("block"),
    fromBlock: integer("fromBlock"),
    fromBlockOrigin: origin,
    nextBlock: integer("nextBlock"),
    transfers: integer("transfers"),
    holders: holders.map((entry: unknown, index) => {
      const holder = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
      const { address, balance } = holder;
      if (!isAddress(address) || typeof balance !== "string" || !/^[1-9]\d*$/.test(balance)) throw bad(`has no usable holders[${index}]`);
      return { address: normalizeAddress(address), balance: BigInt(balance) };
    }),
  });
  if (checkpoint.nextBlock < checkpoint.fromBlock || checkpoint.nextBlock > checkpoint.block + 1) {
    throw bad("names a next block outside its own range");
  }
  if (new Set(checkpoint.holders.map((holder) => holder.address)).size !== checkpoint.holders.length) {
    throw bad("lists a holder more than once");
  }
  return checkpoint;
}
