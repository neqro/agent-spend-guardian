import { test } from "node:test";
import assert from "node:assert/strict";
import { SpendGuardian, usdcToUnits } from "../src/guardian.js";

const PRICE = usdcToUnits(0.01);
const URL_OK = "http://localhost:3001/api/premium-signal";
const PAYEE = "GA7F6DCFI477QVYRBEHJUVWF4FL6YSOYUGN47AUI7H4O2Z6KMC2LZAZW";

function guardian(anomaly, now) {
  return new SpendGuardian({ dailyBudgetUsdc: 1, allowlist: ["localhost:3001"], anomaly, now });
}
function settle(g, amountUnits = PRICE, extra = {}) {
  g.recordReceipt({ url: URL_OK, amountUnits, txHash: "tx", network: "stellar:testnet", ...extra });
}

test("price spike trips the breaker, freezes, human approval unfreezes", () => {
  const g = guardian({ priceSpikeFactor: 3 });
  for (let i = 0; i < 3; i++) settle(g);
  const spike = g.check({ url: URL_OK, amountUnits: usdcToUnits(0.05) });
  assert.equal(spike.allowed, false);
  assert.equal(spike.anomaly, "price-spike");
  assert.equal(spike.requiresApproval, true);
  assert.ok(g.summary().frozen);
  // Even a normal price is frozen now.
  const frozen = g.check({ url: URL_OK, amountUnits: PRICE });
  assert.equal(frozen.allowed, false);
  assert.match(frozen.reason, /frozen/);
  // Human approval clears the freeze and the payment goes through.
  assert.equal(g.check({ url: URL_OK, amountUnits: usdcToUnits(0.05), approved: true }).allowed, true);
  assert.equal(g.summary().frozen, null);
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
});

test("price spike needs enough history samples", () => {
  const g = guardian({ priceSpikeFactor: 3, priceSpikeMinSamples: 3 });
  settle(g);
  settle(g);
  assert.equal(g.check({ url: URL_OK, amountUnits: usdcToUnits(0.05) }).allowed, true);
});

test("spending velocity burst trips the breaker", () => {
  let now = new Date("2026-12-17T10:00:00Z");
  const g = guardian({ velocityMaxUsdc: 0.03, velocityWindowMinutes: 60 }, () => now);
  for (let i = 0; i < 3; i++) settle(g);
  const burst = g.check({ url: URL_OK, amountUnits: PRICE });
  assert.equal(burst.allowed, false);
  assert.equal(burst.anomaly, "velocity");
  // An hour later the window has slid past, but the freeze still needs a human.
  now = new Date(now.getTime() + 61 * 60_000);
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, false);
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE, approved: true }).allowed, true);
});

test("first payment to a new endpoint is quarantined until approved", () => {
  const g = guardian({ quarantineNewEndpoints: true });
  const first = g.check({ url: URL_OK, amountUnits: PRICE });
  assert.equal(first.allowed, false);
  assert.equal(first.anomaly, "new-endpoint");
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE, approved: true }).allowed, true);
  settle(g);
  // Known endpoint now: no more quarantine.
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, true);
});

test("first payment to a new payee is quarantined", () => {
  const g = guardian({ quarantineNewPayees: true });
  settle(g, PRICE, { payee: PAYEE });
  const other = g.check({ url: URL_OK, amountUnits: PRICE, payee: "GBEZJQHHIMFIZMVEZ5YU4XXGAZ4SD4G3YZKCTFURII52L6LJEOE6NGZT" });
  assert.equal(other.allowed, false);
  assert.equal(other.anomaly, "new-payee");
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE, payee: PAYEE, approved: true }).allowed, true);
});

test("no anomaly config keeps legacy behaviour", () => {
  const g = guardian(null);
  assert.equal(g.check({ url: URL_OK, amountUnits: usdcToUnits(0.5) }).allowed, true);
  assert.equal(g.summary().anomaly, null);
  assert.equal(g.summary().frozen, null);
});

test("freeze survives day rollover", () => {
  let day = new Date("2026-12-17T10:00:00Z");
  const g = guardian({ quarantineNewEndpoints: true }, () => day);
  assert.equal(g.check({ url: URL_OK, amountUnits: PRICE }).allowed, false);
  day = new Date("2026-12-18T00:01:00Z");
  const d = g.check({ url: URL_OK, amountUnits: PRICE });
  assert.equal(d.allowed, false);
  assert.match(d.reason, /frozen/);
});
