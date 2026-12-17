// Bypass test: raw agent key, NO guardian code in the path.
//
// The agent key signs a direct USDC transfer out of the smart account.
// Under the on-chain spending limit it settles; over the limit the chain
// itself rejects it inside __check_auth (observed: Error(Auth, InvalidAction)),
// even though nothing client-side said no. That is the whole point:
// deleting the guardian does not raise the cap.
//
// Usage: node scripts/bypass-check.js --amount 0.04 [--to G...]
// Exit 0 = settled, exit 2 = rejected on-chain, exit 1 = other error.
import "dotenv/config";
import {
  Address, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc,
} from "@stellar/stellar-sdk";
import { signEntryAsAgent } from "../src/smart-account.js";

const args = process.argv.slice(2);
const argVal = (n, f) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : f; };
const amountUnits = BigInt(Math.round(Number(argVal("--amount", "0.04")) * 1e7));
const to = argVal("--to", process.env.SELLER_ADDRESS);
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const server = new rpc.Server(process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org");
const agent = Keypair.fromSecret(process.env.AGENT_SECRET);
const wallet = process.env.SMART_WALLET;

const op = (auth) => Operation.invokeContractFunction({
  contract: USDC_SAC,
  function: "transfer",
  args: [new Address(wallet).toScVal(), new Address(to).toScVal(), nativeToScVal(amountUnits, { type: "i128" })],
  ...(auth ? { auth } : {}),
});
const build = async (o) => new TransactionBuilder(await server.getAccount(agent.publicKey()), {
  fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
}).addOperation(o).setTimeout(120).build();

const sim1 = await server.simulateTransaction(await build(op()));
if (rpc.Api.isSimulationError(sim1)) { console.log("SIM1 ERROR", sim1.error); process.exit(1); }
const entry = sim1.result.auth.find(
  (a) => a.credentials().switch().name === "sorobanCredentialsAddress"
    && Address.fromScAddress(a.credentials().address().address()).toString() === wallet,
);
// stellar-sdk 15 cannot parse protocol-30 getLatestLedger; ask RPC raw.
const latest = await fetch(process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
}).then((r) => r.json());
signEntryAsAgent(entry, {
  wallet,
  verifier: process.env.SMART_VERIFIER,
  agentKeypair: agent,
  ruleId: 1,
  validUntilLedger: latest.result.sequence + 60,
});

const tx = await build(op([entry]));
const sim2 = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim2)) {
  const code = sim2.error.match(/Error\(Contract, #\d+\)/g)?.pop() ?? sim2.error.split("\n")[0];
  if (process.env.DEBUG) console.log(sim2.error);
  console.log(`REJECTED on-chain: ${code} (amount ${Number(amountUnits) / 1e7} USDC, raw agent key, no guardian)`);
  process.exit(2);
}
const ready = rpc.assembleTransaction(tx, sim2).build();
ready.sign(agent);
const sent = await server.sendTransaction(ready);
const res = await server.pollTransaction(sent.hash, { attempts: 30 });
console.log(`${res.status} ${sent.hash} (amount ${Number(amountUnits) / 1e7} USDC, raw agent key, no guardian)`);
process.exit(res.status === "SUCCESS" ? 0 : 1);
