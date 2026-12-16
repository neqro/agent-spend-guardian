// SpendGuardian: the policy layer between an AI agent and its wallet.
//
// The agent never holds an unbounded key. Before any x402/MPP payment is
// signed, the guardian checks three things:
//   1. Is this endpoint on the allowlist?
//   2. Does today's spending + this price stay within the daily budget
//      (and within that endpoint's own sub-budget, if one is set)?
//   3. Is a single payment above the approval threshold explicitly approved?
//   4. Does it look anomalous (price spike vs this endpoint's history,
//      spending velocity, first-seen endpoint/payee)? An anomaly trips a
//      circuit breaker: spending freezes until a human approves.
//   5. (After settlement) record a receipt with the on-chain tx hash.
//
// Amounts are handled as integer units of 1e-7 USDC (Stellar USDC has
// 7 decimals) so budget math never drifts on floats.

import { appendEntry, dailyRoot } from "./ledger.js";

export const UNITS_PER_USDC = 10_000_000;

export function usdcToUnits(usdc) {
  return Math.round(Number(usdc) * UNITS_PER_USDC);
}

export function unitsToUsdc(units) {
  return (units / UNITS_PER_USDC).toFixed(7).replace(/0+$/, "").replace(/\.$/, ".0");
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

export class SpendGuardian {
  /**
   * @param {object} opts
   * @param {number} opts.dailyBudgetUsdc  Hard daily cap, e.g. 0.05
   * @param {string[]} opts.allowlist      Allowed hosts ("api.example.com")
   *                                       or URL prefixes ("https://api.example.com/v1/")
   * @param {Object<string, number>} [opts.endpointBudgets]
   *                                       Per-endpoint daily sub-budgets in USDC,
   *                                       keyed by host or URL prefix (same matching
   *                                       as the allowlist). An endpoint cap can only
   *                                       tighten the global daily budget, never loosen it.
   * @param {number} [opts.approvalThresholdUsdc]
   *                                       Single payments strictly above this amount are
   *                                       blocked unless check() gets approved: true.
   * @param {object} [opts.anomaly]        Circuit-breaker config (opt-in):
   *   {priceSpikeFactor, priceSpikeMinSamples=3, velocityMaxUsdc,
   *    velocityWindowMinutes=60, quarantineNewEndpoints, quarantineNewPayees}
   * @param {() => Date} [opts.now]        Clock, injectable for tests
   * @param {object} [opts.state]          Restored state {date, spentUnits, spentByEndpoint, receipts, blocked}
   */
  constructor({ dailyBudgetUsdc, allowlist, endpointBudgets = {}, approvalThresholdUsdc = null, anomaly = null, now = () => new Date(), state = null }) {
    if (!(dailyBudgetUsdc > 0)) throw new Error("dailyBudgetUsdc must be positive");
    this.budgetUnits = usdcToUnits(dailyBudgetUsdc);
    this.allowlist = allowlist ?? [];
    this.endpointBudgetUnits = Object.fromEntries(
      Object.entries(endpointBudgets ?? {}).map(([k, v]) => {
        if (!(v > 0)) throw new Error(`endpoint budget for ${k} must be positive`);
        return [k, usdcToUnits(v)];
      }),
    );
    this.approvalThresholdUnits =
      approvalThresholdUsdc == null ? null : usdcToUnits(approvalThresholdUsdc);
    this.anomaly = anomaly
      ? {
          priceSpikeFactor: anomaly.priceSpikeFactor ?? null,
          priceSpikeMinSamples: anomaly.priceSpikeMinSamples ?? 3,
          velocityMaxUnits: anomaly.velocityMaxUsdc ? usdcToUnits(anomaly.velocityMaxUsdc) : null,
          velocityWindowMs: (anomaly.velocityWindowMinutes ?? 60) * 60_000,
          quarantineNewEndpoints: !!anomaly.quarantineNewEndpoints,
          quarantineNewPayees: !!anomaly.quarantineNewPayees,
        }
      : null;
    this.now = now;
    this.state = state ?? { date: this.today(), spentUnits: 0, spentByEndpoint: {}, receipts: [], blocked: [] };
    this.state.spentByEndpoint ??= {};
    this.state.receipts ??= [];
    this.state.blocked ??= [];
    this.state.ledger ??= [];
    this.rollDayIfNeeded();
  }

  today() {
    return this.now().toISOString().slice(0, 10);
  }

  rollDayIfNeeded() {
    const today = this.today();
    if (this.state.date !== today) {
      // Preserve receipts/blocked/ledger/routerHealth/frozen across days;
      // only the daily spend counters reset.
      this.state = { ...this.state, date: today, spentUnits: 0, spentByEndpoint: {} };
    }
  }

  isAllowed(url) {
    const host = hostOf(url);
    return this.allowlist.some((entry) =>
      entry.includes("://") ? url.startsWith(entry) : entry === host,
    );
  }

  /** The endpoint-budget key matching this URL, or null if uncapped. */
  endpointKey(url) {
    const host = hostOf(url);
    // Longest match wins so a URL-prefix cap beats a host-wide cap.
    let best = null;
    for (const key of Object.keys(this.endpointBudgetUnits)) {
      const matches = key.includes("://") ? url.startsWith(key) : key === host;
      if (matches && (best === null || key.length > best.length)) best = key;
    }
    return best;
  }

  endpointSpentUnits(key) {
    return this.state.spentByEndpoint[key] ?? 0;
  }

  remainingUnits() {
    this.rollDayIfNeeded();
    return this.budgetUnits - this.state.spentUnits;
  }


  receiptUnits(r) {
    return r.amountUnits ?? usdcToUnits(r.amountUsdc ?? 0);
  }

  /** Returns {kind, reason} if this payment looks anomalous, else null. */
  detectAnomaly({ url, amountUnits, payee }) {
    const a = this.anomaly;
    if (!a) return null;
    const host = hostOf(url);
    const receipts = this.state.receipts ?? [];
    if (a.quarantineNewEndpoints && !receipts.some((r) => hostOf(r.url) === host)) {
      return { kind: "new-endpoint", reason: `first payment to endpoint ${host} is quarantined` };
    }
    if (a.quarantineNewPayees && payee && !receipts.some((r) => r.payee === payee)) {
      return { kind: "new-payee", reason: `first payment to payee ${payee} is quarantined` };
    }
    if (a.priceSpikeFactor) {
      const history = receipts.filter((r) => hostOf(r.url) === host).map((r) => this.receiptUnits(r)).sort((x, y) => x - y);
      if (history.length >= a.priceSpikeMinSamples) {
        const median = history[Math.floor(history.length / 2)];
        if (amountUnits > median * a.priceSpikeFactor) {
          return {
            kind: "price-spike",
            reason: `price ${unitsToUsdc(amountUnits)} USDC is over ${a.priceSpikeFactor}x the median ${unitsToUsdc(median)} USDC paid to ${host} (${history.length} past payments)`,
          };
        }
      }
    }
    if (a.velocityMaxUnits) {
      const since = this.now().getTime() - a.velocityWindowMs;
      const recent = receipts
        .filter((r) => new Date(r.ts).getTime() >= since)
        .reduce((sum, r) => sum + this.receiptUnits(r), 0);
      if (recent + amountUnits > a.velocityMaxUnits) {
        return {
          kind: "velocity",
          reason: `spending velocity ${unitsToUsdc(recent + amountUnits)} USDC in the last ${Math.round(a.velocityWindowMs / 60000)}m would exceed ${unitsToUsdc(a.velocityMaxUnits)} USDC`,
        };
      }
    }
    return null;
  }

  /**
   * Decide whether a payment may be signed. Pure check, no side effects
   * except logging the block when denied.
   * @returns {{allowed: boolean, reason: string, remainingUnits: number}}
   */
  check({ url, amountUnits, approved = false, payee = null, protocol = null }) {
    this.rollDayIfNeeded();
    if (approved && this.state.frozen) this.state.frozen = null; // human reviewed
    const epKey = this.endpointKey(url);
    let decision;
    if (!this.isAllowed(url)) {
      decision = { allowed: false, reason: `endpoint not on allowlist: ${hostOf(url) ?? url}` };
    } else if (amountUnits <= 0) {
      decision = { allowed: false, reason: "non-positive amount" };
    } else if (this.state.frozen && !approved) {
      decision = {
        allowed: false,
        requiresApproval: true,
        anomaly: this.state.frozen.kind,
        reason: `guardian frozen by anomaly circuit breaker (${this.state.frozen.kind}: ${this.state.frozen.reason}) — human approval required (--approve)`,
      };
    } else if (!approved && (decision = this.anomalyDecision({ url, amountUnits, payee }))) {
      // anomalyDecision sets the freeze; decision already built
    } else if (
      this.approvalThresholdUnits !== null &&
      amountUnits > this.approvalThresholdUnits &&
      !approved
    ) {
      decision = {
        allowed: false,
        requiresApproval: true,
        reason: `approval required: price ${unitsToUsdc(amountUnits)} > approval threshold ${unitsToUsdc(this.approvalThresholdUnits)} USDC (re-run with --approve)`,
      };
    } else if (
      epKey !== null &&
      this.endpointSpentUnits(epKey) + amountUnits > this.endpointBudgetUnits[epKey]
    ) {
      decision = {
        allowed: false,
        reason: `endpoint budget exceeded for ${epKey}: spent ${unitsToUsdc(this.endpointSpentUnits(epKey))} + price ${unitsToUsdc(amountUnits)} > endpoint budget ${unitsToUsdc(this.endpointBudgetUnits[epKey])} USDC`,
      };
    } else if (this.state.spentUnits + amountUnits > this.budgetUnits) {
      decision = {
        allowed: false,
        reason: `daily budget exceeded: spent ${unitsToUsdc(this.state.spentUnits)} + price ${unitsToUsdc(amountUnits)} > budget ${unitsToUsdc(this.budgetUnits)} USDC`,
      };
    } else {
      decision = { allowed: true, reason: "within budget and allowlist" };
    }
    if (!decision.allowed) {
      const blocked = { ts: this.now().toISOString(), url, amountUnits, payee, protocol, anomaly: decision.anomaly ?? null, reason: decision.reason };
      this.state.blocked.push(blocked);
      appendEntry(this.state.ledger, { ...blocked, type: "blocked" });
    }
    return { ...decision, remainingUnits: this.remainingUnits() };
  }

  /** Trip the circuit breaker if anomalous; returns the block decision or null. */
  anomalyDecision({ url, amountUnits, payee }) {
    const hit = this.detectAnomaly({ url, amountUnits, payee });
    if (!hit) return null;
    this.state.frozen = { ts: this.now().toISOString(), kind: hit.kind, reason: hit.reason };
    return {
      allowed: false,
      requiresApproval: true,
      anomaly: hit.kind,
      reason: `anomaly circuit breaker (${hit.kind}): ${hit.reason} — spending frozen until human approval (--approve)`,
    };
  }

  /** Record a settled payment. Call only after on-chain settlement succeeds. */
  recordReceipt({ url, amountUnits, txHash, network, payee = null, protocol = null }) {
    this.rollDayIfNeeded();
    this.state.spentUnits += amountUnits;
    const epKey = this.endpointKey(url);
    if (epKey !== null) {
      this.state.spentByEndpoint[epKey] = this.endpointSpentUnits(epKey) + amountUnits;
    }
    const receipt = {
      ts: this.now().toISOString(),
      url,
      amountUnits,
      amountUsdc: unitsToUsdc(amountUnits),
      payee,
      protocol,
      txHash: txHash ?? null,
      explorer: txHash ? `https://stellar.expert/explorer/${network === "stellar:pubnet" ? "public" : "testnet"}/tx/${txHash}` : null,
    };
    this.state.receipts.push(receipt);
    appendEntry(this.state.ledger, {
      ts: receipt.ts, type: "receipt", url, amountUnits, payee, protocol,
      txHash: receipt.txHash, network: network ?? null,
    });
    return receipt;
  }

  summary() {
    this.rollDayIfNeeded();
    return {
      date: this.state.date,
      budgetUsdc: unitsToUsdc(this.budgetUnits),
      spentUsdc: unitsToUsdc(this.state.spentUnits),
      remainingUsdc: unitsToUsdc(this.remainingUnits()),
      allowlist: this.allowlist,
      endpointBudgets: Object.fromEntries(
        Object.entries(this.endpointBudgetUnits).map(([k, v]) => [
          k,
          { budgetUsdc: unitsToUsdc(v), spentUsdc: unitsToUsdc(this.endpointSpentUnits(k)) },
        ]),
      ),
      approvalThresholdUsdc:
        this.approvalThresholdUnits === null ? null : unitsToUsdc(this.approvalThresholdUnits),
      anomaly: this.anomaly
        ? {
            priceSpikeFactor: this.anomaly.priceSpikeFactor,
            velocityMaxUsdc: this.anomaly.velocityMaxUnits ? unitsToUsdc(this.anomaly.velocityMaxUnits) : null,
            velocityWindowMinutes: Math.round(this.anomaly.velocityWindowMs / 60000),
            quarantineNewEndpoints: this.anomaly.quarantineNewEndpoints,
            quarantineNewPayees: this.anomaly.quarantineNewPayees,
          }
        : null,
      frozen: this.state.frozen ?? null,
      ledger: {
        entries: this.state.ledger.length,
        head: this.state.ledger[this.state.ledger.length - 1]?.hash ?? null,
        todayRoot: dailyRoot(this.state.ledger, this.state.date)?.root ?? null,
        anchors: this.state.anchors ?? [],
      },
      receipts: this.state.receipts,
      blocked: this.state.blocked,
    };
  }
}
