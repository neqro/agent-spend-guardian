// Buyer agent: pays for API calls over x402, but only through the guardian.
//
// Flow per call:
//   1. Ask the endpoint, get 402 + price.
//   2. Guardian check (allowlist + daily budget). Denied -> stop, no signature.
//   3. Sign the payment authorization, retry, facilitator settles on Stellar.
//   4. Record a receipt with the settlement tx hash.
//
// Usage: node src/buyer.js [--calls N] [--url URL] [--protocol x402|mpp|auto] [--approve]
// --protocol auto: probe both endpoints (402 = price quote), let the router
// pick the cheapest healthy protocol, fail over pre-settlement on failure.
// MPP twin URL: --mpp-url / RESOURCE_URL_MPP (default: local demo endpoint,
// or the x402 URL with a trailing "premium-signal" swapped to "-mpp").
// Env: DAILY_BUDGET_USDC, ALLOWLIST, ENDPOINT_BUDGET_USDC (sub-cap for the
// target host), ENDPOINT_BUDGETS (JSON map host/prefix -> USDC),
// APPROVAL_THRESHOLD_USDC (payments above it need --approve).
import "dotenv/config";
import { Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { createEd25519Signer, getNetworkPassphrase } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { SpendGuardian, unitsToUsdc, usdcToUnits } from "./guardian.js";
import { guardianConfigFromEnv } from "./config.js";
import { ProtocolHealth, rankRoutes, routeWithFailover } from "./router.js";
import { loadState, saveState } from "./state.js";
import { createSmartAccountSigner } from "./smart-account.js";
import { payMppFromSmartAccount } from "./mpp-smart.js";

const args = process.argv.slice(2);
const argVal = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const CALLS = Number(argVal("--calls", "1"));
const PROTOCOL = argVal("--protocol", "x402");
const URL_X402 = argVal("--url", process.env.RESOURCE_URL ?? "http://localhost:3001/api/premium-signal");
const URL_MPP = argVal(
  "--mpp-url",
  process.env.RESOURCE_URL_MPP ??
    (URL_X402.endsWith("premium-signal")
      ? `${URL_X402}-mpp`
      : "http://localhost:3001/api/premium-signal-mpp"),
);
const url = PROTOCOL === "mpp" ? URL_MPP : URL_X402;
const NETWORK = process.env.NETWORK ?? "stellar:testnet";
const RPC_URL = process.env.STELLAR_RPC_URL ?? (NETWORK === "stellar:pubnet" ? "https://mainnet.sorobanrpc.com" : "https://soroban-testnet.stellar.org");
const STATE_PATH = process.env.GUARDIAN_STATE ?? "data/guardian-state.json";

if (!process.env.BUYER_SECRET) {
  console.error("BUYER_SECRET missing. Run: npm run setup:testnet");
  process.exit(1);
}

const APPROVED = args.includes("--approve");
const guardian = new SpendGuardian({
  ...guardianConfigFromEnv(process.env, url),
  state: loadState(STATE_PATH),
});
// Router health memory lives in the same state file as the budget.
const health = new ProtocolHealth(guardian.state.routerHealth ?? {});
function persist() {
  guardian.state.routerHealth = health.state;
  saveState(STATE_PATH, guardian.state);
}

// --smart: pay from the OZ smart account; the daily cap is enforced
// on-chain by the spending_limit policy, guardian checks stay as UX layer.
const SMART = args.includes("--smart");
if (SMART && !(process.env.SMART_WALLET && process.env.SMART_VERIFIER && process.env.AGENT_SECRET)) {
  console.error("--smart needs SMART_WALLET, SMART_VERIFIER, AGENT_SECRET. Run: node scripts/deploy-smart-account.js");
  process.exit(1);
}
const signer = SMART
  ? createSmartAccountSigner({ wallet: process.env.SMART_WALLET, verifier: process.env.SMART_VERIFIER, agentSecret: process.env.AGENT_SECRET })
  : createEd25519Signer(process.env.BUYER_SECRET, NETWORK);
const client = new x402Client().register(
  "stellar:*",
  new ExactStellarScheme(signer, { url: RPC_URL }),
);
const httpClient = new x402HTTPClient(client);

async function paidCall(n, url = URL_X402) {
  const firstTry = await fetch(url);
  if (firstTry.status !== 402) {
    console.log(`call ${n}: unexpected status ${firstTry.status} (no payment requested)`);
    return { ok: false, settled: false };
  }
  const paymentRequired = httpClient.getPaymentRequiredResponse((name) =>
    firstTry.headers.get(name),
  );
  const accepted = paymentRequired.accepts?.[0];
  const amountUnits = Number(accepted?.amount ?? 0);

  // The guardian decides before anything is signed.
  const decision = guardian.check({ url, amountUnits, approved: APPROVED, payee: accepted?.payTo ?? null, protocol: "x402" });
  if (!decision.allowed) {
    console.log(`call ${n}: BLOCKED by guardian — ${decision.reason}`);
    persist();
    return { ok: false, settled: false, blocked: true };
  }
  console.log(
    `call ${n}: guardian approved ${unitsToUsdc(amountUnits)} USDC (remaining after: ${unitsToUsdc(decision.remainingUnits - amountUnits)})`,
  );

  let paymentPayload = await client.createPaymentPayload(paymentRequired);

  // Fee workaround from the official Stellar x402 quickstart: clone the tx
  // with fee=1 so the testnet facilitator accepts it.
  const networkPassphrase = getNetworkPassphrase(NETWORK);
  let sorobanData = null;
  let tx = null;
  try {
    tx = new Transaction(paymentPayload.payload.transaction, networkPassphrase);
    const envelope = tx.toEnvelope();
    sorobanData =
      typeof envelope.v1 === "function"
        ? envelope.v1()?.tx()?.ext()?.sorobanData()
        : tx.sorobanData;
  } catch {
    // Older stellar-sdk XDR cannot parse newer credential types; the
    // fee clone is only a facilitator workaround, skip it then.
    sorobanData = null;
  }
  if (sorobanData && !SMART) {
    paymentPayload = {
      ...paymentPayload,
      payload: {
        ...paymentPayload.payload,
        transaction: TransactionBuilder.cloneFrom(tx, {
          fee: "1",
          sorobanData,
          networkPassphrase,
        })
          .build()
          .toXDR(),
      },
    };
  }

  const paidResponse = await fetch(url, {
    headers: httpClient.encodePaymentSignatureHeader(paymentPayload),
  });
  const body = await paidResponse.text();
  if (paidResponse.status !== 200) {
    console.log(`call ${n}: payment failed, status ${paidResponse.status}: ${body.slice(0, 300)}`);
    return { ok: false, settled: false };
  }
  const settle = httpClient.getPaymentSettleResponse((name) => paidResponse.headers.get(name));
  const receipt = guardian.recordReceipt({
    url,
    amountUnits,
    payee: accepted?.payTo ?? null,
    protocol: "x402",
    txHash: settle?.transaction ?? null,
    network: NETWORK,
  });
  persist();
  console.log(`call ${n}: settled ${receipt.amountUsdc} USDC, tx ${receipt.txHash}`);
  console.log(`         ${receipt.explorer}`);
  console.log(`         payload: ${body.slice(0, 160)}`);
  return { ok: true, settled: true };
}

// MPP charge flow: same guardian gate, different payment protocol.
// The price is read from the 402 challenge before anything is signed;
// the tx hash is recovered from the Payment-Receipt header / progress events.
let mppFetch = null;
async function paidCallMpp(n, url = URL_MPP) {
  const probe = await fetch(url);
  if (probe.status !== 402) {
    console.log(`call ${n}: unexpected status ${probe.status} (no payment requested)`);
    return { ok: false, settled: false };
  }
  const challenge = [...probe.headers.values()].join(" ") + (await probe.text());
  const amountMatch = challenge.match(/amount[=": ]+([0-9]*\.?[0-9]+)/i);
  const amountUnits = usdcToUnits(amountMatch ? amountMatch[1] : (process.env.PRICE_USDC ?? "0.01"));

  const payee = challenge.match(/recipient[=": ]+([A-Z2-7]{56})/i)?.[1] ?? null;
  const decision = guardian.check({ url, amountUnits, approved: APPROVED, payee, protocol: "mpp" });
  if (!decision.allowed) {
    console.log(`call ${n}: BLOCKED by guardian — ${decision.reason}`);
    persist();
    return { ok: false, settled: false, blocked: true };
  }
  console.log(
    `call ${n}: guardian approved ${unitsToUsdc(amountUnits)} USDC via MPP (remaining after: ${unitsToUsdc(decision.remainingUnits - amountUnits)})`,
  );

  if (SMART) {
    const response = await payMppFromSmartAccount(url, {
      wallet: process.env.SMART_WALLET, verifier: process.env.SMART_VERIFIER,
      agentSecret: process.env.AGENT_SECRET, rpcUrl: RPC_URL,
    });
    const body = await response.text();
    if (response.status !== 200) {
      console.log(`call ${n}: MPP smart payment failed, status ${response.status}: ${body.slice(0, 300)}`);
      return { ok: false, settled: false };
    }
    const receiptHeader = response.headers.get("payment-receipt") ?? "";
    let receiptText = receiptHeader;
    try { receiptText = Buffer.from(receiptHeader, "base64url").toString("utf8"); } catch { /* raw */ }
    const receipt = guardian.recordReceipt({
      url, amountUnits, payee, protocol: "mpp",
      txHash: receiptText.match(/[0-9a-f]{64}/i)?.[0] ?? null, network: NETWORK,
    });
    persist();
    console.log(`call ${n}: settled ${receipt.amountUsdc} USDC via MPP (smart account), tx ${receipt.txHash}`);
    console.log(`         ${receipt.explorer}`);
    console.log(`         payload: ${body.slice(0, 160)}`);
    return { ok: true, settled: true };
  }
  if (!mppFetch) {
    const { Keypair } = await import("@stellar/stellar-sdk");
    const { Mppx } = await import("mppx/client");
    const { stellar } = await import("@stellar/mpp/charge/client");
    const plainFetch = globalThis.fetch;
    Mppx.create({
      methods: [
        stellar.charge({
          keypair: Keypair.fromSecret(process.env.BUYER_SECRET),
          mode: "pull",
          rpcUrl: RPC_URL,
          onProgress(event) {
            const text = JSON.stringify(event);
            const hash = text.match(/[0-9a-f]{64}/i)?.[0];
            if (hash) mppFetch.lastTxHash = hash;
          },
        }),
      ],
    });
    mppFetch = globalThis.fetch; // polyfilled: handles 402 automatically
    globalThis.fetch = plainFetch; // keep probe fetch unpolyfilled
  }
  const response = await mppFetch(url);
  const body = await response.text();
  if (response.status !== 200) {
    console.log(`call ${n}: MPP payment failed, status ${response.status}: ${body.slice(0, 300)}`);
    return { ok: false, settled: false };
  }
  const receiptHeader = response.headers.get("payment-receipt") ?? "";
  let receiptText = receiptHeader;
  try {
    receiptText = Buffer.from(receiptHeader, "base64url").toString("utf8");
  } catch { /* keep raw */ }
  const txHash =
    receiptText.match(/[0-9a-f]{64}/i)?.[0] ?? mppFetch.lastTxHash ?? null;
  const receipt = guardian.recordReceipt({
    url,
    amountUnits,
    payee,
    protocol: "mpp",
    txHash,
    network: NETWORK,
  });
  persist();
  console.log(`call ${n}: settled ${receipt.amountUsdc} USDC via MPP, tx ${receipt.txHash}`);
  console.log(`         ${receipt.explorer}`);
  console.log(`         payload: ${body.slice(0, 160)}`);
  return { ok: true, settled: true };
}

// Auto routing: probe both twins for a price quote (402, nothing signed),
// rank by price/health/latency, pay via the winner, fail over to the other
// protocol only on pre-settlement failure.
async function probeRoute(protocol, url) {
  const started = Date.now();
  try {
    const res = await fetch(url);
    const latencyMs = Date.now() - started;
    if (res.status !== 402) return null;
    if (protocol === "x402") {
      const pr = httpClient.getPaymentRequiredResponse((name) => res.headers.get(name));
      const amountUnits = Number(pr.accepts?.[0]?.amount ?? 0);
      return amountUnits > 0 ? { protocol, url, amountUnits, latencyMs } : null;
    }
    const challenge = [...res.headers.values()].join(" ") + (await res.text());
    const m = challenge.match(/amount[=": ]+([0-9]*\.?[0-9]+)/i);
    const amountUnits = usdcToUnits(m ? m[1] : (process.env.PRICE_USDC ?? "0.01"));
    return amountUnits > 0 ? { protocol, url, amountUnits, latencyMs } : null;
  } catch {
    return null;
  }
}

async function paidCallAuto(n) {
  const probed = await Promise.all([probeRoute("x402", URL_X402), probeRoute("mpp", URL_MPP)]);
  const candidates = probed.filter(Boolean);
  if (candidates.length === 0) {
    console.log(`call ${n}: no route answered with a 402 quote (x402 ${URL_X402}, mpp ${URL_MPP})`);
    return { ok: false, settled: false };
  }
  const ranked = rankRoutes(candidates, health);
  console.log(
    `call ${n}: routes ${ranked.map((r) => `${r.protocol} ${unitsToUsdc(r.amountUnits)} USDC${r.healthy ? "" : " (cooling down)"}`).join(" | ")} -> paying via ${ranked[0].protocol}`,
  );
  const { route, result, attempts } = await routeWithFailover(candidates, health, (r) =>
    r.protocol === "mpp" ? paidCallMpp(n, r.url) : paidCall(n, r.url),
  );
  persist();
  if (attempts.length > 1 && result?.ok) {
    console.log(`call ${n}: failover succeeded via ${route.protocol} after ${attempts.length - 1} failed route(s)`);
  }
  return result ?? { ok: false, settled: false };
}

console.log(`Buyer ${signer.address}${SMART ? " (smart account, on-chain cap)" : ""}`);
console.log(`Target ${PROTOCOL === "auto" ? `auto (x402 ${URL_X402} | mpp ${URL_MPP})` : url}, budget ${process.env.DAILY_BUDGET_USDC ?? "0.05"} USDC/day, allowlist ${guardian.allowlist.join(", ")}`);
let settled = 0;
for (let i = 1; i <= CALLS; i++) {
  const r = await (PROTOCOL === "auto" ? paidCallAuto(i) : PROTOCOL === "mpp" ? paidCallMpp(i) : paidCall(i));
  if (r.ok) settled++;
  else break;
}
const s = guardian.summary();
console.log(`Done: ${settled}/${CALLS} settled. Spent today ${s.spentUsdc}/${s.budgetUsdc} USDC, remaining ${s.remainingUsdc}.`);
