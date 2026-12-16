// Re-checks a saved payout round offline: no endpoint, no key, nothing sent. Node 22.14 or newer.
//   npm install @globalmpc/transfer-ledger @globalmpc/evm-log-walker
//   node check.mjs
import { readFile } from "node:fs/promises";
import { buildReport, parseIntentCsv, parseSavedTransfers, reconcile, selectPayouts } from "@globalmpc/transfer-ledger";

const read = (name) => readFile(new URL(name, import.meta.url), "utf8");
const intents = parseIntentCsv(await read("payouts.csv"), { decimals: 18, round: "Q3" });
const saved = parseSavedTransfers(await read("q3-transfers.json"));
const transfers = saved.payers === undefined ? saved.transfers : selectPayouts(saved.transfers, saved.payers);

const report = buildReport(reconcile(intents, transfers), {
  token: saved.token,
  decimals: 18,
  round: "Q3",
  source: saved.source,
  ...(saved.chainId !== undefined ? { chainId: saved.chainId } : {}),
});

console.log(`paid ${report.summary.paidCount} transfer(s), total ${report.summary.paidTotal.units}`);
console.log(report.clean ? "clean" : "not clean:");
for (const finding of report.findings) {
  const at = finding.transfer ? ` by ${finding.transfer.transactionHash}#${finding.transfer.logIndex}` : "";
  console.log(`  ${finding.kind} ${finding.recipient}${at}`);
}
