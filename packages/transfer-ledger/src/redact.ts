/**
 * Keeps credentials out of anything this package writes.
 *
 * `@globalmpc/evm-log-walker` redacts endpoint URLs to their origin, and `sanitizeProviderText`
 * makes an endpoint's own wording fit for one log line — control characters removed, whitespace
 * collapsed, length capped. Neither removes secrets: a provider answering
 * `invalid API key: <key>` has that text embedded verbatim in `RpcError.message`, and printing it
 * would put the key in a CI log.
 *
 * The user tells us what the secrets are by passing endpoint URLs, so everything in those URLs
 * beyond the origin is treated as secret and masked wherever it appears in outgoing text.
 */

/**
 * Shortest value treated as a credential.
 *
 * One floor for every URL component, including path segments: a higher floor for paths would
 * leave a five-character key in `https://rpc.example/abcde` unmasked — and the cost of being
 * wrong is asymmetric: over-masking makes a message less readable, under-masking puts a key in a
 * CI log.
 *
 * Four is low enough that no real credential slips under it and high enough that the common short
 * routing segments (`v1`, `v2`, `eth`, `rpc`, `ws`) are left alone.
 */
const MIN_SECRET = 4;

/**
 * The parts of the given endpoint URLs that must never be printed: path segments, query values,
 * fragment and userinfo. The origin is deliberately excluded — it is what provenance reports.
 *
 * Short fragments are dropped: masking a 3-character path segment would scrub unrelated words out
 * of every message for no gain.
 */
export function secretsFromEndpoints(urls: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      // `new URL` rejects some URL-like text (a bad port, say), but the text can still carry a key
      // and still reach a message, so the whole of it, and each piece of it, is treated as secret.
      for (const value of unparsableSecrets(raw)) found.add(value);
      continue;
    }
    // `pathname`, `username`, `password` and `hash` keep their percent-encoding, while a provider
    // echoing the credential back prints it decoded: a key of `key%2Fpart123` in the URL comes
    // back as `key/part123`. Both spellings are collected, or the decoded one reaches stderr
    // unmasked. `searchParams` already decodes, so its values need the encoded form adding.
    // `searchParams` also turns `+` into a space, so `?apikey=abcd+efgh` would only yield
    // `abcd efgh`; the raw pairs are split out of `search` too, to keep the spelling as written.
    const rawQuery = url.search.replace(/^\?/, "").split("&").flatMap((pair) => pair.split("="));
    for (const part of [
      ...url.pathname.split("/"),
      ...[...url.searchParams.values()],
      ...[...url.searchParams.keys()],
      ...rawQuery,
      url.username,
      url.password,
      url.hash.replace(/^#/, ""),
    ]) {
      for (const value of variants(part.trim())) {
        if (value.length >= MIN_SECRET) found.add(value);
      }
    }
  }
  // Longest first, so a secret that contains another is masked whole rather than in pieces.
  return [...found].sort((a, b) => b.length - a.length);
}

/** The whole of a URL-like string `new URL` rejected, and each piece of it between the usual separators. */
function unparsableSecrets(raw: string): string[] {
  const text = raw.trim();
  if (text === "") return [];
  const pieces = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?&=#@:]/);
  const out = new Set<string>();
  for (const part of [text, ...pieces]) {
    for (const value of variants(part.trim())) {
      if (value.length >= MIN_SECRET) out.add(value);
    }
  }
  return [...out];
}

/**
 * A value as it may appear in text: as written, decoded, and encoded. Decoding can throw on a
 * malformed sequence, and encoding a decoded value recovers spellings a provider may normalise to.
 */
function variants(value: string): string[] {
  const out = new Set<string>([value]);
  try {
    out.add(decodeURIComponent(value));
  } catch {
    // A malformed percent sequence cannot be decoded; the raw form is still collected.
  }
  try {
    out.add(encodeURIComponent(value));
  } catch {
    // Lone surrogates cannot be encoded; again, the raw form stands.
  }
  return [...out];
}

const PLAIN_HEADERS = new Set(["accept", "content-type", "user-agent"]);

/**
 * The values of request headers that could carry a credential (`x-api-key`, `authorization`, …):
 * each whole value, each word after the first (`Bearer <token>`), and the parts of a `Basic` value
 * once decoded. Headers that only describe the request are left out.
 */
export function secretsFromHeaders(headers: readonly (Record<string, string> | undefined)[]): string[] {
  const found = new Set<string>();
  const add = (value: string): void => {
    if (value.length >= MIN_SECRET) found.add(value);
  };
  for (const record of headers) {
    for (const [name, raw] of Object.entries(record ?? {})) {
      if (PLAIN_HEADERS.has(name.toLowerCase()) || typeof raw !== "string") continue;
      const value = raw.trim();
      add(value);
      const words = value.split(/\s+/);
      for (const word of words.slice(1)) add(word);
      if (words.length === 2 && /^basic$/i.test(words[0] as string)) {
        let decoded = "";
        try {
          decoded = atob(words[1] as string);
        } catch {
          // Not base64 after all; the raw value is already collected.
        }
        add(decoded);
        for (const part of decoded.split(":")) add(part);
      }
    }
  }
  return [...found].sort((a, b) => b.length - a.length);
}

/** Every character that would otherwise be a regular-expression operator. */
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * Replaces every occurrence of each secret with `[redacted]`, whatever its casing.
 *
 * Matching the literal spelling and its lower-cased form is not enough: a provider is free to
 * upper-case or title-case the value it echoes, and an unmatched spelling is a credential in a
 * log. A case-insensitive match over the escaped secret covers every spelling at once. A secret
 * shorter than four characters, the empty string included, is ignored.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  // Every match is found in the original text and the union masked at once: masking one match before
  // finding the next can split a credential so that neither pass sees it whole.
  const ranges: [number, number][] = [];
  // An empty secret would match at every position; anything shorter than MIN_SECRET would mask
  // ordinary words. Neither is masked, as `secretsFromEndpoints` never returns them either.
  const usable = secrets.filter((secret) => secret.length >= MIN_SECRET);
  for (const secret of usable) {
    // Overlapping occurrences count too (`AbcdAbcd` twice in `AbcdAbcdAbcd`): each search restarts one
    // character past the previous match's start, not after its end.
    const pattern = new RegExp(secret.replace(REGEX_SPECIAL, "\\$&"), "gi");
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      ranges.push([match.index, match.index + match[0].length]);
      pattern.lastIndex = match.index + 1;
    }
  }
  // Appended one at a time: spreading could pass more arguments than a call accepts when a provider's
  // text repeats the marker many times.
  for (const range of cutSecretRanges(text, usable)) ranges.push(range);
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = "";
  let at = 0;
  let open: [number, number] | null = null;
  for (const [start, end] of ranges) {
    if (open && start <= open[1]) {
      open[1] = Math.max(open[1], end);
      continue;
    }
    if (open) {
      out += `${text.slice(at, open[0])}[redacted]`;
      at = open[1];
    }
    open = [start, end];
  }
  if (open) {
    out += `${text.slice(at, open[0])}[redacted]`;
    at = open[1];
  }
  return out + text.slice(at);
}

/** What `@globalmpc/evm-log-walker` appends when it cuts a provider's text to 200 characters. */
const TRUNCATION_MARKER = " [truncated]";

/**
 * Where a secret that the walker's 200-character cut left half-printed sits. The walker shortens a
 * provider's text before this package sees it, so a key echoed across the cut ends the visible text
 * as a prefix of the key, which a match on the whole key cannot find. The cut text can be embedded in
 * a longer message (the walker quotes it inside `E_LOGS_UNAVAILABLE` and adds guidance after it), so
 * every marker counts, wherever it is. Before each marker, the longest prefix of any secret (at least
 * `MIN_SECRET` characters, up to the whole secret, matched in any casing) that ends right there is
 * returned as a range.
 */
function cutSecretRanges(text: string, secrets: readonly string[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (let marker = text.indexOf(TRUNCATION_MARKER); marker !== -1; marker = text.indexOf(TRUNCATION_MARKER, marker + 1)) {
    for (const secret of secrets) {
      // The longest start of the secret that ends at the marker, matched case-insensitively as in
      // redactSecrets. A regular expression's case folding keeps lengths, so the range is that of the
      // original text; lower-casing both sides could shift it for some characters. Only the secret's own
      // length before the marker can hold it, so only that much is searched.
      const before = text.slice(Math.max(0, marker - secret.length), marker);
      for (let length = Math.min(secret.length, marker); length >= MIN_SECRET; length -= 1) {
        const match = new RegExp(`${secret.slice(0, length).replace(REGEX_SPECIAL, "\\$&")}$`, "i").exec(before);
        if (match !== null) {
          ranges.push([marker - match[0].length, marker]);
          break;
        }
      }
    }
  }
  return ranges;
}

/**
 * Everything an error message could reveal about the given endpoints, replaced: each endpoint's
 * origin, host and hostname by its position label (`endpoint-1`), then every credential-bearing
 * part beyond the origin by `[redacted]`.
 *
 * `secretsFromEndpoints` leaves the origin alone, but `evm-log-walker` names the origin in its
 * errors, and some providers issue keyed subdomains — `https://<key>.rpc.example` — so the host can
 * itself be the credential. Naming endpoints by position in errors, as in every other output, means
 * no part of a URL the user supplied is ever printed.
 */
export function redactEndpoints(text: string, urls: readonly string[]): string {
  const labels: [string, string][] = [];
  const subdomains: string[] = [];
  urls.forEach((raw, index) => {
    // The whole string first, so a misplaced or malformed URL is replaced whole whatever its parts.
    if (raw.trim().length >= MIN_SECRET) labels.push([raw.trim(), `endpoint-${index + 1}`]);
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    if (url.origin !== "null") labels.push([url.origin, `endpoint-${index + 1}`]);
    // A bare host as short as `a` or `rpc` would scrub that string out of every word in the message,
    // and is no credential: the same floor as for the parts beyond the origin.
    for (const part of [url.host, url.hostname]) {
      if (part.length >= MIN_SECRET) labels.push([part, `endpoint-${index + 1}`]);
    }
    subdomains.push(...subdomainLabels(url.hostname));
  });
  // Longest first, so an origin is replaced whole before its hostname could split it.
  labels.sort((a, b) => b[0].length - a[0].length);
  // Endpoints can share an origin, and then the origin alone names only the first. The walker says
  // which one failed (`<origin> (endpoint 2 of 3)`), so that position is used when it fits the list.
  let out = text.replace(/(\S+) \(endpoint (\d+) of (\d+)\)/gi, (whole, origin: string, position: string, count: string) => {
    const url = Number(count) === urls.length ? urls[Number(position) - 1] : undefined;
    if (url === undefined) return whole;
    try {
      return new URL(url).origin.toLowerCase() === origin.toLowerCase() ? `endpoint-${position}` : whole;
    } catch {
      return whole;
    }
  });
  for (const [part, label] of labels) {
    out = out.replace(new RegExp(part.replace(REGEX_SPECIAL, "\\$&"), "gi"), label);
  }
  const secrets = new Set([...secretsFromEndpoints(urls), ...subdomains]);
  return redactSecrets(out, [...secrets].sort((a, b) => b.length - a.length));
}

/**
 * The labels of a hostname left of its registrable domain, each a possible credential.
 *
 * Replacing the whole hostname is not enough: a provider rejecting `https://<key>.rpc.example`
 * may echo `invalid API key: <key>` on its own. The last two labels name the provider and are left
 * readable; IP addresses carry no labels to mask.
 */
function subdomainLabels(hostname: string): string[] {
  if (hostname.startsWith("[") || /^[\d.]+$/.test(hostname)) return [];
  return hostname
    .split(".")
    .slice(0, -2)
    .filter((label) => label.length >= MIN_SECRET);
}
