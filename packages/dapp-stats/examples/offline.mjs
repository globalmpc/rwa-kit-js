// Builds a report from a small made-up chain, so it runs offline. Node.js 22.14 or newer.
//   npm install @globalmpc/dapp-stats
//   node offline.mjs
// Writes report.json and index.html into a new temporary folder, and prints where.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeReport, connectSameChain, renderPage, TRANSFER_TOPIC } from "@globalmpc/dapp-stats";

const TOKEN = "0x1111111111111111111111111111111111111111";
const ALICE = "0x2222222222222222222222222222222222222222";
const BOB = "0x3333333333333333333333333333333333333333";
const ZERO = "0x0000000000000000000000000000000000000000";
const DAY = 86_400;
const START = Date.UTC(2026, 0, 1) / 1000;

const hex = (value) => `0x${value.toString(16)}`;
const word = (value) => `0x${value.replace(/^0x/, "").padStart(64, "0")}`;

// One block a day: a mint to Alice, then a gas-free transfer from Alice to Bob.
const transfers = [
  { block: 1, hash: word("a1"), from: ZERO, to: ALICE, value: 100, sender: ALICE, gasPrice: 1_000_000_000 },
  { block: 2, hash: word("a2"), from: ALICE, to: BOB, value: 40, sender: ALICE, gasPrice: 0 },
];

function answer(method, [first]) {
  if (method === "eth_chainId") return hex(56);
  if (method === "eth_getBlockByNumber") {
    const block = first.startsWith("0x") ? Number(first) : 2;
    return { number: hex(block), timestamp: hex(START + block * DAY) };
  }
  if (method === "eth_getLogs") {
    return transfers
      .filter((t) => t.block >= Number(first.fromBlock) && t.block <= Number(first.toBlock))
      .map((t) => ({
        address: TOKEN,
        topics: [TRANSFER_TOPIC, word(t.from), word(t.to)],
        data: word(t.value.toString(16)),
        blockNumber: hex(t.block),
        blockHash: word("b"),
        transactionHash: t.hash,
        transactionIndex: "0x0",
        logIndex: "0x0",
      }));
  }
  if (method === "eth_getTransactionReceipt") {
    const t = transfers.find((candidate) => candidate.hash === first);
    return { from: t.sender, blockNumber: hex(t.block), effectiveGasPrice: hex(t.gasPrice) };
  }
  throw new Error(`the example chain does not answer ${method}`);
}

const fetch = async (_url, init) => {
  const { id, method, params } = JSON.parse(init.body);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: answer(method, params) }));
};

const { rpc, chainId } = await connectSameChain({ urls: "https://example.invalid", fetch });
const report = await computeReport({
  rpc,
  address: TOKEN,
  fromBlock: 1,
  fromBlockIsCreation: true,
  label: "Example token",
});

const last = report.days.at(-1);
console.log(`chain ${chainId}: ${report.days.length} days, ${last.holders} holders, ${last.gas.sponsored} sponsored on ${last.date}`);

// A fresh folder, so nothing of yours is overwritten.
const folder = await mkdtemp(join(tmpdir(), "dapp-stats-example-"));
await writeFile(join(folder, "report.json"), JSON.stringify(report, null, 2), { flag: "wx" });
await writeFile(join(folder, "index.html"), renderPage(report), { flag: "wx" });
console.log(`wrote report.json and index.html to ${folder}`);
