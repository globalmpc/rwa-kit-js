// Runs offline with a throwaway key: nothing is broadcast. Node 22.14 or newer.
//   npm install @globalmpc/sign-guard viem
//   node sign.mjs
import { readFile } from "node:fs/promises";
import { findRefusal, guardAccount, policyFromJson } from "@globalmpc/sign-guard";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const policy = policyFromJson(await readFile(new URL("policy.json", import.meta.url), "utf8"));
const account = guardAccount(privateKeyToAccount(generatePrivateKey()), policy);

const call = {
  chainId: 56,
  nonce: 0,
  to: "0x1111111111111111111111111111111111111111",
  data: "0x183ff085",
  gas: 100_000n,
  maxFeePerGas: 3_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
};

await account.signTransaction(call);
console.log("signed: a call within the policy");

try {
  await account.signTransaction({ ...call, maxFeePerGas: 1_000_000_000_000n });
} catch (error) {
  const refusal = findRefusal(error);
  if (refusal === undefined) throw error;
  console.log(`refused: ${refusal.decision.rule}`);
}
