// Seller-side MPP acceptance for smart-account (C-address) payers.
//
// Stock @stellar/mpp server rejects C-address credential sources in
// publicKeyFromDID (Keypair.fromPublicKey), so a smart account can never
// pay a stock MPP endpoint. This handler accepts the same pull credential
// when the source is a C address: verify the challenge HMAC, check the
// transfer matches price/recipient/currency, enforce-simulate (runs
// __check_auth + spending-limit policy), broadcast, poll, receipt.
// G-address credentials keep going through stock mppx untouched.
import { Address, Networks, Transaction, rpc, scValToNative } from "@stellar/stellar-sdk";
import { Challenge, Credential, Receipt } from "mppx";

const seenChallenges = new Set();
const seenTxHashes = new Set();

export async function handleSmartMppCredential(req, { secretKey, priceUsdc, payTo, currency, rpcUrl }) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Payment ")) return null;
  let credential;
  try {
    credential = Credential.deserialize(auth);
  } catch {
    return null;
  }
  const source = credential.source ?? "";
  const payer = source.split(":").at(-1);
  if (!payer?.startsWith("C")) return null; // stock path handles G payers

  const fail = (detail) => ({ status: 402, body: { error: "smart_mpp_verification_failed", detail } });
  if (!Challenge.verify(credential.challenge, { secretKey })) return fail("challenge HMAC mismatch");
  if (seenChallenges.has(credential.challenge.id)) return fail("challenge replay");
  const { amount, currency: cur, recipient } = credential.challenge.request;
  const expectedUnits = BigInt(Math.round(Number(priceUsdc) * 1e7));
  if (BigInt(amount) !== expectedUnits || cur !== currency || recipient !== payTo) {
    return fail("challenge request does not match price/recipient/currency");
  }
  if (credential.payload?.type !== "transaction") return fail("only pull transaction credentials");

  let tx;
  try {
    tx = new Transaction(credential.payload.transaction, Networks.TESTNET);
  } catch {
    return fail("unparseable transaction");
  }
  const op = tx.operations[0];
  if (tx.operations.length !== 1 || op.type !== "invokeHostFunction") return fail("expected single invoke op");
  const invoke = op.func.invokeContract();
  const args = invoke.args();
  const from = Address.fromScVal(args[0]).toString();
  const to = Address.fromScVal(args[1]).toString();
  const value = scValToNative(args[2]);
  const contract = Address.fromScAddress(invoke.contractAddress()).toString();
  if (invoke.functionName().toString() !== "transfer" || from !== payer || to !== payTo
      || BigInt(value) !== expectedUnits || contract !== currency) {
    return fail("transfer does not match challenge");
  }
  const txHash = tx.hash().toString("hex");
  if (seenTxHashes.has(txHash)) return fail("tx replay");

  const server = new rpc.Server(rpcUrl);
  const sim = await fetch(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "simulateTransaction",
      params: { transaction: credential.payload.transaction, authMode: "enforce" },
    }),
  }).then((r) => r.json());
  if (sim.result?.error) return fail(`enforce simulation: ${sim.result.error}`);

  seenChallenges.add(credential.challenge.id);
  seenTxHashes.add(txHash);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
    return fail(`broadcast ${sent.status}`);
  }
  const res = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (res.status !== "SUCCESS") return fail(`settlement ${res.status}`);
  const receipt = Receipt.serialize({
    method: "stellar", reference: sent.hash, status: "success",
    timestamp: new Date().toISOString(),
  });
  return { status: 200, txHash: sent.hash, receiptHeader: receipt };
}
