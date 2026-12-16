import type { Endpoint } from "@globalmpc/evm-log-walker";
import { NETWORKS } from "./cli/networks.js";

// The built-in public endpoints hold no key: their addresses are published in this package.
const PUBLIC = new Set(Object.values(NETWORKS).flatMap((network) => [...network.mainnet, ...network.testnet]));

/** Replaces every key it knows about in a piece of text. */
export type Mask = (text: string) => string;

const MASKED = "[redacted]";
// A path segment, subdomain label, query value, credential or header value this short is a route
// such as `v1` or `bsc`; from this length on it may be a key, so it is masked wherever it appears.
const MIN_SECRET = 4;
// A word of provider text this long that is only part of a key (one echoed shortened) is masked too.
// Shorter words are not compared this way: too many ordinary words are part of some address.
const MIN_PARTIAL = 8;
// Anything shaped like `scheme://...`, up to whitespace, a double quote or an angle bracket. A comma
// or an apostrophe can be part of a URL (`/v1,archive?apikey=…`, `/team's-node/…`), so a list is split
// and a closing quote set apart after a URL is found, not before.
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"<>]+/gi;
// Where one URL ends and the next begins in a list written without spaces: `a://x,b://y`.
const NEXT_URL = /,(?=[a-z][a-z0-9+.-]*:\/\/)/i;
// Punctuation that ends a sentence, a list item or a quotation rather than the URL.
const TRAILING = /[,;:.)']+$/;
const TOKEN = new RegExp(`[A-Za-z0-9_-]{${MIN_PARTIAL},}`, "g");

// The stand-in address `connectSameChain` gives each endpoint.
const POSITION_URL = /^https:\/\/(endpoint-\d+)\.invalid\/?$/;

/**
 * Replaces every URL in `text` with `replace(url)`, a whole URL at a time: a comma inside one stays
 * with it, and a comma or other punctuation that ends a list item or a sentence is kept as text.
 */
export function replaceUrls(text: string, replace: (url: string) => string): string {
  return text.replace(URL_IN_TEXT, (match) => {
    const trailing = TRAILING.exec(match)?.[0] ?? "";
    const urls = match.slice(0, match.length - trailing.length).split(NEXT_URL);
    return urls.map(replace).join(",") + trailing;
  });
}

/** Cuts every URL in `text` to `<url>`, or to its position name when it stands for an endpoint. */
export function maskUrls(text: string): string {
  return replaceUrls(text, (url) => POSITION_URL.exec(url)?.[1] ?? "<url>");
}

/**
 * A mask for everything in these endpoints that could be a key: the address itself, its host, path
 * segments and subdomain labels of four characters or more, query values, credentials and header
 * values. Matching ignores
 * letter case, and a long word that is only part of a key (a provider that echoes it shortened) is
 * masked too. A key an endpoint transforms, by encoding it for example, cannot be recognised.
 */
export function createSecretMask(endpoints: readonly Endpoint[], sharedHeaders: Record<string, string> = {}): Mask {
  const secrets = new Set<string>();
  const add = (value: string, minimum: number) => {
    for (const form of [value, safeDecode(value), encodeURIComponent(value)]) {
      if (form.length >= minimum) secrets.add(form.toLowerCase());
    }
  };
  const addHeaders = (headers: Record<string, string>) => {
    const addParamValue = (raw: string) => {
      const unquoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
      add(unquoted, MIN_SECRET);
      add(raw, MIN_SECRET);
    };
    for (const [name, value] of Object.entries(headers)) {
      const lowerName = name.toLowerCase();
      if (["content-type", "user-agent", "accept"].includes(lowerName)) continue;
      add(value, MIN_SECRET);
      const words = value.trim().split(/\s+/);
      // Each word after the first: the token of `Bearer <token>`, not the scheme word.
      for (const word of words.slice(1)) {
        add(word, MIN_SECRET);
        const eq = word.indexOf("=");
        if (eq !== -1) addParamValue(word.slice(eq + 1).trim());
      }
      // Structured headers such as `Cookie: session=abc123.def456; other=...` or `Digest ...`.
      for (const part of value.split(/[;,]/)) {
        const trimmed = part.trim();
        const eq = trimmed.indexOf("=");
        if (eq !== -1) addParamValue(trimmed.slice(eq + 1).trim());
      }
      if ((lowerName === "authorization" || lowerName === "proxy-authorization") && words[0]?.toLowerCase() === "basic" && words[1]) {
        const decoded = Buffer.from(words[1], "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon !== -1) {
          add(decoded.slice(0, colon), MIN_SECRET);
          add(decoded.slice(colon + 1), MIN_SECRET);
        }
      }
    }
  };
  addHeaders(sharedHeaders);
  for (const endpoint of endpoints) {
    addHeaders(endpoint.headers ?? {});
    if (PUBLIC.has(endpoint.url)) continue;
    const url = new URL(endpoint.url);
    add(endpoint.url, MIN_SECRET);
    add(url.host, MIN_SECRET);
    add(url.hostname, MIN_SECRET);
    // Every label left of the registered domain: a keyed provider can put the key in any of them.
    for (const label of url.hostname.split(".").slice(0, -2)) add(label, MIN_SECRET);
    for (const segment of url.pathname.split("/")) add(segment, MIN_SECRET);
    for (const [, value] of url.searchParams) add(value, MIN_SECRET);
    // As written too: `searchParams` reads `+` as a space, and a provider may echo `abc+def` as sent.
    for (const pair of url.search.slice(1).split("&")) if (pair.includes("=")) add(pair.slice(pair.indexOf("=") + 1), MIN_SECRET);
    add(url.username, MIN_SECRET);
    add(url.password, MIN_SECRET);
    add(url.hash.slice(1), MIN_SECRET);
  }
  // Longest first, so a whole address goes before the parts inside it.
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  const patterns = ordered.map((secret) => new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"));
  return (text) =>
    maskTruncatedWords(
      patterns.reduce((result, pattern) => result.replace(pattern, MASKED), text),
      ordered,
    ).replace(TOKEN, (word) => (ordered.some((secret) => secret.includes(word.toLowerCase())) ? MASKED : word));
}

// The walker cuts provider text at 200 characters and marks the cut this way.
// Locate the marker with `indexOf` and scan backward for the preceding word so long
// uninterrupted strings without the marker cannot trigger quadratic regex backtracking.
const TRUNCATED_MARKER = " [truncated]";

function maskTruncatedWords(text: string, secrets: readonly string[]): string {
  let pos = text.indexOf(TRUNCATED_MARKER);
  if (pos === -1) return text;
  let out = "";
  let from = 0;
  while (pos !== -1) {
    let start = pos;
    while (start > from && !/\s/.test(text[start - 1]!)) start -= 1;
    if (start < pos) {
      out += text.slice(from, start) + maskCutStart(text.slice(start, pos), secrets) + TRUNCATED_MARKER;
    } else {
      out += text.slice(from, pos) + TRUNCATED_MARKER;
    }
    from = pos + TRUNCATED_MARKER.length;
    pos = text.indexOf(TRUNCATED_MARKER, from);
  }
  return out + text.slice(from);
}

/**
 * A word that ends where the walker cut the text, with the longest start of a secret it ends with
 * masked: the cut can leave too little of a key for a whole match, and too little for the
 * partial-word rule, yet enough to be read.
 */
function maskCutStart(word: string, secrets: readonly string[]): string {
  const lower = word.toLowerCase();
  let longest = 0;
  for (const secret of secrets) {
    for (let length = Math.min(secret.length, lower.length); length > longest && length >= MIN_SECRET; length -= 1) {
      if (lower.endsWith(secret.slice(0, length))) {
        longest = length;
        break;
      }
    }
  }
  return longest === 0 ? word : `${word.slice(0, word.length - longest)}${MASKED}`;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
