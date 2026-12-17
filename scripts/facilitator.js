// Self-hosted x402 facilitator for smart-account payers (testnet).
//
// Why: public facilitators cap the settlement fee (default 50_000 stroops);
// a smart-account __check_auth + policy run needs ~240_000. This facilitator
// raises the ceiling and sponsors fees from the buyer testnet account.
// Point the seller at it with FACILITATOR_URL=http://localhost:4021.
import "dotenv/config";
import express from "express";
import { x402Facilitator } from "@x402/core/facilitator";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { patchValidateSimulationEvents } from "../src/facilitator-event-patch.js";

const PORT = Number(process.env.FACILITATOR_PORT ?? 4021);
const NETWORK = process.env.NETWORK ?? "stellar:testnet";
const signer = createEd25519Signer(process.env.BUYER_SECRET, NETWORK);
const scheme = new ExactStellarScheme([signer], {
    rpcConfig: { url: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org" },
    maxTransactionFeeStroops: Number(process.env.MAX_TX_FEE_STROOPS ?? 1_000_000),
  });
// Vendor patch for the upstream event-validation bug (x402-foundation/x402
// issue #3764, fix PR #4796): skip non-transfer smart-account auth events.
patchValidateSimulationEvents(scheme);
const facilitator = new x402Facilitator().register(NETWORK, scheme);

const app = express();
app.use(express.json({ limit: "1mb" }));
app.get("/supported", (_req, res) => res.json(facilitator.getSupported()));
app.post("/verify", async (req, res) => {
  try {
    res.json(await facilitator.verify(req.body.paymentPayload, req.body.paymentRequirements));
  } catch (e) {
    res.status(400).json({ isValid: false, invalidReason: String(e?.message ?? e) });
  }
});
app.post("/settle", async (req, res) => {
  try {
    res.json(await facilitator.settle(req.body.paymentPayload, req.body.paymentRequirements));
  } catch (e) {
    res.status(400).json({ success: false, errorReason: String(e?.message ?? e) });
  }
});
app.listen(PORT, () => console.log(`facilitator on http://localhost:${PORT} signer ${signer.address}`));
