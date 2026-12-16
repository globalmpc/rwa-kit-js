// One watcher pass against an in-memory chain: no endpoint, no key, nothing sent. Node 22.14 or newer.
//   npm install @globalmpc/hot-wallet-watch @globalmpc/evm-log-walker
//   node check.mjs
// Every address is made up. The relayer carries an EIP-7702 delegation to a contract nobody
// approved, as in a takeover; the treasury is untouched.
import { readFile } from "node:fs/promises";
import { createRpc } from "@globalmpc/evm-log-walker";
import { configFromJson, createWatcher, SEVERITY, WatchError } from "@globalmpc/hot-wallet-watch";

const SWEEPER = "0x6666666666666666666666666666666666666666";
const accounts = {
  "0x1111111111111111111111111111111111111111": { code: `0xef0100${SWEEPER.slice(2)}`, nonce: 7n, balance: 0n },
  "0x2222222222222222222222222222222222222222": { code: "0x", nonce: 3n, balance: 10n ** 18n },
};

// Stands in for an RPC endpoint on BNB Smart Chain (chain 56) at block 1000.
function answer(method, params) {
  if (method === "eth_chainId") return "0x38";
  if (method === "eth_blockNumber") return "0x3e8";
  const account = accounts[String(params[0]).toLowerCase()] ?? { code: "0x", nonce: 0n, balance: 0n };
  if (method === "eth_getCode") return account.code;
  if (method === "eth_getTransactionCount") return `0x${account.nonce.toString(16)}`;
  if (method === "eth_getBalance") return `0x${account.balance.toString(16)}`;
  throw new Error(`unexpected method ${method}`);
}
const fetch = async (_url, init) => {
  const { id, method, params } = JSON.parse(String(init.body));
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: answer(method, params) }), { headers: { "content-type": "application/json" } });
};

// The CLI's config format, read as the `watch` command reads it; its endpoints are replaced below.
const config = configFromJson(await readFile(new URL("watch.json", import.meta.url), "utf8"));
const endpoints = ["https://one.example", "https://two.example"].map((url) => createRpc({ urls: url, fetch, retries: 0 }));
const watcher = createWatcher({ endpoints, chainId: config.chainId ?? 56, wallets: config.wallets });

const report = await watcher.check();
for (const alert of report.alerts) {
  console.log(`${alert.severity.toUpperCase()} ${alert.kind}: ${alert.message}`);
}
console.log(`"delegated" is always ${SEVERITY.delegated}`);

// A configuration mistake is a WatchError with a stable code, so code can branch on it. Here a
// misspelled key: "chain" for "chainId".
try {
  configFromJson(JSON.stringify({ chain: 56, wallets: [] }));
  throw new Error("expected the config to be refused");
} catch (error) {
  if (!(error instanceof WatchError) || error.code !== "E_INVALID_ARGUMENT") throw error;
  console.log(`refused config: ${error.message}`);
}
