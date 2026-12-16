#!/usr/bin/env node
// Anchor today's ledger Merkle root on Stellar as a tx memo hash.
// Usage: npm run ledger:anchor [-- --date YYYY-MM-DD] [--dry-run]
// Testnet by default; pubnet requires NETWORK=stellar:pubnet AND
// --allow-pubnet (a real, if tiny, mainnet tx: 1 stroop self-payment).
// The anchor {date, root, throughSeq, txHash} is recorded in guardian
// state so scripts/verify-ledger.js can check it offline and online.
import "dotenv/config";
import { Asset, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { dailyRoot } from "../src/ledger.js";
import { loadState, saveState } from "../src/state.js";

const args = process.argv.slice(2);
const argVal = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const STATE_PATH = process.env.GUARDIAN_STATE ?? "data/guardian-state.json";
const DATE = argVal("--date", new Date().toISOString().slice(0, 10));
const DRY_RUN = args.includes("--dry-run");
const NETWORK = process.env.NETWORK ?? "stellar:testnet";
const PUBNET = NETWORK === "stellar:pubnet";

const state = loadState(STATE_PATH);
if (!state?.ledger?.length) {
  console.error(`No ledger entries in ${STATE_PATH}. Run the buyer (or a guardian check) first.`);
  process.exit(1);
}
const throughSeq = state.ledger[state.ledger.length - 1].seq;
const day = dailyRoot(state.ledger, DATE, throughSeq);
if (!day) {
  console.error(`No ledger entries on ${DATE}.`);
  process.exit(1);
}
console.log(`Ledger ${DATE}: ${day.count} entries through seq ${throughSeq}`);
console.log(`Merkle root: ${day.root}`);
if (DRY_RUN) {
  console.log("Dry run: nothing submitted.");
  process.exit(0);
}
if (PUBNET && !args.includes("--allow-pubnet")) {
  console.error("Refusing pubnet anchor without --allow-pubnet.");
  process.exit(1);
}
if (!process.env.BUYER_SECRET) {
  console.error("BUYER_SECRET missing. Run: npm run setup:testnet");
  process.exit(1);
}

const horizon = new Horizon.Server(PUBNET ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org");
const keypair = Keypair.fromSecret(process.env.BUYER_SECRET);
const account = await horizon.loadAccount(keypair.publicKey());
const tx = new TransactionBuilder(account, {
  fee: "100",
  networkPassphrase: PUBNET ? Networks.PUBLIC : Networks.TESTNET,
})
  .addOperation(Operation.payment({ destination: keypair.publicKey(), asset: Asset.native(), amount: "0.0000001" }))
  .addMemo(Memo.hash(Buffer.from(day.root, "hex")))
  .setTimeout(60)
  .build();
tx.sign(keypair);
const result = await horizon.submitTransaction(tx);
const anchor = {
  date: DATE,
  root: day.root,
  throughSeq,
  entriesAnchored: day.count,
  txHash: result.hash,
  network: NETWORK,
  ts: new Date().toISOString(),
  explorer: `https://stellar.expert/explorer/${PUBNET ? "public" : "testnet"}/tx/${result.hash}`,
};
state.anchors = [...(state.anchors ?? []), anchor];
saveState(STATE_PATH, state);
console.log(`Anchored on ${NETWORK}: ${anchor.explorer}`);
