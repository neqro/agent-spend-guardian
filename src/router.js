// Protocol router: when the same resource is sold over both x402 and MPP,
// the guardian — not the human — picks which protocol pays.
//
// Candidates are probed first (402 challenge = price quote, no signature),
// then ranked: healthy routes first, cheapest price wins, ties break on
// observed failure rate, then probe latency. If the chosen route fails
// before settlement (facilitator down, RPC error, ...), the router fails
// over to the next route. It never fails over after settlement (that would
// double-pay) and never after a guardian block (a policy decision is not a
// protocol failure, and the other protocol shares the same budget anyway).

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Per route (protocol + host) health memory, persisted in guardian state.
 * After `failureThreshold` consecutive failures a route cools down for
 * `cooldownMs` and is skipped while a healthy alternative exists.
 */
export class ProtocolHealth {
  constructor(state = {}, { failureThreshold = 3, cooldownMs = 60_000, now = () => new Date() } = {}) {
    this.state = state ?? {};
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
  }

  key(protocol, url) {
    return `${protocol}@${hostOf(url)}`;
  }

  stats(protocol, url) {
    return (
      this.state[this.key(protocol, url)] ?? {
        successes: 0,
        failures: 0,
        consecutiveFailures: 0,
        lastLatencyMs: null,
        cooldownUntil: null,
      }
    );
  }

  isHealthy(protocol, url) {
    const s = this.stats(protocol, url);
    return !s.cooldownUntil || this.now().getTime() >= s.cooldownUntil;
  }

  failureRate(protocol, url) {
    const s = this.stats(protocol, url);
    const total = s.successes + s.failures;
    return total === 0 ? 0 : s.failures / total;
  }

  record(protocol, url, ok, latencyMs = null) {
    const key = this.key(protocol, url);
    const s = { ...this.stats(protocol, url) };
    if (ok) {
      s.successes += 1;
      s.consecutiveFailures = 0;
      s.cooldownUntil = null;
    } else {
      s.failures += 1;
      s.consecutiveFailures += 1;
      if (s.consecutiveFailures >= this.failureThreshold) {
        s.cooldownUntil = this.now().getTime() + this.cooldownMs;
      }
    }
    if (latencyMs != null) s.lastLatencyMs = Math.round(latencyMs);
    this.state[key] = s;
    return s;
  }
}

/**
 * Rank probed candidates. Each candidate:
 * {protocol, url, amountUnits, latencyMs?}. Unhealthy routes are dropped
 * while a healthy one exists; if every route is cooling down they are all
 * kept (degraded mode) rather than refusing to pay at all.
 * @returns ranked candidates with {healthy, failureRate} attached
 */
export function rankRoutes(candidates, health = new ProtocolHealth()) {
  const enriched = candidates.map((c) => ({
    ...c,
    healthy: health.isHealthy(c.protocol, c.url),
    failureRate: health.failureRate(c.protocol, c.url),
    latencyMs: c.latencyMs ?? health.stats(c.protocol, c.url).lastLatencyMs ?? Infinity,
  }));
  const healthy = enriched.filter((c) => c.healthy);
  const pool = healthy.length > 0 ? healthy : enriched;
  return pool.sort(
    (a, b) =>
      a.amountUnits - b.amountUnits ||
      a.failureRate - b.failureRate ||
      a.latencyMs - b.latencyMs ||
      (a.protocol === b.protocol ? 0 : a.protocol === "x402" ? -1 : 1),
  );
}

/**
 * Try routes in ranked order until one settles.
 * attempt(route) must resolve to {ok, settled?, blocked?, ...}:
 *  - ok: settled and resource received -> done
 *  - settled but not ok: money moved, never fail over (double-pay risk)
 *  - blocked: guardian policy decision, never fail over, no health penalty
 *  - otherwise: pre-settlement failure -> health penalty + next route
 * @returns {{route: object|null, result: object|null, attempts: object[]}}
 */
export async function routeWithFailover(candidates, health, attempt) {
  const attempts = [];
  for (const route of rankRoutes(candidates, health)) {
    const started = Date.now();
    let result;
    try {
      result = await attempt(route);
    } catch (e) {
      result = { ok: false, settled: false, error: String(e?.message ?? e) };
    }
    const latencyMs = Date.now() - started;
    attempts.push({ protocol: route.protocol, url: route.url, amountUnits: route.amountUnits, ok: !!result.ok, blocked: !!result.blocked, settled: !!result.settled });
    if (result.ok) {
      health.record(route.protocol, route.url, true, latencyMs);
      return { route, result, attempts };
    }
    if (result.blocked || result.settled) {
      return { route, result, attempts };
    }
    health.record(route.protocol, route.url, false, latencyMs);
  }
  return { route: null, result: null, attempts };
}
