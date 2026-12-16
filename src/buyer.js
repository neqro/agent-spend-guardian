// Buyer agent: pays for API calls over x402, but only through the guardian.
//
// Flow per call:
//   1. Ask the endpoint, get 402 + price.
//   2. Guardian check (allowlist + daily budget). Denied -> stop, no signature.
//   3. Sign the payment authorization, retry, facilitator settles on Stellar.
//   4. Record a receipt with the settlement tx hash.
//
// Usage: node src/buyer.js [--calls N] [--url URL] [--protocol x402|mpp] [--approve]
// Env: DAILY_BUDGET_USDC, ALLOWLIST, ENDPOINT_BUDGET_USDC (sub-cap for the
// target host), ENDPOINT_BUDGETS (JSON map host/prefix -> USDC),
// APPROVAL_THRESHOLD_USDC (payments above it need --approve).
import "dotenv/config";
import { Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { createEd25519Signer, getNetworkPassphrase } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { SpendGuardian, unitsToUsdc, usdcToUnits } from "./guardian.js";
import { loadState, saveState } from "./state.js";

const args = process.argv.slice(2);
const argVal = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const CALLS = Number(argVal("--calls", "1"));
const PROTOCOL = argVal("--protocol", "x402");
const URL_TARGET = argVal(
  "--url",
  PROTOCOL === "mpp"
    ? "http://localhost:3001/api/premium-signal-mpp"
    : (process.env.RESOURCE_URL ?? "http://localhost:3001/api/premium-signal"),
);
const NETWORK = process.env.NETWORK ?? "stellar:testnet";
const RPC_URL = process.env.STELLAR_RPC_URL ?? (NETWORK === "stellar:pubnet" ? "https://mainnet.sorobanrpc.com" : "https://soroban-testnet.stellar.org");
const STATE_PATH = process.env.GUARDIAN_STATE ?? "data/guardian-state.json";

if (!process.env.BUYER_SECRET) {
  console.error("BUYER_SECRET missing. Run: npm run setup:testnet");
  process.exit(1);
}

const APPROVED = args.includes("--approve");
const endpointBudgets = process.env.ENDPOINT_BUDGETS
  ? JSON.parse(process.env.ENDPOINT_BUDGETS)
  : process.env.ENDPOINT_BUDGET_USDC
    ? { [new URL(URL_TARGET).host]: Number(process.env.ENDPOINT_BUDGET_USDC) }
    : {};
const guardian = new SpendGuardian({
  dailyBudgetUsdc: Number(process.env.DAILY_BUDGET_USDC ?? "0.05"),
  allowlist: (process.env.ALLOWLIST ?? "localhost:3001").split(",").map((s) => s.trim()),
  endpointBudgets,
  approvalThresholdUsdc: process.env.APPROVAL_THRESHOLD_USDC
    ? Number(process.env.APPROVAL_THRESHOLD_USDC)
    : null,
  state: loadState(STATE_PATH),
});

const signer = createEd25519Signer(process.env.BUYER_SECRET, NETWORK);
const client = new x402Client().register(
  "stellar:*",
  new ExactStellarScheme(signer, { url: RPC_URL }),
);
const httpClient = new x402HTTPClient(client);

async function paidCall(n) {
  const firstTry = await fetch(URL_TARGET);
  if (firstTry.status !== 402) {
    console.log(`call ${n}: unexpected status ${firstTry.status} (no payment requested)`);
    return false;
  }
  const paymentRequired = httpClient.getPaymentRequiredResponse((name) =>
    firstTry.headers.get(name),
  );
  const accepted = paymentRequired.accepts?.[0];
  const amountUnits = Number(accepted?.amount ?? 0);

  // The guardian decides before anything is signed.
  const decision = guardian.check({ url: URL_TARGET, amountUnits, approved: APPROVED });
  if (!decision.allowed) {
    console.log(`call ${n}: BLOCKED by guardian — ${decision.reason}`);
    saveState(STATE_PATH, guardian.state);
    return false;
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
  if (sorobanData) {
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

  const paidResponse = await fetch(URL_TARGET, {
    headers: httpClient.encodePaymentSignatureHeader(paymentPayload),
  });
  const body = await paidResponse.text();
  if (paidResponse.status !== 200) {
    console.log(`call ${n}: payment failed, status ${paidResponse.status}: ${body.slice(0, 300)}`);
    return false;
  }
  const settle = httpClient.getPaymentSettleResponse((name) => paidResponse.headers.get(name));
  const receipt = guardian.recordReceipt({
    url: URL_TARGET,
    amountUnits,
    txHash: settle?.transaction ?? null,
    network: NETWORK,
  });
  saveState(STATE_PATH, guardian.state);
  console.log(`call ${n}: settled ${receipt.amountUsdc} USDC, tx ${receipt.txHash}`);
  console.log(`         ${receipt.explorer}`);
  console.log(`         payload: ${body.slice(0, 160)}`);
  return true;
}

// MPP charge flow: same guardian gate, different payment protocol.
// The price is read from the 402 challenge before anything is signed;
// the tx hash is recovered from the Payment-Receipt header / progress events.
let mppFetch = null;
async function paidCallMpp(n) {
  const probe = await fetch(URL_TARGET);
  if (probe.status !== 402) {
    console.log(`call ${n}: unexpected status ${probe.status} (no payment requested)`);
    return false;
  }
  const challenge = [...probe.headers.values()].join(" ") + (await probe.text());
  const amountMatch = challenge.match(/amount[=": ]+([0-9]*\.?[0-9]+)/i);
  const amountUnits = usdcToUnits(amountMatch ? amountMatch[1] : (process.env.PRICE_USDC ?? "0.01"));

  const decision = guardian.check({ url: URL_TARGET, amountUnits, approved: APPROVED });
  if (!decision.allowed) {
    console.log(`call ${n}: BLOCKED by guardian — ${decision.reason}`);
    saveState(STATE_PATH, guardian.state);
    return false;
  }
  console.log(
    `call ${n}: guardian approved ${unitsToUsdc(amountUnits)} USDC via MPP (remaining after: ${unitsToUsdc(decision.remainingUnits - amountUnits)})`,
  );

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
  const response = await mppFetch(URL_TARGET);
  const body = await response.text();
  if (response.status !== 200) {
    console.log(`call ${n}: MPP payment failed, status ${response.status}: ${body.slice(0, 300)}`);
    return false;
  }
  const receiptHeader = response.headers.get("payment-receipt") ?? "";
  let receiptText = receiptHeader;
  try {
    receiptText = Buffer.from(receiptHeader, "base64url").toString("utf8");
  } catch { /* keep raw */ }
  const txHash =
    receiptText.match(/[0-9a-f]{64}/i)?.[0] ?? mppFetch.lastTxHash ?? null;
  const receipt = guardian.recordReceipt({
    url: URL_TARGET,
    amountUnits,
    txHash,
    network: NETWORK,
  });
  saveState(STATE_PATH, guardian.state);
  console.log(`call ${n}: settled ${receipt.amountUsdc} USDC via MPP, tx ${receipt.txHash}`);
  console.log(`         ${receipt.explorer}`);
  console.log(`         payload: ${body.slice(0, 160)}`);
  return true;
}

console.log(`Buyer ${signer.address}`);
console.log(`Target ${URL_TARGET}, budget ${process.env.DAILY_BUDGET_USDC ?? "0.05"} USDC/day, allowlist ${guardian.allowlist.join(", ")}`);
let settled = 0;
for (let i = 1; i <= CALLS; i++) {
  if (await (PROTOCOL === "mpp" ? paidCallMpp(i) : paidCall(i))) settled++;
  else break;
}
const s = guardian.summary();
console.log(`Done: ${settled}/${CALLS} settled. Spent today ${s.spentUsdc}/${s.budgetUsdc} USDC, remaining ${s.remainingUsdc}.`);
