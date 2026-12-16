import { test } from "node:test";
import assert from "node:assert/strict";
import { ProtocolHealth, rankRoutes, routeWithFailover } from "../src/router.js";
import { usdcToUnits } from "../src/guardian.js";

const X402 = { protocol: "x402", url: "http://localhost:3001/api/premium-signal", amountUnits: usdcToUnits(0.01) };
const MPP = { protocol: "mpp", url: "http://localhost:3001/api/premium-signal-mpp", amountUnits: usdcToUnits(0.01) };

test("cheapest healthy route wins, even across protocols", () => {
  const ranked = rankRoutes([{ ...X402, amountUnits: usdcToUnits(0.012) }, MPP], new ProtocolHealth());
  assert.equal(ranked[0].protocol, "mpp");
});

test("price tie breaks on failure rate, then latency", () => {
  const health = new ProtocolHealth();
  health.record("x402", X402.url, false);
  health.record("x402", X402.url, true);
  assert.equal(rankRoutes([X402, MPP], health)[0].protocol, "mpp");

  const h2 = new ProtocolHealth();
  assert.equal(
    rankRoutes([{ ...X402, latencyMs: 900 }, { ...MPP, latencyMs: 120 }], h2)[0].protocol,
    "mpp",
  );
});

test("route in cooldown is skipped while a healthy one exists, used when all are down", () => {
  let now = new Date("2026-12-17T00:00:00Z");
  const health = new ProtocolHealth({}, { failureThreshold: 2, cooldownMs: 60_000, now: () => now });
  health.record("x402", X402.url, false);
  health.record("x402", X402.url, false);
  assert.equal(health.isHealthy("x402", X402.url), false);
  // Cheaper but cooling down: still skipped.
  const ranked = rankRoutes([{ ...X402, amountUnits: usdcToUnits(0.005) }, MPP], health);
  assert.deepEqual(ranked.map((r) => r.protocol), ["mpp"]);
  // Both cooling down: degraded mode keeps routes instead of refusing.
  health.record("mpp", MPP.url, false);
  health.record("mpp", MPP.url, false);
  assert.equal(rankRoutes([X402, MPP], health).length, 2);
  // Cooldown expires.
  now = new Date(now.getTime() + 61_000);
  assert.equal(health.isHealthy("x402", X402.url), true);
});

test("failover: pre-settlement failure moves to the next protocol", async () => {
  const health = new ProtocolHealth();
  const tried = [];
  const { route, attempts } = await routeWithFailover([X402, MPP], health, async (r) => {
    tried.push(r.protocol);
    return r.protocol === "x402" ? { ok: false, settled: false, error: "facilitator 503" } : { ok: true, settled: true };
  });
  assert.deepEqual(tried, ["x402", "mpp"]);
  assert.equal(route.protocol, "mpp");
  assert.equal(attempts.length, 2);
  assert.equal(health.stats("x402", X402.url).failures, 1);
  assert.equal(health.stats("mpp", MPP.url).successes, 1);
});

test("no failover after settlement (double-pay guard)", async () => {
  const health = new ProtocolHealth();
  let calls = 0;
  const { route, result } = await routeWithFailover([X402, MPP], health, async () => {
    calls++;
    return { ok: false, settled: true, error: "paid but response lost" };
  });
  assert.equal(calls, 1);
  assert.equal(route.protocol, "x402");
  assert.equal(result.settled, true);
});

test("no failover and no health penalty on guardian block", async () => {
  const health = new ProtocolHealth();
  let calls = 0;
  const { result } = await routeWithFailover([X402, MPP], health, async () => {
    calls++;
    return { ok: false, blocked: true, reason: "daily budget exceeded" };
  });
  assert.equal(calls, 1);
  assert.equal(result.blocked, true);
  assert.equal(health.stats("x402", X402.url).failures, 0);
});

test("thrown attempt errors fail over and count against health", async () => {
  const health = new ProtocolHealth();
  const { route } = await routeWithFailover([X402, MPP], health, async (r) => {
    if (r.protocol === "x402") throw new Error("ECONNREFUSED");
    return { ok: true, settled: true };
  });
  assert.equal(route.protocol, "mpp");
  assert.equal(health.stats("x402", X402.url).consecutiveFailures, 1);
});
