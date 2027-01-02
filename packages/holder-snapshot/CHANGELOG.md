# Changelog

All notable changes to `@globalmpc/holder-snapshot` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.1] - 2027-01-02

### Changed

- `@globalmpc/evm-log-walker` is now 0.1.4. An endpoint that answers with neither a result nor an
  error is retried and then replaced by the next one, and logs that do not match the request are
  refused instead of counted.

## [0.2.0] - 2026-12-15

### Breaking

- `recheckSnapshot`, and so `distribute`, now reads `decimals()`. For a token without a usable
  `decimals()`, state the value: `--snapshot-decimals` on the command line, `expected.decimals` in
  code.
- `distribute --offline --min-balance` needs `--snapshot-decimals`: with nothing read from the
  chain, only the file would otherwise say what the minimum means.

### Fixed

- `--out` and `--checkpoint` naming the same file are caught when a path reaches it through a
  symlink followed by `..` (`link/../c.json`). The paths were collapsed as text before any link was
  followed, so the check compared the wrong files, and the snapshot was written over the
  checkpoint and then deleted with it.
- A snapshot file whose `decimals` had been edited passed the recheck, so `--min-balance` was
  applied wrongly and holders who should have been excluded were paid.
- README: options, defaults and return values of `takeSnapshot`, `buildDistribution` and
  `recheckSnapshot`; the missing exports; the first line of the `distribute` sample; placeholders
  marked; use through `npx`; the Node.js requirement. The resume example removes its checkpoint
  once done, since a leftover one pins the snapshot block.

### Added

- Resume: `--checkpoint <file>`, and `onCheckpoint`, `resume`, `serializeCheckpoint` and
  `parseCheckpoint` in the library. `--checkpoint` and `--out` must name different files, also
  through a symlink or a hard link, since the checkpoint is removed once the snapshot is written.
  If the save on an interruption fails, the endpoint's error is still the one reported, and the
  last save that worked stands. A failed periodic save is reported once and the replay goes on; the state it
  missed is saved by the next save, the one on an interruption included. A resumed run's progress counts the transfers already applied,
  as the checkpoint does. `checkpoint()` throws once a later batch has been applied, so a kept
  closure cannot pair an old `nextBlock` with newer balances.
  A resumed run works out how its history start was established (`fromBlockOrigin`) again, as a
  fresh run does, so an edited checkpoint cannot lift the unconfirmed-creation guard.
- Balances are checked in batches through Multicall3 where it is deployed, still covering every
  holder: `--batch-size`, `batchSize`. Only the canonical Multicall3 runtime bytecode is trusted;
  any other code at its address means each balance is read from the token directly. A bad
  `batchSize` or `sample` is refused before the replay starts, not after it.
- Progress of a long run on stderr; `onCheckProgress` and `recheckSnapshot`'s `onProgress`.
- `examples/offline.mjs`, which writes a payout CSV without an endpoint.
- A `coverage` script, so CI measures it.

## [0.1.1] - 2026-10-31

### Changed

- README: an animated walkthrough of how the package works, above the install line.

## [0.1.0] - 2026-10-27

### Added

- `takeSnapshot`: every holder of an ERC-20 and its balance at a block, replayed from the token's
  `Transfer` events since its creation block, which is found automatically. History is replayed
  batch by batch as it is read, so memory grows with holders, not transfers. Carries the chain id,
  block timestamp, token decimals (0 to 36; a token answering more is refused), and a `source`
  naming the endpoints by position, the block range replayed and how its start was established.
- A creation block that `findCreationBlock` could not confirm by its deployment receipt — a
  factory deployment, or an endpoint whose pruned history made the search land late — leaves the
  snapshot unverified (`fromBlockOrigin: "creation-unconfirmed"`) until it is taken again with a
  `fromBlock` the caller vouches for.
- `verifyBalances`: checks a replay against the token itself at the snapshot block —
  `totalSupply()` must equal the replayed sum, and `balanceOf` must agree for every holder (the
  default) or, for a quicker look, a deterministic sample of the largest holders plus the middle of
  even intervals through the rest. A sampled check is never payable: `buildDistribution` refuses a
  snapshot whose check did not cover every holder. A token whose balances do not follow from its events fails,
  and its snapshot cannot be paid from.
- `replayBalances` and `BalanceReplay`: pure replay of `Transfer` events into balances, in chain
  order, all at once or batch by batch, counting a log read twice once and treating addresses
  case-insensitively. A balance going negative throws `E_INCOMPLETE_HISTORY` rather than producing
  a list that is wrong for every holder after the gap.
- `applyRules`: eligibility by exclusion list, contract status and minimum balance, recording a
  reason for every holder left out.
- `allocate`: splits a pool pro-rata or equally in exact `bigint` base units. Addresses are compared
  case-insensitively, so one wallet can never take two shares. Shares are rounded down so the total
  never exceeds the pool, and the leftover is reported as `remainder`. A per-wallet cap is applied
  by repeated levelling, sharing a capped holder's excess among the others. The result does not
  depend on input order.
- `buildDistribution`: rules plus allocation from a snapshot; refuses an unverified one
  (`E_UNVERIFIED`).
- `toPayoutCsv`: the `recipient,amount` file that `address-guard payouts` and `transfer-ledger`
  read. An empty list is refused (`E_NOTHING_TO_PAY`) rather than written as a header-only file.
- `serializeSnapshot` / `parseSnapshot`: a snapshot file, so a payout can be rebuilt later. Parsing
  refuses a file whose parts contradict each other, such as holders that do not add up to the
  supply it recorded. `recheckSnapshot` takes the token from the caller, not the file, and reads
  every holder's balance, contract flag and the supply back from the chain, which also catches a holder swapped for another address or a contract
  relabelled as a wallet.
- `connectSameChain`: builds a client after asking each endpoint its chain id, refusing endpoints on
  different chains, since the client fails over between them call by call. `takeSnapshot` and
  `recheckSnapshot` accept a client with more than one endpoint only from here. `takeSnapshot` also reads the
  chain id again at the end and refuses a change.
- `streamTransfers`, `replayFromChain`, `fetchTransfers`, `findContracts`, `readBalance`,
  `readTotalSupply`, `readDecimals`, `parseUnits`, `formatUnits` and `redactEndpoints`.
- `holder-snapshot` command-line tool with `snapshot` and `distribute`, text and JSON output, and
  exit codes 0 ok, 1 usage error or nothing to pay, 2 the chain or a file could not be read, 3 the
  snapshot does not match the token or its history start is unconfirmed. `distribute` requires
  `--token` and refuses a file of another token, then rechecks every balance in the snapshot file
  against the chain before paying from it, unless `--offline` is given. Endpoints come from `--rpc` or, for a keyed URL, from `HOLDER_SNAPSHOT_RPC`; they are
  named by position in every output and error message, never by URL or host, and any credential a
  provider echoes back is masked.

[Unreleased]: https://github.com/globalmpc/rwa-kit-js/commits/main
[0.2.0]: https://www.npmjs.com/package/@globalmpc/holder-snapshot/v/0.2.0
[0.1.1]: https://www.npmjs.com/package/@globalmpc/holder-snapshot/v/0.1.1
[0.1.0]: https://www.npmjs.com/package/@globalmpc/holder-snapshot/v/0.1.0
