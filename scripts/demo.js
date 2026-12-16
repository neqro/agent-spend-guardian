#!/usr/bin/env node
// One-command offline demo: no keys, no faucet, no network.
// Runs the exact guardian policy (src/guardian.js) through the demo story:
// 5 x402 calls settle inside a $0.05/day budget, the 6th is blocked before
// signing, MPP shares the same cap, a non-allowlisted endpoint and an
// over-threshold payment are refused. Real on-chain settles: see README proof.
import { SpendGuardian, usdcToUnits } from "../src/guardian.js";

const URL_OK = "http://localhost:3001/api/premium-signal";
const g = new SpendGuardian({
  dailyBudgetUsdc: 0.05,
  allowlist: ["localhost:3001"],
  approvalThresholdUsdc: 0.02,
});
const price = usdcToUnits(0.01);
let n = 0;
function attempt(label, url, amountUnits, approved = false) {
  n++;
  const d = g.check({ url, amountUnits, approved });
  if (d.allowed) {
    g.recordReceipt({ url, amountUnits, txHash: null, network: "stellar:testnet" });
    console.log(`call ${n} [${label}]: guardian approved, settled 0.01 USDC (spent ${g.summary().spentUsdc}/0.05)`);
  } else {
    console.log(`call ${n} [${label}]: BLOCKED by guardian — ${d.reason}`);
  }
  return d.allowed;
}

console.log("Agent Spend Guardian — one-command demo (offline policy run)");
console.log("Budget $0.05/day, allowlist localhost:3001, approval threshold $0.02\n");
for (let i = 0; i < 5; i++) attempt("x402", URL_OK, price);
attempt("x402", URL_OK, price);                       // 6th: daily budget gone
attempt("mpp ", "http://localhost:3001/api/premium-signal-mpp", price); // same cap
attempt("x402", "https://evil.example.com/api", price); // not allowlisted
attempt("x402", URL_OK, usdcToUnits(0.03));           // over threshold, no approval
const s = g.summary();
console.log(`\nDone: spent ${s.spentUsdc}/${s.budgetUsdc} USDC, remaining ${s.remainingUsdc}, blocked ${s.blocked.length} attempts.`);
console.log("The agent stopped spending, provably — before signing, not after.");
