#!/usr/bin/env node
// MCP server wrapper: expose the spend guardian as MCP tools over stdio
// (JSON-RPC 2.0, newline-delimited; MCP protocol 2024-11-05).
//
// Tools:
//   guardian_check   — ask the policy before paying (allowlist/budget/threshold)
//   guardian_summary — today's budget, spent, remaining, receipts, blocked
//   guardian_pay     — pay for one API call through the guardian
//                      (spawns src/buyer.js; the guardian inside the buyer
//                      still decides before anything is signed)
//
// The agent gets tools, not keys: BUYER_SECRET stays in this process's env
// and is never returned by any tool. Policy config comes from the same env
// as the buyer (DAILY_BUDGET_USDC, ALLOWLIST, ENDPOINT_BUDGETS,
// APPROVAL_THRESHOLD_USDC, GUARDIAN_STATE).
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SpendGuardian, usdcToUnits, unitsToUsdc } from "./guardian.js";
import { guardianConfigFromEnv } from "./config.js";
import { loadState, saveState } from "./state.js";
import { verifyLedgerState } from "./ledger.js";

const HERE = dirname(fileURLToPath(import.meta.url));

export const TOOLS = [
  {
    name: "guardian_check",
    description:
      "Check whether a payment may be signed: endpoint allowlist, daily budget, per-endpoint sub-budget and approval threshold. Call this before paying for any API.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Endpoint URL you want to pay" },
        amountUsdc: { type: "number", description: "Price in USDC, e.g. 0.01" },
        approved: { type: "boolean", description: "Human explicitly approved this payment (needed above the approval threshold, on anomaly freeze/quarantine)" },
        payee: { type: "string", description: "Recipient Stellar address, for new-payee quarantine" },
      },
      required: ["url", "amountUsdc"],
    },
  },
  {
    name: "guardian_summary",
    description: "Today's guardian state: budget, spent, remaining, per-endpoint spend, receipts with tx hashes, blocked attempts.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "guardian_verify_ledger",
    description:
      "Verify the hash-chained receipt ledger (settled + blocked attempts): chain integrity, daily Merkle roots, on-chain anchors. Proves what the agent spent and what was blocked.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "guardian_pay",
    description:
      "Pay for one API call over x402 or MPP on Stellar, through the guardian. If the guardian blocks (budget/allowlist/threshold), nothing is signed and the reason is returned.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Paid endpoint URL (defaults to RESOURCE_URL / local demo endpoint)" },
        protocol: { type: "string", enum: ["x402", "mpp", "auto"], description: "Payment protocol (default x402; auto = router picks cheapest healthy of x402/MPP and fails over)" },
        approved: { type: "boolean", description: "Human explicitly approved a payment above the approval threshold" },
      },
    },
  },
];

function textResult(obj, isError = false) {
  return { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }], isError };
}

export function createContext(env = process.env, runner = null) {
  const statePath = env.GUARDIAN_STATE ?? "data/guardian-state.json";
  const guardian = new SpendGuardian({ ...guardianConfigFromEnv(env), state: loadState(statePath) });
  return { env, guardian, statePath, runner };
}

function defaultRunner(ctx, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(HERE, "buyer.js"), ...args], { env: ctx.env, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout}${stderr}`.trim() });
    });
  });
}

export async function callTool(ctx, name, args = {}) {
  if (name === "guardian_check") {
    if (!args.url || !(Number(args.amountUsdc) > 0)) return textResult("url and a positive amountUsdc are required", true);
    const d = ctx.guardian.check({ url: args.url, amountUnits: usdcToUnits(args.amountUsdc), approved: args.approved === true, payee: args.payee ?? null });
    saveState(ctx.statePath, ctx.guardian.state);
    return textResult({ allowed: d.allowed, reason: d.reason, requiresApproval: d.requiresApproval ?? false, anomaly: d.anomaly ?? null, remainingUsdc: unitsToUsdc(d.remainingUnits) });
  }
  if (name === "guardian_summary") return textResult(ctx.guardian.summary());
  if (name === "guardian_verify_ledger") return textResult(verifyLedgerState(ctx.guardian.state));
  if (name === "guardian_pay") {
    const protocol = ["mpp", "auto"].includes(args.protocol) ? args.protocol : "x402";
    const cli = ["--calls", "1", "--protocol", protocol];
    if (args.url) cli.push("--url", String(args.url));
    if (args.approved === true) cli.push("--approve");
    const run = ctx.runner ?? ((a) => defaultRunner(ctx, a));
    const { ok, output } = await run(cli);
    // Buyer process updated the shared state file; reload so summary is fresh.
    const fresh = loadState(ctx.statePath);
    if (fresh) ctx.guardian.state = fresh;
    return textResult(output || (ok ? "done" : "buyer failed with no output"), !ok);
  }
  return textResult(`unknown tool: ${name}`, true);
}

export async function handleRequest(ctx, req) {
  const { id, method, params } = req ?? {};
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  try {
    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "agent-spend-guardian", version: "0.2.0" },
        });
      case "notifications/initialized":
        return null;
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call":
        return reply(await callTool(ctx, params?.name, params?.arguments ?? {}));
      default:
        return id === undefined ? null : fail(-32601, `method not found: ${method}`);
    }
  } catch (e) {
    return id === undefined ? null : fail(-32603, String(e?.message ?? e));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { default: dotenv } = await import("dotenv").catch(() => ({ default: null }));
  dotenv?.config({ quiet: true });
  const ctx = createContext();
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const res = await handleRequest(ctx, req);
    if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
  });
}
