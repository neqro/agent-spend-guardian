import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, handleRequest } from "../src/mcp-server.js";

function ctx(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "guardian-mcp-"));
  return createContext({
    DAILY_BUDGET_USDC: "0.05",
    ALLOWLIST: "localhost:3001",
    APPROVAL_THRESHOLD_USDC: "0.02",
    GUARDIAN_STATE: join(dir, "state.json"),
    ...extra,
  });
}
const call = async (c, name, args) => {
  const res = await handleRequest(c, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return JSON.parse(res.result.content[0].text);
};

test("MCP initialize + tools/list exposes the four guardian tools", async () => {
  const c = ctx();
  const init = await handleRequest(c, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(init.result.serverInfo.name, "agent-spend-guardian");
  const list = await handleRequest(c, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["guardian_check", "guardian_summary", "guardian_verify_ledger", "guardian_pay"]);
});

test("guardian_check enforces allowlist and approval threshold", async () => {
  const c = ctx();
  const ok = await call(c, "guardian_check", { url: "http://localhost:3001/api/premium-signal", amountUsdc: 0.01 });
  assert.equal(ok.allowed, true);
  const evil = await call(c, "guardian_check", { url: "https://evil.example.com/api", amountUsdc: 0.01 });
  assert.equal(evil.allowed, false);
  assert.match(evil.reason, /allowlist/);
  const big = await call(c, "guardian_check", { url: "http://localhost:3001/api/premium-signal", amountUsdc: 0.03 });
  assert.equal(big.allowed, false);
  assert.equal(big.requiresApproval, true);
  const approved = await call(c, "guardian_check", { url: "http://localhost:3001/api/premium-signal", amountUsdc: 0.03, approved: true });
  assert.equal(approved.allowed, true);
});

test("guardian_summary reports budget without leaking secrets", async () => {
  const c = ctx({ BUYER_SECRET: "SSECRETNEVERLEAK" });
  const s = await call(c, "guardian_summary", {});
  assert.equal(s.budgetUsdc, "0.05");
  assert.equal(s.remainingUsdc, "0.05");
  assert.ok(!JSON.stringify(s).includes("SSECRETNEVERLEAK"));
});

test("guardian_pay delegates to the buyer with protocol/approve flags", async () => {
  const seen = [];
  const c = ctx();
  c.runner = async (args) => { seen.push(args); return { ok: true, output: "call 1: settled 0.01 USDC" }; };
  const res = await handleRequest(c, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "guardian_pay", arguments: { protocol: "mpp", approved: true } } });
  assert.match(res.result.content[0].text, /settled/);
  assert.deepEqual(seen[0], ["--calls", "1", "--protocol", "mpp", "--approve"]);
});

test("MCP server speaks newline JSON-RPC over stdio", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guardian-mcp-stdio-"));
  const child = spawn(process.execPath, ["src/mcp-server.js"], {
    env: { ...process.env, GUARDIAN_STATE: join(dir, "state.json"), ALLOWLIST: "localhost:3001" },
  });
  const lines = [];
  child.stdout.on("data", (d) => lines.push(...d.toString().split("\n").filter(Boolean)));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  await new Promise((r) => setTimeout(r, 800));
  child.kill();
  const msgs = lines.map((l) => JSON.parse(l));
  assert.equal(msgs.find((m) => m.id === 1).result.serverInfo.name, "agent-spend-guardian");
  assert.equal(msgs.find((m) => m.id === 2).result.tools.length, 4);
});
