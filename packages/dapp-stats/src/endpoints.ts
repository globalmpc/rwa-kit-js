import { createRpc, fromQuantity, isRangeLimitError, RpcError, WalkerError, type Endpoint, type Rpc, type RpcOptions } from "@globalmpc/evm-log-walker";
import { StatsError } from "./errors.js";
import { createSecretMask, maskUrls, replaceUrls, type Mask } from "./redact.js";

/** `Rpc`s built by `connectSameChain`: the chain every endpoint was checked to serve, and their keys. */
const checked = new WeakMap<Rpc, { chainId: number; mask: Mask; urls: readonly string[] }>();

/**
 * Builds an `Rpc` like `createRpc`, with two differences.
 *
 * Every reachable endpoint is first asked, one at a time, which chain it serves; throws
 * `E_INVALID_ARGUMENT` if answering endpoints disagree on the chain, or the transport error if none
 * answers. Unreachable endpoints (timeouts, 429s, 5xx, network errors) are tolerated at connect
 * time so a healthy fallback can still serve the run; if an unreachable endpoint recovers mid-run,
 * `maskedFetch` probes its chain id before using it.
 *
 * Endpoints are named by position. The returned client's `urls`, and every error it raises, show
 * `https://endpoint-1.invalid` and so on in place of the real addresses, which may hold a key in
 * the path, query or subdomain; the same keys are masked in anything an endpoint answers with an
 * error. Returns the client and the shared chain id.
 */
export async function connectSameChain(options: RpcOptions): Promise<{ rpc: Rpc; chainId: number }> {
  createRpc(options); // validates every URL; its message names a bad one by position
  // Copied before the first await, headers included, so the endpoints that are checked, the keys that
  // are masked and the client that is returned are the same, whatever the caller changes meanwhile.
  const given = (Array.isArray(options.urls) ? options.urls : [options.urls]) as readonly (string | Endpoint)[];
  const real: readonly Endpoint[] = given.map((entry) =>
    typeof entry === "string" ? { url: entry } : { ...entry, ...(entry.headers === undefined ? {} : { headers: { ...entry.headers } }) },
  );
  const headers = options.headers === undefined ? undefined : { ...options.headers };
  const named: Endpoint[] = real.map((endpoint, index) => ({ ...endpoint, url: `https://endpoint-${index + 1}.invalid` }));
  const mask = createSecretMask(real, headers);
  // Filled in once every endpoint has answered the same chain; from then on a switch is checked.
  const expect: { chainId?: number } = {};
  const fetch = maskedFetch(
    options.fetch ?? globalThis.fetch,
    new Map(named.map((entry, index) => [entry.url, real[index]!.url])),
    mask,
    expect,
    options.timeoutMs,
  );
  const snapshot: RpcOptions = { ...options, urls: named, fetch, ...(headers === undefined ? {} : { headers }) };

  const answered: { index: number; id: number }[] = [];
  let lastError: unknown;
  for (const [index, endpoint] of named.entries()) {
    try {
      const id = await askChainId(createRpc({ ...snapshot, urls: [endpoint] }), `endpoint-${index + 1}`);
      answered.push({ index, id });
    } catch (error) {
      if (error instanceof RpcError && !error.refused) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  if (answered.length === 0) throw lastError;
  if (new Set(answered.map((entry) => entry.id)).size > 1) {
    throw new StatsError(
      "E_INVALID_ARGUMENT",
      `the endpoints are on different chains (${answered.map((entry) => `endpoint-${entry.index + 1}: ${entry.id}`).join(", ")}); ` +
        "every endpoint given for one report must serve the same chain",
    );
  }
  const sharedChainId = answered[0]!.id;
  const rpc = createRpc(snapshot);
  expect.chainId = sharedChainId;
  checked.set(rpc, { chainId: sharedChainId, mask, urls: real.map((endpoint) => endpoint.url) });
  return { rpc, chainId: sharedChainId };
}

/**
 * The chain id the endpoint answers, never quoting an answer that is not one: a successful answer is
 * passed through unmasked, and a misconfigured gateway can put a diagnostic that echoes the key where
 * the chain id belongs. For a client from `connectSameChain`, an answer other than the chain it was
 * checked to serve is refused.
 */
export async function readChainId(rpc: Rpc): Promise<number> {
  const id = await askChainId(rpc, rpc.urls.length > 1 ? "an endpoint" : "the endpoint");
  const expected = checked.get(rpc)?.chainId;
  if (expected !== undefined && id !== expected) {
    throw new StatsError("E_INVALID_ARGUMENT", `an endpoint now answers chain ${id}, but every endpoint was checked to serve chain ${expected}`);
  }
  return id;
}

async function askChainId(rpc: Rpc, who: string): Promise<number> {
  const answer = await rpc.call<unknown>("eth_chainId", []);
  try {
    return fromQuantity(answer);
  } catch {
    throw new StatsError("E_INVALID_ARGUMENT", `${who} answered eth_chainId with something that is not a chain id`);
  }
}

/**
 * A label safe to publish for a report read through `rpc`: each of the client's endpoint addresses in
 * it is replaced whole by its position name first, since the walker accepts an address with a space or
 * a quote in its path and a scan for URLs would stop there; any other URL becomes `<url>`, so the label
 * never claims a position name for an address the client does not use; and every key of the client's
 * endpoints left in the text is masked.
 */
export function publishableLabel(rpc: Rpc, label: string): string {
  const entry = checked.get(rpc);
  const urls = entry?.urls ?? rpc.urls;
  const mask = entry?.mask ?? createSecretMask(rpc.urls.map((url) => ({ url })));
  let out = label;
  const known = urls.map((url, index) => [url, `endpoint-${index + 1}`] as const).sort((a, b) => b[0].length - a[0].length);
  // Only where the address ends: one that continues (`https://rpc.example/v2/…` when the endpoint is
  // `https://rpc.example`) is a longer URL, left whole for the scan below. Also stop before a comma
  // that starts another URL or an already-replaced `endpoint-N` placeholder.
  const end = String.raw`(?=$|[\s"<>]|,\s*(?:[a-z][a-z0-9+.-]*:\/\/|endpoint-\d+(?=$|[\s"<>]|[,;:.)']))|[,;:.)']+(?:$|[\s"<>]))`;
  for (const [url, name] of known) out = out.replace(new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + end, "gi"), name);
  const nameUrl = (url: string) => (/^https:\/\/endpoint-\d+\.invalid\/?$/.test(url) ? /endpoint-\d+/.exec(url)![0] : "<url>");
  out = replaceCompleteUrls(out, nameUrl);
  out = replaceUrls(out, nameUrl);
  return mask(out);
}

function replaceCompleteUrls(text: string, replace: (url: string) => string): string {
  const parts = text.split(/(,\s*)(?=[a-z][a-z0-9+.-]*:\/\/|endpoint-\d+(?=$|[\s"<>]|[,;:.)']))/i);
  for (let index = 0; index < parts.length; index += 2) {
    const item = parts[index]!;
    if (isCompleteUrl(item)) parts[index] = replace(item);
  }
  return parts.join("");
}

function isCompleteUrl(value: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * An error from work done with a client from `connectSameChain`, with that client's keys masked and
 * no cause: the client masks what endpoints refuse with, but a successful answer is passed through
 * as sent, and the walker quotes a value it cannot read (a block number that is a diagnostic, say).
 * The class and code are kept, an `RpcError`'s `method`, `rpcCode` and `httpStatus` too. Any other
 * client's error is returned as it is.
 */
export function maskError(rpc: Rpc, error: unknown): unknown {
  const mask = checked.get(rpc)?.mask;
  if (mask === undefined) return error;
  const clean = (text: string) => maskUrls(mask(text));
  if (error instanceof RpcError) {
    const details: ConstructorParameters<typeof RpcError>[0] = { method: error.method, url: error.url, message: clean(error.detail) };
    if (error.rpcCode !== undefined) details.rpcCode = error.rpcCode;
    if (error.httpStatus !== undefined) details.httpStatus = error.httpStatus;
    return new RpcError(details);
  }
  const message = clean(error instanceof Error ? error.message : String(error));
  if (error instanceof WalkerError) return new WalkerError(error.code, message);
  if (error instanceof StatsError) return new StatsError(error.code, message);
  return Object.assign(new Error(message), error instanceof Error ? { name: error.name } : {});
}

/**
 * Throws `E_INVALID_ARGUMENT` for a client with fallback endpoints that `connectSameChain` did not
 * check. A single endpoint is one chain by construction.
 */
export function assertSingleChain(rpc: Rpc): void {
  if (rpc.urls.length > 1 && !checked.has(rpc)) {
    throw new StatsError(
      "E_INVALID_ARGUMENT",
      "an Rpc with fallback endpoints must be built with connectSameChain, which checks that every endpoint serves the same chain",
    );
  }
}

/**
 * Sends each request to the real address behind a positional name, and masks keys in failures before
 * the client reads them. Masking here, rather than in the finished error, matters because the client
 * cuts long provider text short, which could leave half a key that no longer matches.
 *
 * Once `expect` holds the checked chain, an endpoint is asked its chain id before the first request
 * sent to it, and again whenever a request goes to it after one went to another endpoint: the client
 * fails over call by call without saying so, and a fallback checked earlier could have moved to another
 * chain since. One on another chain is not used.
 *
 * Exported for tests only; the package index does not re-export it.
 */
export function maskedFetch(
  fetchImpl: typeof globalThis.fetch,
  addresses: ReadonlyMap<string, string>,
  mask: Mask,
  expect: { chainId?: number },
  probeTimeoutMs = 30_000,
): typeof globalThis.fetch {
  const fail = (error: unknown) => new Error(maskUrls(mask(describeFailure(error))));
  // Per-endpoint confirmed chain id and in-flight probes: the checks made while the client was
  // being built confirm nothing yet, so the first request after them probes once per endpoint.
  // A confirmation lasts only while the client keeps sending to that endpoint: a request to any
  // other one drops it, since the client can come back to it later without any failure seen here.
  const confirmed = new Map<string, number>();
  const probing = new Map<string, Promise<void>>();
  let last: string | undefined;
  const send = async (input: Parameters<typeof globalThis.fetch>[0], init: RequestInit | undefined): Promise<Response> => {
    try {
      return await fetchImpl(addresses.get(String(input)) ?? input, init);
    } catch (error) {
      // The original is not kept as a cause: it can name the real address.
      throw fail(error);
    }
  };
  const read = async (response: Response): Promise<string> => {
    try {
      return await response.text();
    } catch (error) {
      // A body that fails while it is read is a transport failure like any other, and its error can
      // name the real address too: masked the same way, and not kept as a cause.
      throw fail(error);
    }
  };
  const ensureConfirmed = async (name: string, input: Parameters<typeof globalThis.fetch>[0], init: RequestInit | undefined, expected: number) => {
    if (confirmed.get(name) === expected) return;
    let inFlight = probing.get(name);
    if (inFlight === undefined) {
      inFlight = (async () => {
        confirmed.delete(name);
        const probe = await send(input, {
          ...init,
          signal: AbortSignal.timeout(probeTimeoutMs),
          body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "eth_chainId", params: [] }),
        });
        const id = probe.ok ? chainIdOf(await read(probe)) : undefined;
        const label = /endpoint-\d+/.exec(name)?.[0] ?? "an endpoint";
        if (id !== expected) {
          throw new Error(id === undefined ? `${label} did not confirm its chain id` : `${label} now serves chain ${id}, not ${expected}`);
        }
        confirmed.set(name, expected);
      })().finally(() => {
        if (probing.get(name) === inFlight) probing.delete(name);
      });
      probing.set(name, inFlight);
    }
    await inFlight;
  };
  return async (input, init) => {
    const name = String(input);
    const expected = expect.chainId;
    if (expected !== undefined) {
      if (last !== undefined && last !== name) confirmed.delete(name);
      last = name;
      await ensureConfirmed(name, input, init, expected);
    }
    let response: Response;
    let text: string;
    try {
      response = await send(input, init);
      // Redirects pass through untouched: the client refuses them without reading them.
      if (response.status < 400 && !response.ok) {
        confirmed.delete(name);
        return response;
      }
      text = await read(response);
    } catch (error) {
      confirmed.delete(name);
      throw error;
    }
    // Every answer is parsed, once: searching the raw text for "error" would miss a name written with
    // an escape, and a log query's answer can run to megabytes.
    const object = jsonObjectOf(text);
    if (!isRefusalStatus(response.status) && !(response.ok && object !== undefined)) {
      confirmed.delete(name);
    }
    return new Response(maskAnswer(text, object, response.ok ? undefined : response.status, mask), {
      status: response.status,
      headers: response.headers,
    });
  };
}

function isRefusalStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** The answer as a JSON object, or `undefined` when it is not one. */
function jsonObjectOf(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function chainIdOf(text: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record["error"] !== undefined && record["error"] !== null) return undefined;
    return fromQuantity(record["result"]);
  } catch {
    return undefined;
  }
}

/**
 * An answer as the client should read it, with keys masked.
 *
 * - A successful answer without an error is returned as sent, so results are untouched.
 * - One with an error is rebuilt from the protocol's fields only (`jsonrpc`, `id`, and the error's
 *   `code`, `message` and `data`), whatever else the provider added: the client takes extra fields
 *   of the answer, such as a top-level `httpStatus`, as its own.
 * - A refused HTTP request with no error object is masked whole, since the client then quotes the
 *   entire body.
 */
function maskAnswer(text: string, object: Record<string, unknown> | undefined, httpStatus: number | undefined, mask: Mask): string {
  const error = object?.["error"];
  if (error === undefined || error === null) {
    if (httpStatus === undefined) return text;
    // The client reads this as `HTTP <status> <body>`; that is the text whose meaning must survive.
    const masked = object === undefined ? mask(text) : JSON.stringify(maskValue(object, mask));
    const note = meaningNote(`HTTP ${httpStatus} ${text}`, `HTTP ${httpStatus} ${masked}`, undefined, httpStatus);
    return note === undefined ? masked : `${note} ${masked}`;
  }
  const fields = typeof error === "object" && !Array.isArray(error) ? (error as Record<string, unknown>) : { message: error };
  // The code is kept for the client to read, unless it is a key: a numeric key echoed as the code.
  const code = typeof fields["code"] === "number" && mask(String(fields["code"])) === String(fields["code"]) ? fields["code"] : undefined;
  const raw = typeof fields["message"] === "string" ? fields["message"] : undefined;
  const clean: Record<string, unknown> = {};
  if (code !== undefined) clean["code"] = code;
  if (fields["message"] !== undefined) {
    const masked =
      typeof fields["message"] === "string"
        ? mask(fields["message"])
        : (JSON.stringify(maskValue(fields["message"], mask)) ?? "unknown JSON-RPC error");
    // The client reads `error.message` to decide what a refusal means.
    const note = raw === undefined ? undefined : meaningNote(raw, masked, code, httpStatus);
    clean["message"] = note === undefined ? masked : `${note} ${masked}`;
  }
  if (fields["data"] !== undefined) clean["data"] = maskValue(fields["data"], mask);
  const envelope: Record<string, unknown> = { jsonrpc: "2.0", error: clean };
  if (typeof object?.["id"] === "number") envelope["id"] = object["id"];
  return JSON.stringify(envelope);
}

/**
 * The walker's wording for an endpoint without past state, which `findCreationBlock` reports as
 * `E_NO_ARCHIVE_STATE`. The published walker this package depends on does not export it; a test
 * fails unless this copy matches the walker's source exactly.
 */
const NO_ARCHIVE = /missing trie node|header not found|archive|historical|state (is )?not available|pruned|ancient|old block/i;

/**
 * A note to put in front of masked text when masking changed what it means, or `undefined`. The walker
 * decides by the wording whether a log query was refused for its size, and halves the span to retry,
 * and whether an endpoint lacks past state; an endpoint such as `?mode=range` or
 * `https://archive.rpc.example` would otherwise mask that wording away. It goes in front because the
 * walker cuts provider text to 200 characters before it reads it.
 */
function meaningNote(raw: string, masked: string, rpcCode: number | undefined, httpStatus: number | undefined): string | undefined {
  if (raw === masked) return undefined;
  const notes: string[] = [];
  const sizeLimit = (text: string) =>
    isRangeLimitError(
      new RpcError({ method: "eth_getLogs", url: "", message: text, ...(rpcCode === undefined ? {} : { rpcCode }), ...(httpStatus === undefined ? {} : { httpStatus }) }),
    );
  const before = sizeLimit(raw);
  if (before !== sizeLimit(masked)) notes.push(before ? "block range too large" : "rate limit or key problem, not the block range");
  const refused = rpcCode !== undefined || httpStatus !== undefined;
  if (refused && NO_ARCHIVE.test(raw) && !NO_ARCHIVE.test(masked)) notes.push("state not available");
  return notes.length === 0 ? undefined : `(${notes.join("; ")})`;
}

/**
 * A provider's diagnostic with every key masked: in text, in property names, and in numbers whose
 * digits match one (a numeric key echoed as a number). Only for what the protocol leaves free, such
 * as an error's `data`; the envelope's own fields are set by `maskAnswer`.
 */
function maskValue(value: unknown, mask: Mask): unknown {
  if (typeof value === "string") return mask(value);
  if (typeof value === "number" || typeof value === "bigint") return mask(String(value)) === String(value) ? value : mask(String(value));
  if (Array.isArray(value)) return value.map((item) => maskValue(item, mask));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [mask(name), maskValue(item, mask)]));
}

function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}
