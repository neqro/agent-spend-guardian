import "dotenv/config";
import { Address, BASE_FEE, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc } from "@stellar/stellar-sdk";
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const buyer = Keypair.fromSecret(process.env.BUYER_SECRET);
await fetch(`https://friendbot.stellar.org/?addr=${process.env.AGENT_ADDRESS}`).then(r=>console.log("friendbot agent", r.status));
const op = Operation.invokeContractFunction({ contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", function: "transfer", args: [new Address(buyer.publicKey()).toScVal(), new Address(process.env.SMART_WALLET).toScVal(), nativeToScVal(10000000n,{type:"i128"})] });
const tx = new TransactionBuilder(await server.getAccount(buyer.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET }).addOperation(op).setTimeout(120).build();
const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) { console.log("SIM ERR", sim.error); process.exit(1); }
const ready = rpc.assembleTransaction(tx, sim).build(); ready.sign(buyer);
const sent = await server.sendTransaction(ready);
const res = await server.pollTransaction(sent.hash, { attempts: 30 });
console.log("fund wallet 1 USDC:", res.status, sent.hash);
