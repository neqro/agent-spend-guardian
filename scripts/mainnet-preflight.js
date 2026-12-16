#!/usr/bin/env node
// Read-only mainnet preflight: verifies everything needed for ONE real
// $0.01 settle and prints exactly what the human still has to fund/do.
// Sends no transaction, signs nothing, moves no money.
//
// Usage:  cp .env.mainnet.example .env   # fill addresses + mainnet OZ key
//         npm run mainnet:preflight
import "dotenv/config";
import { fileURLToPath } from "node:url";

export const MAINNET = {
  network: "stellar:pubnet",
  facilitatorUrl: "https://channels.openzeppelin.com/x402",
  facilitatorKeyUrl: "https://channels.openzeppelin.com/gen",
  rpcUrl: "https://mainnet.sorobanrpc.com",
  horizonUrl: "https://horizon.stellar.org",
  usdcIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  usdcSac: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
  priceUsdc: 0.01,
  // Per new account: 1.0 XLM account reserve + 0.5 XLM USDC-trustline
  // reserve = 1.5 XLM minimum (locked, not spent). 2 XLM recommended.
  minXlmPerAccount: 1.5,
  recommendedXlmPerAccount: 2,
};

export function evaluateAccount(label, data, { needUsdc = 0 } = {}) {
  if (!data) return { label, ok: false, problems: ["account not found on mainnet (not created/funded yet)"], xlm: 0, usdc: 0 };
  const xlm = Number(data.balances?.find((b) => b.asset_type === "native")?.balance ?? 0);
  const usdcLine = data.balances?.find((b) => b.asset_code === "USDC" && b.asset_issuer === MAINNET.usdcIssuer);
  const usdc = Number(usdcLine?.balance ?? 0);
  const problems = [];
  if (!usdcLine) problems.push("no USDC trustline (add trustline to Circle USDC issuer first)");
  if (xlm < MAINNET.minXlmPerAccount) problems.push(`XLM ${xlm} < ${MAINNET.minXlmPerAccount} reserve minimum`);
  if (usdc < needUsdc) problems.push(`USDC ${usdc} < ${needUsdc} needed`);
  return { label, ok: problems.length === 0, problems, xlm, usdc };
}

export function evaluateEnv(env) {
  const problems = [];
  if ((env.NETWORK ?? "") !== MAINNET.network) problems.push(`NETWORK must be ${MAINNET.network} (got ${env.NETWORK ?? "unset"})`);
  const fac = env.FACILITATOR_URL ?? MAINNET.facilitatorUrl;
  if (fac.includes("testnet")) problems.push(`FACILITATOR_URL points at testnet; mainnet is ${MAINNET.facilitatorUrl}`);
  if (!env.FACILITATOR_API_KEY) problems.push(`FACILITATOR_API_KEY missing — generate a MAINNET key (GitHub OAuth) at ${MAINNET.facilitatorKeyUrl}; the testnet key will not work`);
  if (!env.BUYER_ADDRESS) problems.push("BUYER_ADDRESS missing");
  if (!env.SELLER_ADDRESS) problems.push("SELLER_ADDRESS missing");
  if (env.BUYER_ADDRESS && env.BUYER_ADDRESS === env.SELLER_ADDRESS) problems.push("buyer and seller must be different accounts");
  return problems;
}

async function loadAccount(address) {
  const res = await fetch(`${MAINNET.horizonUrl}/accounts/${address}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Horizon ${res.status} for ${address}`);
  return res.json();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  console.log("Agent Spend Guardian — mainnet preflight (read-only, nothing is sent)\n");
  const envProblems = evaluateEnv(env);
  for (const p of envProblems) console.log(`✗ env: ${p}`);
  if (!envProblems.length) console.log("✓ env: network, facilitator, addresses look mainnet-ready");

  let accountsOk = true;
  for (const [label, addr, need] of [
    ["buyer", env.BUYER_ADDRESS, MAINNET.priceUsdc],
    ["seller", env.SELLER_ADDRESS, 0],
  ]) {
    if (!addr) { accountsOk = false; continue; }
    const r = evaluateAccount(label, await loadAccount(addr), { needUsdc: need });
    console.log(`${r.ok ? "✓" : "✗"} ${label} ${addr}: ${r.xlm} XLM, ${r.usdc} USDC${r.problems.length ? ` — ${r.problems.join("; ")}` : ""}`);
    accountsOk &&= r.ok;
  }

  console.log(`
Exact human steps for one real settle (money moves only by you):
  1. Generate a mainnet facilitator key: ${MAINNET.facilitatorKeyUrl} (GitHub OAuth)
  2. Fund buyer  ${env.BUYER_ADDRESS ?? "<BUYER_ADDRESS>"}: ${MAINNET.recommendedXlmPerAccount} XLM (reserve) + 0.05 USDC (5 calls; 0.01 = single call)
  3. Fund seller ${env.SELLER_ADDRESS ?? "<SELLER_ADDRESS>"}: ${MAINNET.recommendedXlmPerAccount} XLM (reserve), add USDC trustline on both
     Minimum if both accounts are new: 3 XLM total reserves + 0.01 USDC.
     XLM is locked as reserve, not spent; x402 fees are sponsored by the facilitator.
  4. cp .env.mainnet.example .env  (fill in, never commit .env)
  5. npm run mainnet:preflight     (this check, all ✓)
  6. npm start                     (seller, mainnet config)
  7. npm run buyer -- --calls 1    (one real $0.01 settle through the guardian)
`);
  process.exit(envProblems.length || !accountsOk ? 1 : 0);
}
