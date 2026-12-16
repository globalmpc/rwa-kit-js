import { sanitizeProviderText } from "@globalmpc/evm-log-walker";
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/redact.js";
import { EXIT, runTransferLedger } from "../src/cli/transfer-ledger.js";
import { redactEndpoints, secretsFromEndpoints } from "../src/redact.js";
import { address, hash, PAYER, TOKEN } from "./fake-chain.js";

const KEYED = "https://keysub42.rpc.example/v2/AbCdSecretKey9?apikey=QueryKey77";

/** An endpoint that refuses with a JSON-RPC error echoing the key it was sent, in the casing given. */
function echoing(echo: string): typeof globalThis.fetch {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { id: number };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: echo } }), {
      headers: { "content-type": "application/json" },
    });
  };
}

function run(fetchImpl: typeof globalThis.fetch, argv: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const done = runTransferLedger(argv, {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    fetch: fetchImpl,
    env,
    readFile: async () => `recipient,amount\n${address(1)},1.5\n`,
    writeFile: async () => {},
  });
  return { done, printed: () => [...out, ...err].join("\n") };
}

const ARGV = ["--intent", "payouts.csv", "--decimals", "6", "--token", TOKEN, "--payer", PAYER, "--tx", hash(1)];
const LEAKS = /keysub42|AbCdSecretKey9|QueryKey77|rpc\.example/i;

describe("no part of a supplied key reaches the output", () => {
  for (const echo of [
    "invalid API key AbCdSecretKey9",
    "invalid API key ABCDSECRETKEY9",
    "unknown project keysub42",
    "bad apikey=QueryKey77 for https://keysub42.rpc.example/v2/AbCdSecretKey9",
  ]) {
    it(`masks a provider echo: ${echo.slice(0, 32)}…`, async () => {
      const result = run(echoing(echo), [...ARGV, "--rpc", KEYED]);
      expect(await result.done).toBe(EXIT.FAILED);
      expect(result.printed()).not.toMatch(LEAKS);
      expect(result.printed()).toContain("endpoint-1");
    });
  }

  it("masks a key given through the endpoint variable", async () => {
    const result = run(echoing("invalid API key AbCdSecretKey9"), ARGV, { TRANSFER_LEDGER_RPC: KEYED });
    expect(await result.done).toBe(EXIT.FAILED);
    expect(result.printed()).not.toMatch(LEAKS);
  });

  it("masks a keyed URL in a usage error raised before the options are read", async () => {
    const result = run(echoing(""), [...ARGV, KEYED]);
    expect(await result.done).toBe(EXIT.USAGE);
    expect(result.printed()).not.toMatch(LEAKS);
  });
});

describe("redactEndpoints", () => {
  it("names the failing one of two endpoints that share an origin by the walker's position", () => {
    const urls = ["https://p.example/key1abcd", "https://p.example/key2abcd"];
    const text = "eth_getLogs failed at https://p.example (endpoint 2 of 2): denied";
    expect(redactEndpoints(text, urls)).toBe("eth_getLogs failed at endpoint-2: denied");
    expect(redactEndpoints(text.replace("endpoint 2", "endpoint 1"), urls)).toBe("eth_getLogs failed at endpoint-1: denied");
    // A count that does not match the list is not trusted; the origin is still masked.
    expect(redactEndpoints("failed at https://p.example (endpoint 2 of 5): x", urls)).not.toContain("p.example");
  });

  it("masks the start of a key cut by the truncation marker whatever casing the provider echoed", () => {
    expect(redactSecrets("bad key ABCD1234EF [truncated]", ["abcd1234efgh5678"])).toBe("bad key [redacted] [truncated]");
    expect(redactSecrets("bad key abcd [truncated]", ["Wxyz9876abcd"])).toBe("bad key abcd [truncated]");
  });

  it("ignores an empty or too-short secret instead of masking between every character", () => {
    expect(redactSecrets("invalid key", [""])).toBe("invalid key");
    expect(redactSecrets("invalid key", ["", "in"])).toBe("invalid key");
    expect(redactSecrets("invalid key Abcd1234", ["", "Abcd1234"])).toBe("invalid key [redacted]");
  });

  it("leaves the message readable when an endpoint's host is short", () => {
    expect(redactEndpoints("amount has a decimal place", ["http://a"])).toBe("amount has a decimal place");
    expect(redactEndpoints("failed at http://a", ["http://a"])).toBe("failed at endpoint-1");
  });

  it("collects encoded and decoded spellings of a path key", () => {
    expect(secretsFromEndpoints(["https://rpc.example/key%2Fpart123"])).toEqual(expect.arrayContaining(["key%2Fpart123", "key/part123"]));
  });

  it("masks a key that the walker's 200-character cut left half-printed", () => {
    const key = "AbCdSecretKey9";
    const echoed = sanitizeProviderText(`${"x".repeat(192)} ${key}`);
    expect(echoed.endsWith("[truncated]")).toBe(true);
    expect(echoed).toMatch(/AbCdSe/i);
    const out = redactEndpoints(`eth_chainId failed at https://keysub42.rpc.example: ${echoed}`, [KEYED]);
    expect(out).not.toMatch(/AbCd/i);
    expect(out.endsWith("[truncated]")).toBe(true);
  });

  it("masks a half-printed key when the cut text is quoted inside a longer walker error", () => {
    const key = "AbCdSecretKey9";
    const detail = sanitizeProviderText(`${"x".repeat(192)} ${key}`);
    const wrapped =
      `endpoint-1 refused eth_getLogs for 1 block(s) (5..5), answering "${detail}". ` +
      "It does not serve log history for this filter; use an endpoint that does, for example a keyed one.";
    const out = redactEndpoints(wrapped, [KEYED]);
    expect(out).not.toMatch(/AbCd/i);
    expect(out).toContain('[redacted] [truncated]". It does not serve log history');
  });

  it("masks a whole key that ends exactly at the cut, even when its last characters repeat its first", () => {
    for (const key of ["Abcd1234Abcd", "AbcdSensitiveValueAbcd"]) {
      const detail = sanitizeProviderText(`${"x".repeat(199 - key.length)} ${key} and more provider text`);
      expect(detail).toContain(`${key} [truncated]`);
      const alone = redactSecrets(detail, [key]);
      expect(alone).not.toMatch(/Abcd|1234|Sensitive/i);
      expect(alone.endsWith("[redacted] [truncated]")).toBe(true);
      const out = redactSecrets(`provider said "${detail}". Try another endpoint.`, [key]);
      expect(out).not.toMatch(/Abcd|1234|Sensitive/i);
      expect(out).toContain('[redacted] [truncated]". Try another endpoint.');
    }
  });

  it("masks overlapping occurrences of a key with a repeated pattern", () => {
    expect(redactSecrets("got AbcdAbcdAbcd back", ["AbcdAbcd"])).toBe("got [redacted] back");
  });

  it("redacts text with very many truncation markers without exceeding the argument limit", () => {
    const text = `bad chain id: ${"Abcd [truncated]".repeat(200_000)}`;
    const out = redactSecrets(text, ["AbcdSecret"]);
    expect(out).not.toMatch(/Abcd/i);
    expect(out.startsWith("bad chain id: [redacted] [truncated]")).toBe(true);
  });

  it("leaves a text that was not cut alone", () => {
    expect(redactSecrets("saw Abcd at the end", ["AbcdSecret"])).toBe("saw Abcd at the end");
  });

  it("masks a URL-like argument that new URL rejects, whole", () => {
    const bad = "https://rpc.example:badport/SecretKey123";
    expect(() => new URL(bad)).toThrow();
    const out = redactEndpoints(`--tx expects a transaction hash, got ${bad}`, [bad]);
    expect(out).not.toMatch(/SecretKey123|rpc\.example/i);
    expect(secretsFromEndpoints([bad])).toEqual(expect.arrayContaining([bad, "SecretKey123"]));
  });
});
