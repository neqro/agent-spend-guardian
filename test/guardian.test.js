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

test("per-endpoint budget blocks before the global budget is reached", () => {
  const g = new SpendGuardian({
    dailyBudgetUsdc: 0.05,
    allowlist: ["localhost:3001"],
    endpointBudgets: { "localhost:3001": 0.02 },
  });
  for (let i = 0; i < 2; i++) {
    assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
    g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: `tx${i}`, network: "stellar:testnet" });
  }
  const third = g.check({ url: URL_OK, amountUnits: PRICE });
  assert.equal(third.allowed, false);
  assert.match(third.reason, /endpoint budget exceeded/);
  // Global budget still has room; the endpoint cap is what cut it off.
  assert.equal(g.summary().remainingUsdc, "0.03");
  assert.equal(g.summary().endpointBudgets["localhost:3001"].spentUsdc, "0.02");
});

test("URL-prefix endpoint cap beats host cap and only caps that path", () => {
  const g = new SpendGuardian({
    dailyBudgetUsdc: 0.05,
    allowlist: ["localhost:3001"],
    endpointBudgets: {
      "localhost:3001": 0.05,
      "http://localhost:3001/api/premium-signal": 0.01,
    },
  });
  g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: "tx0", network: "stellar:testnet" });
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, false);
  // A different path on the same host is under the host cap only.
  assert.equal(
    g.check({ url: "http://localhost:3001/api/other", amountUnits: PRICE }).allowed,
    true,
  );
});

test("payments above the approval threshold need explicit approval", () => {
  const g = new SpendGuardian({
    dailyBudgetUsdc: 0.05,
    allowlist: ["localhost:3001"],
    approvalThresholdUsdc: 0.005,
  });
  const denied = g.check({ url: URL_OK, amountUnits: PRICE });
  assert.equal(denied.allowed, false);
  assert.equal(denied.requiresApproval, true);
  assert.match(denied.reason, /approval required/);
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE, approved: true }).allowed, true);
  // At or below the threshold no approval is needed.
  assert.equal(g.check({ url: URL_OK, amountUnits: usdcToUnits(0.005) }).allowed, true);
});

test("allowlist URL-prefix entries match only under the prefix", () => {
  const g = new SpendGuardian({
    dailyBudgetUsdc: 0.05,
    allowlist: ["https://api.example.com/v1/"],
  });
  assert.equal(g.check({ url: "https://api.example.com/v1/signal", amountUnits: PRICE }).allowed, true);
  assert.equal(g.check({ url: "https://api.example.com/v2/signal", amountUnits: PRICE }).allowed, false);
  assert.equal(g.check({ url: "https://api.example.com.evil.com/v1/signal", amountUnits: PRICE }).allowed, false);
});

test("endpoint spending resets on day rollover, blocked history kept", () => {
  let day = new Date("2026-12-14T10:00:00Z");
  const g = new SpendGuardian({
    dailyBudgetUsdc: 0.05,
    allowlist: ["localhost:3001"],
    endpointBudgets: { "localhost:3001": 0.01 },
    now: () => day,
  });
  g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: "tx0", network: "stellar:testnet" });
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, false);
  day = new Date("2026-12-15T00:01:00Z");
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
  assert.equal(g.summary().endpointBudgets["localhost:3001"].spentUsdc, "0.0");
  assert.equal(g.summary().blocked.length, 1);
});

test("restored pre-upgrade state without spentByEndpoint still works", () => {
  const g = new SpendGuardian({
    dailyBudgetUsdc: 0.05,
    allowlist: ["localhost:3001"],
    endpointBudgets: { "localhost:3001": 0.02 },
    state: { date: new Date().toISOString().slice(0, 10), spentUnits: PRICE, receipts: [], blocked: [] },
  });
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
  g.recordReceipt({ url: URL_OK, amountUnits: PRICE, txHash: "tx0", network: "stellar:testnet" });
  assert.equal(g.summary().spentUsdc, "0.02");
});
