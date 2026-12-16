#!/usr/bin/env node
// One-command offline demo: no keys, no faucet, no network.
// Runs the exact guardian policy (src/guardian.js) through the demo story:
// 5 x402 calls settle inside a $0.05/day budget, the 6th is blocked before
// signing, MPP shares the same cap, a non-allowlisted endpoint and an
// over-threshold payment are refused. Real on-chain settles: see README proof.
import { SpendGuardian, usdcToUnits } from "../src/guardian.js";
import { ProtocolHealth, rankRoutes } from "../src/router.js";
import { verifyChain, dailyRoot } from "../src/ledger.js";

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
// Router: same resource, x402 quotes 0.012, MPP quotes 0.01 -> MPP wins.
const routes = rankRoutes(
  [
    { protocol: "x402", url: URL_OK, amountUnits: usdcToUnits(0.012), latencyMs: 300 },
    { protocol: "mpp", url: "http://localhost:3001/api/premium-signal-mpp", amountUnits: price, latencyMs: 300 },
  ],
  new ProtocolHealth(),
);
console.log(`router: x402 0.012 vs mpp 0.01 USDC -> pays via ${routes[0].protocol} (failover if it dies pre-settlement)`);

// Anomaly circuit breaker: price suddenly 5x the median -> freeze.
const g2 = new SpendGuardian({
  dailyBudgetUsdc: 1, allowlist: ["localhost:3001"], anomaly: { priceSpikeFactor: 3 },
});
for (let i = 0; i < 3; i++) g2.recordReceipt({ url: URL_OK, amountUnits: price, txHash: null, network: "stellar:testnet" });
const spike = g2.check({ url: URL_OK, amountUnits: usdcToUnits(0.05) });
console.log(`anomaly: price jumps to 0.05 (5x median) -> BLOCKED, frozen: ${spike.reason.split(" — ")[0]}`);
console.log(`anomaly: normal price while frozen -> ${g2.check({ url: URL_OK, amountUnits: price }).allowed ? "allowed" : "BLOCKED (needs human --approve)"}`);

// Ledger: settled + blocked attempts, hash-chained, Merkle root per day.
const chain = verifyChain(g.state.ledger);
const root = dailyRoot(g.state.ledger, g.summary().date);
console.log(`ledger: ${chain.entries} entries (settled + blocked), chain ${chain.ok ? "verified" : "BROKEN"}, today Merkle root ${root.root.slice(0, 16)}… (anchor: npm run ledger:anchor)`);

const s = g.summary();
console.log(`\nDone: spent ${s.spentUsdc}/${s.budgetUsdc} USDC, remaining ${s.remainingUsdc}, blocked ${s.blocked.length} attempts.`);
console.log("The agent stopped spending, provably — before signing, not after.");
