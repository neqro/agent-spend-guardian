import "dotenv/config";
import { Address, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
const server = new rpc.Server(process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org");
const src = Keypair.fromSecret(process.env.BUYER_SECRET);
const op = Operation.invokeContractFunction({
  contract: process.env.SMART_POLICY, function: "get_spending_limit_data",
  args: [nativeToScVal(1, { type: "u32" }), new Address(process.env.SMART_WALLET).toScVal()],
});
const tx = new TransactionBuilder(await server.getAccount(src.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(op).setTimeout(60).build();
const sim = await server.simulateTransaction(tx);
console.log("wallet", process.env.SMART_WALLET);
console.log(JSON.stringify(scValToNative(sim.result.retval), (k, v) => typeof v === "bigint" ? v.toString() : v, 2));
