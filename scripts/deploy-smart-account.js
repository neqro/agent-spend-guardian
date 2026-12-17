// Deploy the OpenZeppelin smart account (agent wallet) on Stellar testnet.
//
// Owner rule: existing buyer key (recovery, unrestricted).
// Agent rule: fresh agent key, CallContract(USDC SAC) only, spending_limit
// policy caps cumulative transfers per rolling period (default 0.05 USDC /
// 17280 ledgers ~ 1 day) enforced inside __check_auth on-chain.
//
// Prereq: build the three example wasms from OpenZeppelin stellar-contracts
// v0.8.0 (see docs/onchain-budget.md). WASM_DIR points at the release dir.
// Secrets are read from / appended to .env and never printed.
import "dotenv/config";
import { appendFileSync, readFileSync } from "node:fs";
import {
  Address, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc, xdr,
} from "@stellar/stellar-sdk";

const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const WASM_DIR = process.env.WASM_DIR ?? "../oz-stellar-contracts/target/wasm32v1-none/release";
const CAP_UNITS = BigInt(Math.round(Number(process.env.SMART_CAP_USDC ?? "0.05") * 1e7));
const PERIOD_LEDGERS = Number(process.env.SMART_PERIOD_LEDGERS ?? "17280");
const VALID_FOR_LEDGERS = Number(process.env.SMART_VALID_FOR_LEDGERS ?? "120960");

const server = new rpc.Server(RPC_URL);
const feepayer = Keypair.fromSecret(process.env.BUYER_SECRET);
const owner = feepayer;
let agent;
if (process.env.AGENT_SECRET) {
  agent = Keypair.fromSecret(process.env.AGENT_SECRET);
} else {
  agent = Keypair.random();
  appendFileSync(".env", `\nAGENT_SECRET=${agent.secret()}\nAGENT_ADDRESS=${agent.publicKey()}\n`);
  console.log(`agent key generated, stored in .env: ${agent.publicKey()}`);
}

async function submit(op, label) {
  const account = await server.getAccount(feepayer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(op).setTimeout(120).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${label} simulation: ${sim.error}`);
  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(feepayer);
  const sent = await server.sendTransaction(ready);
  const res = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (res.status !== "SUCCESS") throw new Error(`${label} failed: ${res.status} ${sent.hash}`);
  console.log(`${label}: tx ${sent.hash}`);
  return res;
}

async function uploadAndDeploy(wasmFile, label, constructorArgs = []) {
  const wasm = readFileSync(`${WASM_DIR}/${wasmFile}`);
  const up = await submit(Operation.uploadContractWasm({ wasm }), `${label} upload`);
  const wasmHash = up.returnValue.bytes();
  const create = await submit(
    Operation.createCustomContract({
      address: new Address(feepayer.publicKey()),
      wasmHash,
      constructorArgs,
    }),
    `${label} deploy`,
  );
  const contractId = Address.fromScAddress(create.returnValue.address()).toString();
  console.log(`${label}: ${contractId}`);
  return contractId;
}

const externalSigner = (verifier, kp) =>
  xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("External"),
    new Address(verifier).toScVal(),
    xdr.ScVal.scvBytes(kp.rawPublicKey()),
  ]);

const verifier = await uploadAndDeploy("multisig_ed25519_verifier_example.wasm", "ed25519 verifier");
const policy = await uploadAndDeploy("multisig_spending_limit_policy_example.wasm", "spending-limit policy");
const wallet = await uploadAndDeploy("agent_account_example.wasm", "agent smart account", [
  externalSigner(verifier, owner),
  externalSigner(verifier, agent),
  new Address(USDC_SAC).toScVal(),
  new Address(policy).toScVal(),
  nativeToScVal(CAP_UNITS, { type: "i128" }),
  nativeToScVal(PERIOD_LEDGERS, { type: "u32" }),
  nativeToScVal(VALID_FOR_LEDGERS, { type: "u32" }),
]);

appendFileSync(
  ".env",
  `\nSMART_WALLET=${wallet}\nSMART_VERIFIER=${verifier}\nSMART_POLICY=${policy}\nSMART_CAP_USDC=${Number(CAP_UNITS) / 1e7}\n`,
);
console.log(`done. wallet ${wallet} cap ${Number(CAP_UNITS) / 1e7} USDC/${PERIOD_LEDGERS} ledgers, agent ${agent.publicKey()}`);
