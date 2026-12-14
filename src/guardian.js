// SpendGuardian: the policy layer between an AI agent and its wallet.
//
// The agent never holds an unbounded key. Before any x402/MPP payment is
// signed, the guardian checks three things:
//   1. Is this endpoint on the allowlist?
//   2. Does today's spending + this price stay within the daily budget
//      (and within that endpoint's own sub-budget, if one is set)?
//   3. Is a single payment above the approval threshold explicitly approved?
//   4. (After settlement) record a receipt with the on-chain tx hash.
//
// Amounts are handled as integer units of 1e-7 USDC (Stellar USDC has
// 7 decimals) so budget math never drifts on floats.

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
   * @param {() => Date} [opts.now]        Clock, injectable for tests
   * @param {object} [opts.state]          Restored state {date, spentUnits, spentByEndpoint, receipts, blocked}
   */
  constructor({ dailyBudgetUsdc, allowlist, endpointBudgets = {}, approvalThresholdUsdc = null, now = () => new Date(), state = null }) {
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
    this.now = now;
    this.state = state ?? { date: this.today(), spentUnits: 0, spentByEndpoint: {}, receipts: [], blocked: [] };
    this.state.spentByEndpoint ??= {};
    this.rollDayIfNeeded();
  }

  today() {
    return this.now().toISOString().slice(0, 10);
  }

  rollDayIfNeeded() {
    const today = this.today();
    if (this.state.date !== today) {
      this.state = { date: today, spentUnits: 0, spentByEndpoint: {}, receipts: this.state.receipts, blocked: this.state.blocked };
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

  /**
   * Decide whether a payment may be signed. Pure check, no side effects
   * except logging the block when denied.
   * @returns {{allowed: boolean, reason: string, remainingUnits: number}}
   */
  check({ url, amountUnits, approved = false }) {
    this.rollDayIfNeeded();
    const epKey = this.endpointKey(url);
    let decision;
    if (!this.isAllowed(url)) {
      decision = { allowed: false, reason: `endpoint not on allowlist: ${hostOf(url) ?? url}` };
    } else if (amountUnits <= 0) {
      decision = { allowed: false, reason: "non-positive amount" };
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
      this.state.blocked.push({ ts: this.now().toISOString(), url, amountUnits, reason: decision.reason });
    }
    return { ...decision, remainingUnits: this.remainingUnits() };
  }

  /** Record a settled payment. Call only after on-chain settlement succeeds. */
  recordReceipt({ url, amountUnits, txHash, network }) {
    this.rollDayIfNeeded();
    this.state.spentUnits += amountUnits;
    const epKey = this.endpointKey(url);
    if (epKey !== null) {
      this.state.spentByEndpoint[epKey] = this.endpointSpentUnits(epKey) + amountUnits;
    }
    const receipt = {
      ts: this.now().toISOString(),
      url,
      amountUsdc: unitsToUsdc(amountUnits),
      txHash: txHash ?? null,
      explorer: txHash ? `https://stellar.expert/explorer/${network === "stellar:pubnet" ? "public" : "testnet"}/tx/${txHash}` : null,
    };
    this.state.receipts.push(receipt);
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
      receipts: this.state.receipts,
      blocked: this.state.blocked,
    };
  }
}
