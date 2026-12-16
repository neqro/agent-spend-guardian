#!/usr/bin/env node
// Verify the hash-chained ledger: chain integrity, daily Merkle roots and
// recorded anchors. --online also fetches each anchor tx from Horizon and
// checks its memo hash equals the recomputed root.
// Usage: npm run ledger:verify [-- --online]
import "dotenv/config";
import { verifyLedgerState } from "../src/ledger.js";
import { loadState } from "../src/state.js";

const STATE_PATH = process.env.GUARDIAN_STATE ?? "data/guardian-state.json";
const ONLINE = process.argv.includes("--online");
const state = loadState(STATE_PATH);
if (!state) {
  console.error(`No guardian state at ${STATE_PATH}.`);
  process.exit(1);
}

const report = verifyLedgerState(state);
console.log(`Chain: ${report.chain.entries} entries, head ${report.chain.head?.slice(0, 16)}…`);
for (const e of report.chain.errors) console.log(`  ERROR ${e}`);
for (const d of report.dates) console.log(`  ${d.date}: ${d.count} entries, root ${d.root}`);
let ok = report.ok;
for (const a of report.anchors) {
  console.log(`Anchor ${a.date}: ${a.entriesAnchored} entries, root ${a.rootMatches ? "matches" : "MISMATCH"}, tx ${a.txHash}`);
  if (ONLINE) {
    const horizon = a.network === "stellar:pubnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
    const res = await fetch(`${horizon}/transactions/${a.txHash}`);
    if (!res.ok) {
      console.log(`  online: Horizon HTTP ${res.status}`);
      ok = false;
      continue;
    }
    const tx = await res.json();
    const memoHex = tx.memo_type === "hash" ? Buffer.from(tx.memo, "base64").toString("hex") : null;
    const match = memoHex === a.root;
    console.log(`  online: memo ${memoHex} ${match ? "== root ✓" : "!= root ✗"}`);
    ok = ok && match;
  }
}
console.log(ok ? "Ledger verified ✓" : "Ledger verification FAILED");
process.exit(ok ? 0 : 1);
