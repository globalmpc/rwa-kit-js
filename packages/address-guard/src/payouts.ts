import { GuardError } from "./errors.js";
import { isAddress, type Address } from "./hex.js";

/** One row of a payout file. `raw` keeps the recipient exactly as written, casing included. */
export interface PayoutRow {
  /** 1-based line number in the file, for a message that points at the problem. */
  line: number;
  /** The recipient as written, so a checksum complaint can quote it. */
  raw: string;
  /** Present only when `raw` is a well-formed address. */
  recipient?: Address;
  /**
   * The other values on the line: everything after the first comma, untouched, or the remaining
   * columns when the header puts the recipient elsewhere. Amounts are not parsed: this tool never
   * sends.
   */
  rest?: string;
}

// Anchored at both ends: a `\b` match would also accept a first row of "to review", dropping a
// malformed recipient as though it were a header and letting the file pass without it.
const HEADER = /^(recipient|address|to)$/i;

/**
 * Reads a payout file: one recipient per line, optionally followed by a comma and anything else.
 *
 * Blank lines and `#` comments are skipped, and a leading header row is dropped: one whose first
 * column names `recipient`, `address` or `to`, or one naming both `recipient` and `amount` in any
 * order, as `@globalmpc/transfer-ledger` accepts (`round,recipient,amount`). When a header is both,
 * the `recipient` column is the one checked, since the ledger pays it. Values may be wrapped
 * in double quotes. Amounts are deliberately not parsed — this tool decides where not to send,
 * never how much, so a malformed amount is not its business.
 *
 * A row whose recipient is not an address is kept with `recipient` unset rather than rejected, so
 * one bad line still gets reported as `invalid` alongside the rest instead of failing the file.
 * When the recipient is not the first column, a row with a different number of values than the
 * header is reported the same way: reading by position could otherwise pick the wrong value.
 */
export function parsePayoutCsv(text: string): PayoutRow[] {
  const rows: PayoutRow[] = [];
  const lines = text.split(/\r?\n/);
  let header: { column: number; width: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const cells = trimmed.split(",");
    if (header === undefined && rows.length === 0) {
      header = headerOf(cells.map(unquote));
      if (header !== undefined) continue;
    }
    const column = header?.column ?? 0;
    let raw: string;
    let rest: string | undefined;
    if (column === 0) {
      raw = unquote(cells[0] as string);
      rest = cells.length === 1 ? undefined : cells.slice(1).join(",").trim();
    } else if (cells.length === header?.width) {
      raw = unquote(cells[column] as string);
      rest = cells.filter((_, position) => position !== column).join(",").trim();
    } else {
      raw = trimmed;
    }
    rows.push({
      line: index + 1,
      raw,
      ...(isAddress(raw) ? { recipient: raw } : {}),
      ...(rest !== undefined && rest !== "" ? { rest } : {}),
    });
  }
  if (rows.length === 0) {
    throw new GuardError("E_PAYOUT_FORMAT", "the payout file holds no rows (blank lines and # comments are skipped)");
  }
  return rows;
}

/** Which column holds the recipient, if these cells are a header row; `undefined` if they are data. */
function headerOf(cells: readonly string[]): { column: number; width: number } | undefined {
  // The `recipient` column of a header that also names `amount` comes first, as in
  // `@globalmpc/transfer-ledger`: with `address,recipient,amount`, the ledger pays `recipient`, so
  // that is the column to check, not a first-column alias.
  const names = cells.map((cell) => cell.toLowerCase());
  const column = names.indexOf("recipient");
  if (column !== -1 && names.includes("amount")) return { column, width: cells.length };
  return HEADER.test(cells[0] as string) ? { column: 0, width: cells.length } : undefined;
}

function unquote(cell: string): string {
  const trimmed = cell.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1).trim() : trimmed;
}
