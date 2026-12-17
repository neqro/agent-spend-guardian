import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, Networks, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  authDigestPreimage, createSmartAccountSigner, signEntryAsAgent, signPlainEntryAsAgent,
} from "../src/smart-account.js";

const WALLET = "CDYESJN5OBMTAQTDEQ4KU3BDFHUYCDPHXBGCE6SHRYOVGRYGBASSGELY";
const VERIFIER = "CCFVEGEYDIBDOHX43NC3PF3UZCKBH2LALMWNPANAKMBRBZ34KM5FVHDM";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const agent = Keypair.random();
const payee = Keypair.random().publicKey();

function makeEntry() {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(WALLET).toScAddress(),
        nonce: xdr.Int64.fromString("12345"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(USDC).toScAddress(),
          functionName: "transfer",
          args: [new Address(WALLET).toScVal(), new Address(payee).toScVal(), nativeToScVal(100000n, { type: "i128" })],
        }),
      ),
      subInvocations: [],
    }),
  });
}

test("signEntryAsAgent produces AuthPayload with rule 1 and valid signature", () => {
  const entry = signEntryAsAgent(makeEntry(), {
    wallet: WALLET, verifier: VERIFIER, agentKeypair: agent, ruleId: 1, validUntilLedger: 999999,
  });
  const sig = entry.credentials().address().signature();
  const map = Object.fromEntries(sig.map().map((e) => [e.key().sym().toString(), e.val()]));
  assert.equal(map.context_rule_ids.vec()[0].u32(), 1);
  const signerEntry = map.signers.map()[0];
  assert.equal(signerEntry.key().vec()[0].sym().toString(), "External");
  // Signature verifies over sha256(AuthDigestPreimage) with the v1 payload.
  const creds = entry.credentials().address();
  const payload = hash(xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(Networks.TESTNET)),
      nonce: creds.nonce(),
      signatureExpirationLedger: creds.signatureExpirationLedger(),
      invocation: entry.rootInvocation(),
    }),
  ).toXDR());
  const digest = hash(authDigestPreimage({ wallet: WALLET, ruleId: 1, signaturePayload: payload }).toXDR());
  assert.ok(agent.verify(digest, signerEntry.val().bytes()));
});

test("signPlainEntryAsAgent signs SDK17 plain entries (WithAddress preimage)", () => {
  const entry = makeEntry();
  const plain = {
    credentials: {
      addressV2: {
        address: WALLET, nonce: "777", signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      },
    },
    rootInvocation: { toXdr: () => entry.rootInvocation().toXDR() }, // SDK17 shape
  };
  // SDK17 ScVal base stand-in: fromXdr parses our SDK15-produced XDR.
  plain.credentials.addressV2.signature = { constructor: class extends Object {} };
  Object.getPrototypeOf(plain.credentials.addressV2.signature.constructor).fromXdr =
    (buf) => xdr.ScVal.fromXDR(buf);
  signPlainEntryAsAgent(plain, {
    wallet: WALLET, verifier: VERIFIER, agentKeypair: agent, ruleId: 1, validUntilLedger: 888888,
  });
  assert.equal(plain.credentials.addressV2.signatureExpirationLedger, 888888);
  const sig = plain.credentials.addressV2.signature;
  const map = Object.fromEntries(sig.map().map((e) => [e.key().sym().toString(), e.val()]));
  assert.equal(map.context_rule_ids.vec()[0].u32(), 1);
  const signature = map.signers.map()[0].val().bytes();
  const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
  const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(n)); return b; };
  const payload = hash(Buffer.concat([
    i32(10), hash(Buffer.from(Networks.TESTNET)), i64(777), i32(888888),
    new Address(WALLET).toScAddress().toXDR(), entry.rootInvocation().toXDR(),
  ]));
  const digest = hash(authDigestPreimage({ wallet: WALLET, ruleId: 1, signaturePayload: payload }).toXDR());
  assert.ok(agent.verify(digest, signature));
});

test("createSmartAccountSigner exposes wallet address and authorizeEntry", async () => {
  const signer = createSmartAccountSigner({ wallet: WALLET, verifier: VERIFIER, agentSecret: agent.secret() });
  assert.equal(signer.address, WALLET);
  const entry = await signer.authorizeEntry(makeEntry(), null, 999999, Networks.TESTNET);
  assert.equal(entry.credentials().address().signatureExpirationLedger(), 999999);
});
