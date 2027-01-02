# Changelog

All notable changes to `@globalmpc/transfer-ledger` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.1] - 2027-01-02

### Fixed

- A shared multisend contract's payouts now count only in a transaction where the payout
  wallet funded that contract with a positive transfer of the same token. Before, any move by
  the wallet in the transaction attributed the contract's payouts to the wallet's round, so a
  zero-value `Transfer(wallet -> contract, 0)` — which anyone can create, as a zero
  `transferFrom` needs no allowance on a standard ERC-20 — placed in a transaction where the
  contract paid a round matching the intent list reported the round clean with the wallet
  having paid nothing. Each listed contract is now attributed by its own funding leg, on every
  path: transaction, block range, saved file and the offline library workflow. A saved
  transfers file now also refuses a transfer of another token (`E_INVALID_ARGUMENT`) instead
  of writing it under the file's token, which would have relabeled a funding leg in another
  token and attributed the contract's payouts on the offline re-check.
- A receipt is now validated before its logs count as payouts. The receipt must belong to the
  requested transaction, carry a `status` of `0x0` or `0x1`, and every log must match the
  receipt's transaction hash, block number, block hash and transaction index, with 32-byte
  topics and a unique log index. A reverted transaction contributes no transfers even when the
  receipt still carries logs. Before, a receipt for another transaction, a garbage status or a
  reverted receipt with logs could be counted as paid and the round reported clean. A receipt
  without a `status` is now `E_MALFORMED_TX`, as is any other malformed receipt field, so a
  caller can switch endpoints on it.
- Two copies of one transfer that disagree are now refused with `E_MALFORMED_TRANSFER`, naming
  the fields they differ on. Copies are identified by transaction hash plus log index, and
  before, the first copy was kept and the rest silently dropped: the same log read as paying the
  intended recipient and as paying a stranger reported the round clean or not depending only on
  which copy came first. `selectPayouts` runs the check before the payer rule, so a disagreeing
  copy cannot be filtered out of sight on any path — block range, saved file, or the offline
  library workflow in `examples/check.mjs`.
  Exact copies, letter case aside, still collapse and count as repeated inputs.

### Changed

- `@globalmpc/evm-log-walker` is now 0.1.4. An endpoint that answers with neither a result nor an
  error is retried and then replaced by the next one, and logs that do not match the request are
  refused instead of counted.

## [0.2.0] - 2026-12-15

### Fixed

- Endpoints on different chains are refused. The client fails over between endpoints call by call,
  so when the first endpoint failed, a fallback on another chain could serve that chain's transfers
  and the round could be reported clean under the first one's chain id. The command line now asks
  every endpoint its chain before reading, and stops with an error and no report unless all of them
  answer with the same chain.
- An API key is no longer printed. A key a provider repeated in an error message reached stderr;
  every error message now names endpoints by position (`endpoint-1`) and masks every other part of
  a supplied URL, whatever its letter case.
- A keyed URL misplaced in any `--option=value` argument, not only `--rpc=`, is masked in a usage
  error.
- `connectSameChain` builds the client from the endpoints it checked: it copies the options before
  the first request, so changing them while a check is pending no longer changes the client.
- A key that the walker's 200-character cut of a provider's text left half-printed is masked:
  before every `[truncated]` marker, including one quoted inside a longer error such as
  `E_LOGS_UNAVAILABLE`, the longest prefix of a supplied secret that ends there is replaced. All
  matches are found in the original text and masked together, so a whole key that ends at the cut
  is never split into a masked and an unmasked part. Overlapping occurrences of a key with a
  repeated pattern are masked whole, and a message with very many markers no longer makes
  redaction fail.
- URL-like text that `new URL` rejects (a bad port, say) is masked whole, and by its pieces, instead
  of being left in a usage error.
- A saved transfers file from an older version, whose source named an origin, is shown and written
  again as `a saved transfers file`, so a keyed host name in it is no longer reproduced.
  `parseSavedTransfers` does this, so library callers get the same label as the CLI.
- A failed chain check names the endpoint by its position even when endpoints share an origin,
  when the endpoint is malformed (no longer the one-endpoint client's `endpoint 1 of 1`), and when
  the error names no endpoint at all, such as an unreadable chain id.

### Changed

- **Breaking:** `fetchTransfersByTransaction` and `fetchTransfersByRange` refuse an `Rpc` with more
  than one endpoint unless it was built by `connectSameChain`. A single-endpoint `createRpc` client
  works as before.
- Reports and saved transfers files name endpoints by position (`endpoint-1, endpoint-2`), not by
  origin, because some providers put the key in the host name.
- README: the install line adds `@globalmpc/evm-log-walker`, which the code example imports; under
  pnpm the example failed without it.

### Added

- `connectSameChain`: builds a client after checking that every endpoint serves the same chain.
  When an endpoint fails, it throws a fresh error with the masked message and no cause, so the
  stack and cause of the provider's error never carry an echoed key. Keys sent in request headers,
  shared or per endpoint, are masked as well as those in URLs. The fresh error keeps its class: an
  `RpcError` stays one, with `method`, `rpcCode`, `httpStatus` and `refused`, and its `url` is the
  position label (`endpoint-2`).
- `redactEndpoints`, `redactSecrets`, `secretsFromEndpoints` and `secretsFromHeaders`, for masking
  endpoint URLs and request-header credentials in text.
  `redactSecrets` ignores an empty or shorter-than-four-character secret. When endpoints share an
  origin, `redactEndpoints` names the failing one by the position the walker reports.
- `examples/`: a payout list, a saved round and a script that re-checks it offline.
- A `coverage` script.

## [0.1.2] - 2026-12-07

### Fixed

- Reading a payout round no longer fails when an endpoint returns a very large batch of logs:
  `@globalmpc/evm-log-walker` is now 0.1.3, which carries that fix.

### Changed

- README: maintainer line. `author` and `homepage` point to globalmpc.tech.

## [0.1.1] - 2026-10-31

### Changed

- README: an animated walkthrough of how the package works, above the install line.

## [0.1.0] - 2026-10-28

### Added

- `reconcile`: compares a payout list with the transfers the chain shows, one recipient at a time,
  and reports `missing`, `duplicate`, `overpaid`, `underpaid`, `extra` and `unexpected` payments.
  Transfers are identified by transaction hash plus log index, so one multisend counts as many
  payments and the same transaction read twice is never a duplicate. Pure and offline.
- `parseIntentCsv` and `parseIntentJson`: the payout list, with amounts in token units converted
  exactly; every problem names its line, and a file with several rounds needs one chosen.
- `fetchTransfersByTransaction` (through receipts, reporting reverted transactions) and
  `fetchTransfersByRange` (through `evm-log-walker`'s adaptive `eth_getLogs` walk, filtered on the
  payers). `selectPayouts`: the payout wallet first, then any contract paying on its behalf, such
  as a multisend that pulls the total in first; a contract's transfers count only in transactions
  where the wallet moved the token too, so a shared contract never brings in other senders'
  payouts, and transfers between payers are left out.
- `buildReport`, `serializeTransfers` and `parseSavedTransfers`: a JSON-safe report with exact
  base-unit amounts, and a saved-transfers file for re-checking a round offline.
- `transfer-ledger` command-line tool with text and JSON output and exit codes 0 clean, 1 usage
  error, 2 the round could not be read, 3 the round is not clean. Endpoints come from `--rpc` or,
  for a keyed URL, from `TRANSFER_LEDGER_RPC`, and are reported by origin only.

[Unreleased]: https://github.com/globalmpc/rwa-kit-js/commits/main
[0.2.0]: https://www.npmjs.com/package/@globalmpc/transfer-ledger/v/0.2.0
[0.1.2]: https://www.npmjs.com/package/@globalmpc/transfer-ledger/v/0.1.2
[0.1.1]: https://www.npmjs.com/package/@globalmpc/transfer-ledger/v/0.1.1
[0.1.0]: https://www.npmjs.com/package/@globalmpc/transfer-ledger/v/0.1.0
