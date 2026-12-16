import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { configFromJson, createWatcher, SEVERITY, watch, WatchError } from "../src/index.js";
import { FakeEndpoint, HOT } from "./fake-chain.js";

const readme = () => readFile(new URL("../README.md", import.meta.url), "utf8");

async function refusal(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a WatchError");
}

describe("the shipped example config", () => {
  it("is read by configFromJson", async () => {
    const config = configFromJson(await readFile(new URL("../examples/watch.json", import.meta.url), "utf8"));
    expect(config.chainId).toBe(56);
    expect(config.wallets.map((wallet) => wallet.label)).toEqual(["relayer", "treasury"]);
  });
});

describe("SEVERITY", () => {
  it("matches the README's alert table, kind by kind", async () => {
    const rows = [...(await readme()).matchAll(/^\| `([a-z-]+)` \| (critical|warning) \|/gm)].map(([, kind, severity]) => [kind, severity]);
    expect(Object.fromEntries(rows)).toEqual(SEVERITY);
  });
});

describe("WatchError", () => {
  it("is thrown with E_INVALID_ARGUMENT by every documented entry point, before any endpoint is called", async () => {
    const endpoint = new FakeEndpoint();
    const endpoints = [endpoint.rpc()];
    const cases = [
      () => configFromJson("{ not json"),
      () => configFromJson(JSON.stringify({ chain: 56, wallets: [] })),
      () => createWatcher({ endpoints, chainId: 56, wallets: [{ address: "0x1234" as `0x${string}` }] }),
      () => watch({ endpoints, chainId: 56, wallets: [{ address: HOT }], onAlert: undefined as never }),
    ];
    for (const run of cases) {
      const error = await refusal(run);
      expect(error).toBeInstanceOf(WatchError);
      expect(error).toMatchObject({ name: "WatchError", code: "E_INVALID_ARGUMENT" });
    }
    expect(endpoint.calls).toBe(0);
  });

  it("is documented in the README with its code", async () => {
    const text = await readme();
    expect(text).toContain("## Errors");
    expect(text).toContain("`E_INVALID_ARGUMENT`");
    expect(text).toContain("`SEVERITY`");
  });
});

describe("README install line", () => {
  it("installs every package the README's code imports", async () => {
    const text = await readme();
    const installed = new Set(text.match(/^npm install (.+)$/m)?.[1]?.split(" "));
    const imported = new Set([...text.matchAll(/from "(@globalmpc\/[a-z-]+)"/g)].map(([, name]) => name));
    for (const name of imported) expect(installed, name).toContain(name);
  });
});
