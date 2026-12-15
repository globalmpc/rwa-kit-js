// Runs offline: the history is written out below instead of read from an endpoint, and every
// address is made up. Node 22.14 or newer.
//   npm install @globalmpc/address-guard @globalmpc/evm-log-walker
//   node offline.mjs
import { createRpc } from "@globalmpc/evm-log-walker";
import { assessRecipient, deriveTrustedRecipients, rpcLogSource } from "@globalmpc/address-guard";

const owner = "0x1111111111111111111111111111111111111111";
const token = "0x4444444444444444444444444444444444444444";
const supplier = "0xabcd00000000000000000000000000000000abcd";
const lookalike = "0xabcd11111111111111111111111111111111abcd";
const hash = `0x${"1".padStart(64, "0")}`;
const word = (hex) => hex.replace(/^0x/, "").padStart(64, "0");

// A stand-in for a node on chain 56 holding one payment: the owner sent the supplier 1000 units.
const answers = {
  eth_chainId: () => "0x38",
  eth_getBlockByNumber: () => ({ number: "0x3e8" }),
  eth_getLogs: ([{ topics }]) =>
    topics[1]?.endsWith(owner.slice(2))
      ? [
          {
            address: token,
            topics: [topics[0], `0x${word(owner)}`, `0x${word(supplier)}`],
            data: "0x3e8",
            blockNumber: "0x64",
            blockHash: `0x${"cd".repeat(32)}`,
            transactionHash: hash,
            transactionIndex: "0x0",
            logIndex: "0x0",
          },
        ]
      : [],
  eth_getTransactionByHash: () => ({ hash, from: owner, to: token, input: `0xa9059cbb${word(supplier)}${word("0x3e8")}` }),
};
const fetch = async (_url, init) => {
  const { id, method, params } = JSON.parse(init.body);
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: answers[method](params) }));
};

// With a real endpoint, drop `fetch` and give your own URL. With more than one, build the client
// with `connectSameChain` instead of `createRpc`.
const rpc = createRpc({ urls: "https://rpc.invalid", fetch });
const { events, source } = await rpcLogSource(rpc, { tokens: [token] }).fetch(owner);
const trusted = deriveTrustedRecipients(events);

for (const candidate of [supplier, lookalike]) {
  const { verdict, reasons } = assessRecipient(candidate, { trusted, source });
  console.log(verdict, candidate);
  for (const reason of reasons) console.log(`  - ${reason}`);
}
console.log(`source: chain ${source.chainId}, ${source.endpoint}, blocks ${source.fromBlock}-${source.toBlock}`);
