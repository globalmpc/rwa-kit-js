/**
 * Every failure this package raises carries a stable code, so callers can branch on it without
 * parsing messages. RPC failures from `@globalmpc/evm-log-walker` (its own `WalkerError` /
 * `RpcError`) pass through unchanged, except from `connectSameChain`, which rethrows them fresh, of
 * the same class and code, with a masked message and no cause (an `RpcError`'s `url` is then the
 * endpoint's position label, such as `endpoint-2`); these codes cover what this package adds on top.
 */
export type LedgerErrorCode =
  /** A caller-supplied argument is not usable. */
  | "E_INVALID_ARGUMENT"
  /** The intent file (or a saved transfers file) does not follow the documented format. */
  | "E_INTENT_FORMAT"
  /**
   * A log shaped like a `Transfer` event did not decode (wrong topic count or a malformed
   * field), or two copies of one transfer — same transaction hash and log index — disagree on
   * what it paid.
   */
  | "E_MALFORMED_TRANSFER"
  /** A receipt the endpoint returned is missing, or is missing a field this package needs. */
  | "E_MALFORMED_TX";

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LedgerError";
    this.code = code;
  }
}
