// Seller: a paid API endpoint protected by x402 on Stellar.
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
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadState } from "./state.js";

const PORT = Number(process.env.PORT ?? 3001);
const PRICE = process.env.PRICE_USDC ? `$${process.env.PRICE_USDC}` : "$0.01";
const NETWORK = process.env.NETWORK ?? "stellar:testnet";
const FACILITATOR_URL = process.env.FACILITATOR_URL ?? "https://channels.openzeppelin.com/x402/testnet";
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

// The paid resource: one premium market signal per call.
app.get("/api/premium-signal", (_req, res) => {
  res.json({
    signal: "CRCL tokenized stock trading at +2.70% premium vs NAV",
    source: "Stonk Scout Premium (demo payload)",
    ts: new Date().toISOString(),
  });
});

app.listen(PORT, () => {
  console.log(`Seller listening on http://localhost:${PORT}`);
  console.log(`Paid endpoint: GET /api/premium-signal (${PRICE} on ${NETWORK}, payTo ${PAY_TO})`);
  console.log(`Dashboard: http://localhost:${PORT}/`);
});
