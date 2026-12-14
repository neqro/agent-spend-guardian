import { test } from "node:test";
import assert from "node:assert/strict";
import { SpendGuardian, usdcToUnits } from "../src/guardian.js";

const PRICE = usdcToUnits(0.01);
const URL_OK = "http://localhost:3001/api/premium-signal";

function guardian(now) {
  return new SpendGuardian({
    dailyBudgetUsdc: 0.05,
    allowlist: ["localhost:3001"],
    now,
  });
}

test("allows calls within budget, blocks the one that crosses it", () => {
  const g = guardian();
  for (let i = 0; i < 5; i++) {
    assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
    g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: `tx${i}`, network: "stellar:testnet" });
  }
  const sixth = g.check({ url: URL_OK, amountUnits: PRICE });
  assert.equal(sixth.allowed, false);
  assert.match(sixth.reason, /daily budget exceeded/);
  assert.equal(g.summary().spentUsdc, "0.05");
  assert.equal(g.summary().remainingUsdc, "0.0");
  assert.equal(g.summary().blocked.length, 1);
});

test("blocks endpoints that are not on the allowlist", () => {
  const g = guardian();
  const d = g.check({ url: "https://evil.example.com/api", amountUnits: PRICE });
  assert.equal(d.allowed, false);
  assert.match(d.reason, /allowlist/);
});

test("budget resets on a new day, receipts are kept", () => {
  let day = new Date("2026-12-14T10:00:00Z");
  const g = guardian(() => day);
  for (let i = 0; i < 5; i++) {
    g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: `tx${i}`, network: "stellar:testnet" });
  }
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, false);
  day = new Date("2026-12-15T00:01:00Z");
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
  assert.equal(g.summary().receipts.length, 5);
  assert.equal(g.summary().spentUsdc, "0.0");
});

test("receipt carries an explorer link", () => {
  const g = guardian();
  const r = g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: "abc123", network: "stellar:testnet" });
  assert.equal(r.explorer, "https://stellar.expert/explorer/testnet/tx/abc123");
  assert.equal(r.amountUsdc, "0.01");
});
