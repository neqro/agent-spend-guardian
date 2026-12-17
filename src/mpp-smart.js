// MPP charge pull-mode payment from the OZ smart account.
//
// Stock @stellar/mpp client only takes a G-account keypair. The protocol
// itself does not care: the credential source DID names the payer, and the
// server verifies a transfer(from=payer) auth entry. So we build the same
// pull credential by hand: tx source = agent G-account (fees), transfer
// from = smart account, auth entry signed as the agent context rule.
// The on-chain spending limit therefore meters MPP exactly like x402.
import {
  Address, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc,
} from "@stellar/stellar-sdk";
import { Challenge, Credential } from "mppx";
import { signEntryAsAgent } from "./smart-account.js";

export async function payMppFromSmartAccount(url, { wallet, verifier, agentSecret, rpcUrl }) {
  const probe = await fetch(url);
  if (probe.status !== 402) return probe;
  const challenge = Challenge.fromResponse(probe);
  const { amount, currency, recipient } = challenge.request;
  const amountUnits = BigInt(amount); // stellar MPP amounts are base units
  const agent = Keypair.fromSecret(agentSecret);
  const server = new rpc.Server(rpcUrl);

  const op = (auth) => Operation.invokeContractFunction({
    contract: currency,
    function: "transfer",
    args: [
      new Address(wallet).toScVal(),
      new Address(recipient).toScVal(),
      nativeToScVal(amountUnits, { type: "i128" }),
    ],
    ...(auth ? { auth } : {}),
  });
  const build = async (o) => new TransactionBuilder(await server.getAccount(agent.publicKey()), {
    fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
  }).addOperation(o).setTimeout(180).build();

  const sim1 = await server.simulateTransaction(await build(op()));
  if (rpc.Api.isSimulationError(sim1)) throw new Error(`MPP smart simulation: ${sim1.error}`);
  const entry = sim1.result.auth.find(
    (a) => a.credentials().switch().name === "sorobanCredentialsAddress"
      && Address.fromScAddress(a.credentials().address().address()).toString() === wallet,
  );
  const latest = await fetch(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
  }).then((r) => r.json());
  signEntryAsAgent(entry, {
    wallet, verifier, agentKeypair: agent, ruleId: 1,
    validUntilLedger: latest.result.sequence + 120,
  });

  const tx = await build(op([entry]));
  const sim2 = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim2)) throw new Error(`MPP smart auth simulation: ${sim2.error}`);
  const ready = rpc.assembleTransaction(tx, sim2).build();
  ready.sign(agent);

  const credential = Credential.serialize({
    challenge,
    payload: { type: "transaction", transaction: ready.toXDR() },
    source: `did:pkh:stellar:testnet:${wallet}`,
  });
  if (process.env.DEBUG) {
    const sim = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: { transaction: ready.toXDR(), authMode: "enforce" } }) }).then((r) => r.json());
    console.log("MPP ENFORCE SIM error:", sim.result?.error, "fee:", ready.fee);
  }
  return fetch(url, { headers: { Authorization: credential } });
}
