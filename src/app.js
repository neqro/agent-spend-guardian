// Seller: paid API endpoints protected by x402 and MPP on Stellar.
// Same resource, two payment protocols: /api/premium-signal (x402,
// facilitator-settled) and /api/premium-signal-mpp (MPP charge,
// server-broadcast, no facilitator).
//
// This stands in for a real paid agent tool (the named user's
// Stonk Scout Premium charges $0.01/call on Base today). Here the same
// per-call price is charged on Stellar testnet so the guardian demo
// settles on-chain with a public tx hash per call.
import "dotenv/config";
import express from "express";
import { paymentMiddlewareFromConfig } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { Mppx, Store } from "mppx/server";
import { stellar } from "@stellar/mpp/charge/server";
import { USDC_SAC_TESTNET } from "@stellar/mpp";
// @stellar/mpp@0.7.1 ships a truncated USDC_SAC_MAINNET (54 chars); use the
// canonical Circle USDC SAC on pubnet (56 chars) instead.
const USDC_SAC_MAINNET = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadState } from "./state.js";
import { handleSmartMppCredential } from "./mpp-smart-server.js";

const PORT = Number(process.env.PORT ?? 3001);
const PRICE = process.env.PRICE_USDC ? `$${process.env.PRICE_USDC}` : "$0.01";
const NETWORK = process.env.NETWORK ?? "stellar:testnet";
const FACILITATOR_URL = process.env.FACILITATOR_URL ?? (NETWORK === "stellar:pubnet" ? "https://channels.openzeppelin.com/x402" : "https://channels.openzeppelin.com/x402/testnet");
const PAY_TO = process.env.SELLER_ADDRESS;
const STATE_PATH = process.env.GUARDIAN_STATE ?? "data/guardian-state.json";

if (!PAY_TO) {
  console.error("SELLER_ADDRESS missing. Run: npm run setup:testnet");
  process.exit(1);
}

const app = express();
const publicDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
app.use(express.static(publicDir));

// Guardian dashboard data: budget, receipts, blocked attempts.
app.get("/api/guardian", (_req, res) => {
  const state = loadState(STATE_PATH);
  res.json({
    network: NETWORK,
    price: PRICE,
    payTo: PAY_TO,
    budgetUsdc: process.env.DAILY_BUDGET_USDC ?? "0.05",
    allowlist: (process.env.ALLOWLIST ?? `localhost:${PORT}`).split(","),
    state: state ?? { date: null, spentUnits: 0, receipts: [], blocked: [] },
  });
});

app.use(
  paymentMiddlewareFromConfig(
    {
      "GET /api/premium-signal": {
        accepts: { scheme: "exact", price: PRICE, network: NETWORK, payTo: PAY_TO },
      },
    },
    new HTTPFacilitatorClient({
      url: FACILITATOR_URL,
      ...(process.env.FACILITATOR_API_KEY
        ? {
            createAuthHeaders: async () => {
              const headers = { Authorization: `Bearer ${process.env.FACILITATOR_API_KEY}` };
              return { verify: headers, settle: headers, supported: headers };
            },
          }
        : {}),
    }),
    [{ network: NETWORK, server: new ExactStellarScheme() }],
  ),
);

const signalPayload = () => ({
  signal: "CRCL tokenized stock trading at +2.70% premium vs NAV",
  source: "Stonk Scout Premium (demo payload)",
  ts: new Date().toISOString(),
});

// The paid resource over x402: one premium market signal per call.
app.get("/api/premium-signal", (_req, res) => res.json(signalPayload()));

// The same resource over MPP charge (no facilitator; server broadcasts).
if (process.env.MPP_SECRET_KEY) {
  const mppx = Mppx.create({
    secretKey: process.env.MPP_SECRET_KEY,
    methods: [
      stellar.charge({
        recipient: PAY_TO,
        currency: NETWORK === "stellar:pubnet" ? USDC_SAC_MAINNET : USDC_SAC_TESTNET,
        network: NETWORK,
        store: Store.memory(), // replay protection
      }),
    ],
  });
  app.get("/api/premium-signal-mpp", async (req, res) => {
    // Smart-account (C-address) payers: stock @stellar/mpp rejects them in
    // publicKeyFromDID, so accept their pull credential here instead.
    const smart = await handleSmartMppCredential(req, {
      secretKey: process.env.MPP_SECRET_KEY,
      priceUsdc: process.env.PRICE_USDC ?? "0.01",
      payTo: PAY_TO,
      currency: NETWORK === "stellar:pubnet" ? USDC_SAC_MAINNET : USDC_SAC_TESTNET,
      rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
    }).catch((e) => ({ status: 402, body: { error: "smart_mpp_error", detail: String(e?.message ?? e) } }));
    if (smart) {
      if (smart.status !== 200) return res.status(smart.status).json(smart.body);
      res.setHeader("payment-receipt", smart.receiptHeader);
      return res.json(signalPayload());
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value == null) continue;
      if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
      else headers.set(key, value);
    }
    const webReq = new Request(`http://localhost:${PORT}${req.url}`, {
      method: req.method,
      headers,
    });
    const result = await mppx.charge({
      amount: process.env.PRICE_USDC ?? "0.01",
      description: "Premium market signal (MPP)",
    })(webReq);
    if (result.status === 402) {
      result.challenge.headers.forEach((value, key) => res.setHeader(key, value));
      return res.status(402).send(await result.challenge.text());
    }
    const response = result.withReceipt(Response.json(signalPayload()));
    response.headers.forEach((value, key) => res.setHeader(key, value));
    return res.status(response.status).send(await response.text());
  });
} else {
  console.log("MPP_SECRET_KEY missing: MPP endpoint disabled. Run: npm run setup:testnet");
}

export default app;
export { PORT, PRICE, NETWORK, PAY_TO };
