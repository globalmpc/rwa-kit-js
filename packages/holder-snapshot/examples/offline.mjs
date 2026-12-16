// Runs offline: a small made-up token stands in for the chain, and every address is invented.
// Node 22.14 or newer.
//   npm install @globalmpc/holder-snapshot @globalmpc/evm-log-walker
//   node offline.mjs
// Writes payouts.csv in the current directory.
import { writeFile } from "node:fs/promises";
import { createRpc } from "@globalmpc/evm-log-walker";
import { buildDistribution, parseUnits, takeSnapshot, toPayoutCsv, TRANSFER_TOPIC } from "@globalmpc/holder-snapshot";

const token = "0x4444444444444444444444444444444444444444";
const treasury = "0x7777777777777777777777777777777777777777";
const alice = "0x1111111111111111111111111111111111111111";
const bob = "0x2222222222222222222222222222222222222222";
const zero = `0x${"0".repeat(40)}`;
const unit = 10n ** 18n;

// The whole history: 1000 tokens minted to the treasury, 300 sent to Alice and 100 to Bob.
const transfers = [
  { from: zero, to: treasury, value: 1000n * unit },
  { from: treasury, to: alice, value: 300n * unit },
  { from: treasury, to: bob, value: 100n * unit },
];

const word = (value) => `0x${BigInt(value).toString(16).padStart(64, "0")}`;
const balanceOf = (address) =>
  transfers.reduce((sum, t) => sum + (t.to === address ? t.value : 0n) - (t.from === address ? t.value : 0n), 0n);

const answers = {
  eth_chainId: () => "0x38",
  eth_getBlockByNumber: () => ({ number: "0x3e8", timestamp: "0x65f00000" }),
  eth_getCode: () => "0x",
  eth_getLogs: () =>
    transfers.map((t, index) => ({
      address: token,
      topics: [TRANSFER_TOPIC, word(t.from), word(t.to)],
      data: word(t.value),
      blockNumber: "0x64",
      blockHash: word(1),
      transactionHash: word(index + 1),
      transactionIndex: "0x0",
      logIndex: `0x${index}`,
    })),
  eth_call: ([{ data }]) => {
    if (data === "0x313ce567") return word(18);
    if (data === "0x18160ddd") return word(1000n * unit);
    return word(balanceOf(`0x${data.slice(-40)}`));
  },
};
const fetch = async (_url, init) => {
  const { id, method, params } = JSON.parse(init.body);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: answers[method](params) }));
};

// With a real endpoint, drop `fetch`, give your own URL and leave out `fromBlock`. With more than
// one endpoint, build the client with `connectSameChain` instead of `createRpc`.
const rpc = createRpc({ urls: "https://rpc.invalid", fetch });
const snapshot = await takeSnapshot(rpc, { token, block: 1000, fromBlock: 100 });
if (!snapshot.verification.verified) throw new Error("snapshot does not match the token");

const distribution = buildDistribution(snapshot, {
  pool: parseUnits("100", 6),
  exclude: [treasury],
});
await writeFile("payouts.csv", toPayoutCsv(distribution.allocations, 6));

console.log(`verified: ${snapshot.verification.checked} holder(s) on chain ${snapshot.chainId}`);
process.stdout.write(toPayoutCsv(distribution.allocations, 6));
