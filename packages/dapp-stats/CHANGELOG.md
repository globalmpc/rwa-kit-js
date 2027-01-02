# Changelog

All notable changes to `@globalmpc/dapp-stats` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.1] - 2027-01-02

### Fixed

- Count each address once across lowercase and mixed-case RPC responses. Different spellings
  of one address could inflate active wallets and holders, understate wallet return, or make
  the balance replay incorrectly report missing history.

- A walk starting partway through a UTC day could understate the first 7-day or 30-day wallet
  return rate. Reports now show `null` for a rate that needs the missing part of that day.
- `computeHolderCounts` no longer counts zero-value transfers as creating a holder. A zero
  transfer, zero mint or zero self-transfer to an address with no balance used to leave a
  zero-balance entry in the replay, inflating the published holder count. This mirrors the
  `transfer.value > 0n` guard `holder-snapshot` already applies.

### Changed

- `@globalmpc/evm-log-walker` is now 0.1.4. An endpoint that answers with neither a result nor an
  error is retried and then replaced by the next one, and logs that do not match the request are
  refused instead of counted.

## [0.2.0] - 2026-12-15

### Changed

- **Breaking:** `computeReport` refuses a client with more than one endpoint unless it was built by
  `connectSameChain`, which checks that every endpoint serves the same chain.
- Reports name endpoints by position (`endpoint-1`) instead of by origin, because a provider key can
  sit anywhere in an address. In `sourceLabel`, one of the client's endpoint addresses is replaced
  with its position name and any other URL with `<url>`. `sourceLabel` is now optional. The command
  line still names the built-in public endpoints by host.
- The command line asks every endpoint for its chain id before reading; reachable endpoints must
  agree, while unreachable ones are checked when first used (failing if none answer).
- README: the install line includes `@globalmpc/evm-log-walker`, and the Node.js requirement and
  `computeReport` options are documented.

### Added

- `connectSameChain`: builds a client whose endpoints are checked to serve one chain, are asked
  again whenever the client fails over to one, and are named by position, with keys masked in
  errors.
- `--source-label` on the command line.
- `examples/offline.mjs`, shipped with the package, and a `coverage` script.

### Fixed

- With fallback endpoints, one on another chain could be read into a report labelled with the
  first one's chain id.
- A provider key could reach stderr or the published report: repeated in a provider's error, in an
  endpoint's subdomain, or in a `sourceLabel` URL containing a comma or an apostrophe. Keys are now
  masked in every error `computeReport` throws.
- `days` of 0, a negative number or a fraction is refused as `E_INVALID_ARGUMENT`, and `--days`
  beyond the safe integer range is a usage error before any endpoint is asked.
- A contract with four-topic `Transfer` events (ERC-721) fails at the first such batch with
  `E_UNSUPPORTED_CONTRACT`, instead of `E_MALFORMED_TRANSFER` after the whole walk.

## [0.1.1] - 2026-10-31

### Changed

- README: an animated walkthrough of how the package works, above the install line.

## [0.1.0] - 2026-10-06

### Added

- `computeReport`: reads a token's `Transfer` logs and transactions over a block range and produces
  daily transaction counts, unique active wallets, holder counts, 7-day and 30-day wallet return
  rate, and the sponsored-vs-user-paid gas split. Every day carries the RPC source and block range
  it was computed from, and a `stage` of `"final"` or `"provisional"`.
- `fromBlockIsCreation` / `--from-is-creation`: holders are only computed when the walk is known to
  start at the creation block (`fromBlock` omitted, or this flag set); any other explicit
  `fromBlock` publishes `holders: null`, since a late start can undercount without ever showing a
  negative balance.
- Report days run to the UTC day of `toBlock`, so quiet recent days are published as empty days.
- `sourceLabel` is cut to its origin inside `computeReport` whenever it parses as a URL, so a keyed
  endpoint never reaches the published files.
- `renderPage`: turns a `Report` into a single self-contained static HTML file — no external
  requests, no runtime dependencies, works opened directly from disk or hosted anywhere.
- `dapp-stats` command-line tool: runs a report against a contract address and writes a dated JSON
  file plus a regenerated `index.html` into an output directory. `--rpc`/`DAPP_STATS_RPC` are
  optional: without them it falls back to `--network`'s public endpoints (rate-limited, no archive
  history) and prints a note saying so, so a first run needs no signup, and a real run just needs
  `--rpc` pointed at your own endpoint.
- `--network`/`--testnet`: a closed, typed set (`NetworkName`) of public endpoints for six EVM
  chains (`bsc`, `polygon`, `ethereum`, `base`, `arbitrum`, `optimism`), mainnet and testnet each,
  every URL verified live before being added. `NETWORKS` is exported for programmatic reuse (a
  network picker, for example).
- `--open`: launches the written `index.html` in the default browser via the OS's own opener, no
  new dependency; a failure (headless host) is reported on stderr without failing the command.
- A "Print / save as PDF" button on the page, using the browser's own print/PDF export rather than
  a `.docx`-generation dependency; printing renders on a white background with near-black text,
  regardless of the on-screen theme.
- `renderPage`'s second argument, `{ theme }`: full per-field color override (`PageTheme`). Defaults
  to `DOCUMENT_THEME`, a formal deep-copper-header, white-background document layout matching a
  due-diligence/KYB questionnaire's look — table-only, no charts — the point is a document a
  reviewer prints and files, not a dashboard: near-black text and light-grey borders, with a deep
  copper (`#B56A35`) header bar and accent carrying white text. `DARK_THEME` (a dark palette)
  and `LIGHT_THEME` (a light palette) are selectable via `--theme dark` / `--theme light`.
  Colors are inlined as CSS custom properties, so a custom theme costs nothing at read time.
- Two "Item / Answer" breakdown sections, styled like the document theme's due-diligence-questionnaire
  reference: "Report information" (contract, chain, label, package version, generated-at) and
  "Methodology" (in-document, plain-language definitions of every metric — transactions, active
  wallets, holders, return rate, gas split, source & block range) — so a reviewer doesn't need the
  README open alongside the printed report to understand what a number means.

[Unreleased]: https://github.com/globalmpc/rwa-kit-js/commits/main
[0.2.0]: https://www.npmjs.com/package/@globalmpc/dapp-stats/v/0.2.0
[0.1.1]: https://www.npmjs.com/package/@globalmpc/dapp-stats/v/0.1.1
[0.1.0]: https://www.npmjs.com/package/@globalmpc/dapp-stats/v/0.1.0
