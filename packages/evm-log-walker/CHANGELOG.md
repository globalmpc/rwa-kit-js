# Changelog

All notable changes to `@globalmpc/evm-log-walker` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.4] - 2027-01-02

### Fixed

- `createRpc` no longer treats a 200 body with neither a `result` nor an `error` (`{}`,
  an `id` alone, `[]`, `error: null` alone) as a successful answer worth `undefined`: it
  retries and fails over like any other malformed body, and does not stay on that endpoint.
  The same goes for a truthy `error` that is not an object (`true`, `[]`, a string, a
  number), with or without a `result` beside it, which used to surface as an unknown
  JSON-RPC error and stop the failover. A `result: null` still answers `null`, and a result
  beside a falsy `error` still answers the result. An HTTP 4xx carrying an `error` that is
  not an object is a refusal again rather than an empty success, and an `error.message`
  that is not a string reports an unknown JSON-RPC error instead of failing inside the
  client. Concurrent calls each keep the endpoint order they started with, so one call
  succeeding on a fallback cannot make another retry the endpoint it just failed on and
  skip that fallback. An accepted error object with no numeric `code` (`{}`, a
  non-string `message`) now reports `RpcError.refused` as true, so `probeRpc` records
  the capability as not served instead of surfacing a transport failure.
- `walkLogs` now checks every log an endpoint returns against the request: a log from an
  address outside the filter, outside the chunk's block range, off the topic filter
  (including a missing topic at a wildcard position), or repeating an earlier
  `(transactionHash, logIndex)` in the same batch fails with `E_RPC` instead of being
  handed to the caller as if it matched. Duplicate tracking is per batch, so streaming
  callers keep their memory bound, and the address/topic arrays are snapshotted at the
  start so later caller mutation cannot change the filter mid-walk.

## [0.1.3] - 2026-12-01

### Changed

- README: shorter maintainer line.

## [0.1.2] - 2026-11-30

### Fixed

- `collectLogs` no longer exceeds the JavaScript function argument limit when an endpoint
  returns a large accepted batch of logs.

## [0.1.1] - 2026-10-31

### Changed

- README: an animated walkthrough of how the package works, above the install line.

## [0.1.0] - 2026-09-25

First release.

### Added

- `createRpc`: a JSON-RPC client with endpoint failover, retries with backoff, `Retry-After`
  support, a default `user-agent`, shared headers, and per-endpoint headers so a credential reaches
  only the endpoint it belongs to. Redirects are not followed and not retried, so a credential in any header cannot be
  replayed to another origin, and an endpoint that is not an http(s) URL is reported by position,
  never echoed. JSON-RPC errors and HTTP 4xx refusals surface as `RpcError` with the endpoint's own
  wording; a malformed value from an endpoint surfaces as `E_RPC`.
- `redactEndpoint` and `sanitizeProviderText`: every error message and `RpcError.url` show an
  endpoint's origin only, never its path, query or userinfo, and text an endpoint sent is
  flattened and capped before it is embedded, so neither a credential nor a forged log line can
  reach a log through this package.
- `probeRpc`: measures what an endpoint answers before a walk starts, with the walk's own filter:
  chain id, head, `finalized` tag, largest served `eth_getLogs` span, and past-state support. Spans
  may be given in any order and the largest is tried first; spans wider than the chain are probed
  once, not once per span, and a malformed address or topic is rejected before any call rather
  than reported as an endpoint limit.
- `walkLogs` and `collectLogs`: read logs in chunks, halving the chunk when the endpoint refuses
  a span or a result count and growing it back after five accepted calls, with a checkpoint after
  every handled batch so a walk can resume without skipping logs. A refusal worded as a rate limit
  is never halved on, a key problem only when the wording names the span, and only the
  endpoint's own words are matched, never the endpoint's name.
- `createBlockTimestampCache`, `utcDay`, `groupByUtcDay`: bucket logs by UTC day with two
  timestamp fetches per batch in the common case, and several lookups at a time otherwise,
  stopping at the first failure.
- `findCreationBlock`: steps back from the head in doubling strides until code disappears, bisects
  that stride, and verifies the result against the deployment receipt, reporting `confirmed` or
  `unconfirmed`. Endpoints without past state produce `E_NO_ARCHIVE_STATE`.
- `creation-block` command-line tool with text and JSON output and exit codes 0, 1 and 2. Endpoints
  come from `--rpc` or, for a keyed URL that must stay out of shell history, from
  `CREATION_BLOCK_RPC` (space-separated).
- Errors carry stable codes: `E_RPC`, `E_LOGS_UNAVAILABLE`, `E_NO_ARCHIVE_STATE`, `E_NO_CODE`,
  `E_INVALID_ARGUMENT`.

[Unreleased]: https://github.com/globalmpc/rwa-kit-js/commits/main
[0.1.3]: https://www.npmjs.com/package/@globalmpc/evm-log-walker/v/0.1.3
[0.1.2]: https://www.npmjs.com/package/@globalmpc/evm-log-walker/v/0.1.2
[0.1.1]: https://www.npmjs.com/package/@globalmpc/evm-log-walker/v/0.1.1
[0.1.0]: https://www.npmjs.com/package/@globalmpc/evm-log-walker/v/0.1.0
