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
 * One floor for every URL component, including path segments. A higher floor for paths, on the
 * grounds that they are "maybe routing", would leave a five-character key in
 * `https://rpc.example/abcde` unmasked — and the cost of being wrong is asymmetric: over-masking
 * makes a message less readable, under-masking puts a key in a CI log.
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
      continue;
    }
    // `pathname`, `username`, `password` and `hash` keep their percent-encoding, while a provider
    // echoing the credential back prints it decoded: a key of `key%2Fpart123` in the URL comes
    // back as `key/part123`. Both spellings are collected, or the decoded one reaches stderr
    // unmasked. `searchParams` already decodes, so its values need the encoded form adding.
    for (const part of [
      ...url.pathname.split("/"),
      ...[...url.searchParams.values()],
      ...[...url.searchParams.keys()],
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

/** Headers that describe the request rather than authorise it. */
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
 * log. A case-insensitive match over the escaped secret covers every spelling at once.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    out = out.replace(new RegExp(secret.replace(REGEX_SPECIAL, "\\$&"), "gi"), "[redacted]");
  }
  return out;
}
