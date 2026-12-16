import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateAccount, evaluateEnv, MAINNET } from "../scripts/mainnet-preflight.js";

test("preflight flags testnet config and missing mainnet key", () => {
  const p = evaluateEnv({ NETWORK: "stellar:testnet", FACILITATOR_URL: "https://channels.openzeppelin.com/x402/testnet" });
  assert.ok(p.some((x) => x.includes("stellar:pubnet")));
  assert.ok(p.some((x) => x.includes("testnet")));
  assert.ok(p.some((x) => x.includes("FACILITATOR_API_KEY")));
});

test("preflight accepts a funded mainnet account with trustline", () => {
  const data = { balances: [
    { asset_type: "native", balance: "2.0000000" },
    { asset_code: "USDC", asset_issuer: MAINNET.usdcIssuer, balance: "0.0500000" },
  ] };
  const r = evaluateAccount("buyer", data, { needUsdc: 0.01 });
  assert.equal(r.ok, true);
  assert.equal(evaluateAccount("buyer", null).ok, false);
  assert.equal(evaluateAccount("seller", { balances: [{ asset_type: "native", balance: "2" }] }).ok, false);
});
