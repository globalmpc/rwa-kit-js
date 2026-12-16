/**
 * Reading many balances in one `eth_call`, through Multicall3: a stateless contract deployed at
 * the same address on most EVM chains, BNB Smart Chain and opBNB included.
 */
import { RpcError, type Rpc } from "@globalmpc/evm-log-walker";
import { SnapshotError } from "./errors.js";
import { addressWord, blockQuantity, type Address, type Hex } from "./hex.js";
import { MULTICALL3_RUNTIME } from "./multicall3-runtime.js";

export const MULTICALL3: Address = "0xca11bde05977b3631167028862be2a173976ca11";

/** `aggregate3((address,bool,bytes)[])` */
const AGGREGATE3 = "82ad56cb";
const BALANCE_OF = "70a08231";

const RATE_LIMIT = /rate.?limit|request rate|rate exceeded|too many requests|request count|requests per|quota/i;

const word = (value: number): string => value.toString(16).padStart(64, "0");

/** Calldata asking `token` for `balanceOf` of each holder. A failing read fails the whole call. */
export function encodeBalanceBatch(token: Address, holders: readonly Address[]): Hex {
  // Each call is six words: target, allowFailure, offset of the bytes, their length, and the
  // 36 bytes of `balanceOf(holder)` padded to two words.
  const size = 6 * 32;
  const offsets = holders.map((_, index) => word(holders.length * 32 + index * size));
  const calls = holders.map(
    (holder) => addressWord(token) + word(0) + word(96) + word(36) + `${BALANCE_OF}${addressWord(holder)}`.padEnd(128, "0"),
  );
  return `0x${AGGREGATE3}${word(32)}${word(holders.length)}${offsets.join("")}${calls.join("")}`;
}

/** The balances in an `aggregate3` answer, or throws `E_MALFORMED_RESPONSE` unless there are `count`. */
export function decodeBalanceBatch(result: unknown, count: number): bigint[] {
  const malformed = () => new SnapshotError("E_MALFORMED_RESPONSE", `Multicall3 did not return ${count} balance(s)`);
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]*$/.test(result)) throw malformed();
  const data = result.slice(2);
  const read = (byte: number): bigint => {
    const hex = data.slice(byte * 2, byte * 2 + 64);
    if (hex.length !== 64) throw malformed();
    return BigInt(`0x${hex}`);
  };
  const position = (byte: number): number => {
    const value = read(byte);
    if (value > BigInt(data.length)) throw malformed();
    return Number(value);
  };
  const array = position(0);
  if (read(array) !== BigInt(count)) throw malformed();
  const first = array + 32;
  return Array.from({ length: count }, (_, index) => {
    const entry = first + position(first + index * 32);
    const bytes = entry + position(entry + 32);
    if (read(entry) !== 1n || read(bytes) < 32n) throw malformed();
    return read(bytes + 32);
  });
}

/**
 * Whether the canonical Multicall3 was deployed at `block`. Any code at the address is not enough:
 * on a chain where something else sits there, it could return made-up balances that agree with a
 * forged snapshot. Only the exact canonical runtime bytecode is trusted; anything else means
 * balances are read from the token directly.
 */
export async function hasMulticall(rpc: Rpc, block: number): Promise<boolean> {
  const code = await rpc.call<unknown>("eth_getCode", [MULTICALL3, blockQuantity(block)]);
  return typeof code === "string" && code.toLowerCase() === MULTICALL3_RUNTIME;
}

/**
 * The balances of `holders` at `block`, in order. A batch the endpoint refuses (too much gas, too
 * large an answer) or answers unreadably is split in half, down to `readOne` for a single holder,
 * so no holder is ever skipped. Rate limits and transport failures are thrown.
 */
export async function readBalanceBatch(
  rpc: Rpc,
  token: Address,
  holders: readonly Address[],
  block: number,
  readOne: (holder: Address) => Promise<bigint>,
): Promise<bigint[]> {
  if (holders.length === 1) return [await readOne(holders[0] as Address)];
  try {
    const result = await rpc.call<unknown>("eth_call", [
      { to: MULTICALL3, data: encodeBalanceBatch(token, holders) },
      blockQuantity(block),
    ]);
    return decodeBalanceBatch(result, holders.length);
  } catch (error) {
    const splittable =
      (error instanceof RpcError && error.refused && !RATE_LIMIT.test(error.detail)) ||
      (error instanceof SnapshotError && error.code === "E_MALFORMED_RESPONSE");
    if (!splittable) throw error;
    const middle = Math.ceil(holders.length / 2);
    const head = await readBalanceBatch(rpc, token, holders.slice(0, middle), block, readOne);
    return [...head, ...(await readBalanceBatch(rpc, token, holders.slice(middle), block, readOne))];
  }
}
