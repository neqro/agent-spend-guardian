import { test } from "node:test";
import assert from "node:assert/strict";
import { appendEntry, dailyRoot, merkleRoot, verifyChain, verifyLedgerState } from "../src/ledger.js";
import { SpendGuardian, usdcToUnits } from "../src/guardian.js";

const PRICE = usdcToUnits(0.01);
const URL_OK = "http://localhost:3001/api/premium-signal";

function entries() {
  const list = [];
  appendEntry(list, { ts: "2026-12-17T10:00:00.000Z", type: "receipt", url: URL_OK, amountUnits: PRICE, txHash: "a" });
  appendEntry(list, { ts: "2026-12-17T10:01:00.000Z", type: "blocked", url: URL_OK, amountUnits: PRICE, reason: "budget" });
  appendEntry(list, { ts: "2026-12-17T10:02:00.000Z", type: "receipt", url: URL_OK, amountUnits: PRICE, txHash: "b" });
  return list;
}

test("chain verifies and links to genesis", () => {
  const list = entries();
  assert.equal(list[0].prevHash, "0".repeat(64));
  assert.equal(list[1].prevHash, list[0].hash);
  const v = verifyChain(list);
  assert.equal(v.ok, true);
  assert.equal(v.head, list[2].hash);
});

test("tampering, deletion and reordering are detected", () => {
  const tampered = entries();
  tampered[0].amountUnits = 1;
  assert.equal(verifyChain(tampered).ok, false);

  const deleted = entries();
  deleted.splice(1, 1);
  assert.equal(verifyChain(deleted).ok, false);

  const reordered = entries();
  [reordered[1], reordered[2]] = [reordered[2], reordered[1]];
  assert.equal(verifyChain(reordered).ok, false);
});

test("merkle root is deterministic and content-sensitive", () => {
  const list = entries();
  const root = dailyRoot(list, "2026-12-17");
  assert.equal(root.count, 3);
  assert.equal(root.root, merkleRoot(list.map((e) => e.hash)));
  assert.equal(dailyRoot(list, "2026-12-18"), null);
  const other = entries();
  other[2].txHash = "c";
  // Recompute hashes the way an attacker who re-chains would have to.
  const rechained = [];
  for (const e of other) {
    const { seq, prevHash, hash, ...payload } = e;
    appendEntry(rechained, payload);
  }
  assert.notEqual(dailyRoot(rechained, "2026-12-17").root, root.root);
});

test("anchor root stays valid when more entries land the same day", () => {
  const list = entries();
  const anchorRoot = dailyRoot(list, "2026-12-17", 1).root;
  const state = {
    ledger: list,
    anchors: [{ date: "2026-12-17", root: anchorRoot, throughSeq: 1, txHash: "anchor-tx", network: "stellar:testnet" }],
  };
  const report = verifyLedgerState(state);
  assert.equal(report.ok, true);
  assert.equal(report.anchors[0].entriesAnchored, 2);
});

test("guardian writes receipts and blocked attempts to the ledger", () => {
  const g = new SpendGuardian({ dailyBudgetUsdc: 0.01, allowlist: ["localhost:3001"] });
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
  g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: "tx1", network: "stellar:testnet", protocol: "x402" });
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, false); // budget gone
  assert.equal(g.check({ url: "https://evil.example.com/", amountUnits: PRICE }).allowed, false);
  const types = g.state.ledger.map((e) => e.type);
  assert.deepEqual(types, ["receipt", "blocked", "blocked"]);
  assert.equal(verifyChain(g.state.ledger).ok, true);
  const summary = g.summary();
  assert.equal(summary.ledger.entries, 3);
  assert.equal(summary.ledger.todayRoot, dailyRoot(g.state.ledger, summary.date).root);
});
