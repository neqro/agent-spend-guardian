// OpenZeppelin smart-account signer (stellar-accounts v0.8.0).
//
// The agent key is a scoped External signer on a CallContract(USDC) context
// rule carrying a spending_limit policy: the daily cap is enforced inside
// the account's __check_auth on-chain, so deleting the guardian cannot
// bypass it. This module builds the v0.8.0 auth digest and AuthPayload
// exactly as the OZ agent-wallet walkthrough prescribes:
//   digest = sha256(XDR(AuthDigestPreimage { account, context_rule_ids,
//                                            signature_payload }))
//   signature_payload = sha256(XDR(HashIdPreimage::SorobanAuthorization))
// It plugs into x402 via ClientStellarSigner.authorizeEntry and into MPP
// by signing the transfer auth entry of a pull-mode credential.
import { Address, Keypair, Networks, hash, xdr } from "@stellar/stellar-sdk";

export function authDigestPreimage({ wallet, ruleId, signaturePayload }) {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("account"),
      val: new Address(wallet).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("context_rule_ids"),
      val: xdr.ScVal.scvVec([xdr.ScVal.scvU32(ruleId)]),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signature_payload"),
      val: xdr.ScVal.scvBytes(signaturePayload),
    }),
  ]);
}

export function signaturePayloadFor(entry, networkPassphrase) {
  const creds = entry.credentials().address();
  return hash(
    xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(networkPassphrase)),
        nonce: creds.nonce(),
        signatureExpirationLedger: creds.signatureExpirationLedger(),
        invocation: entry.rootInvocation(),
      }),
    ).toXDR(),
  );
}

// Sign one Soroban authorization entry as the smart account's agent rule.
// Mutates and returns the entry, mirroring the SDK's authorizeEntry shape.
export function signEntryAsAgent(entry, { wallet, verifier, agentKeypair, ruleId = 1, validUntilLedger, networkPassphrase = Networks.TESTNET }) {
  const creds = entry.credentials().address();
  if (validUntilLedger) creds.signatureExpirationLedger(validUntilLedger);
  const signaturePayload = signaturePayloadFor(entry, networkPassphrase);
  const digest = hash(authDigestPreimage({ wallet, ruleId, signaturePayload }).toXDR());
  const signer = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("External"),
    new Address(verifier).toScVal(),
    xdr.ScVal.scvBytes(agentKeypair.rawPublicKey()),
  ]);
  creds.signature(
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("context_rule_ids"),
        val: xdr.ScVal.scvVec([xdr.ScVal.scvU32(ruleId)]),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("signers"),
        val: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: signer, val: xdr.ScVal.scvBytes(agentKeypair.sign(digest)) }),
        ]),
      }),
    ]),
  );
  return entry;
}

// --- stellar-sdk 17 plain-object auth entries (bundled by @x402/stellar) ---
// SDK 17 simulation returns sorobanCredentialsAddressWithDelegates entries
// as plain objects, which SDK 15 XDR cannot parse. Sign them in place:
// signature_payload is the WithAddress preimage (envelope type 10).
export function signPlainEntryAsAgent(entry, { wallet, verifier, agentKeypair, ruleId = 1, validUntilLedger, networkPassphrase = Networks.TESTNET }) {
  const creds = entry.credentials.addressV2 ?? entry.credentials.address_v2 ?? entry.credentials.address;
  if (!creds) throw new Error("plain entry has no address credentials");
  creds.signatureExpirationLedger = validUntilLedger;
  creds.signature_expiration_ledger = validUntilLedger;
  const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
  const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(n)); return b; };
  const preimage = Buffer.concat([
    i32(10), // envelopeTypeSorobanAuthorizationWithAddress
    hash(Buffer.from(networkPassphrase)),
    i64(creds.nonce),
    i32(validUntilLedger),
    new Address(wallet).toScAddress().toXDR(),
    (entry.rootInvocation ?? entry.root_invocation).toXdr(),
  ]);
  const signaturePayload = hash(preimage);
  const digest = hash(authDigestPreimage({ wallet, ruleId, signaturePayload }).toXDR());
  const signature = agentKeypair.sign(digest);
  const SigVal = creds.signature.constructor;
  const ScValBase = Object.getPrototypeOf(SigVal);
  const signerVal = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("External"),
    new Address(verifier).toScVal(),
    xdr.ScVal.scvBytes(agentKeypair.rawPublicKey()),
  ]);
  const authPayload = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("context_rule_ids"),
      val: xdr.ScVal.scvVec([xdr.ScVal.scvU32(ruleId)]),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signers"),
      val: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: signerVal, val: xdr.ScVal.scvBytes(signature) }),
      ]),
    }),
  ]);
  creds.signature = ScValBase.fromXdr(authPayload.toXDR());
  return entry;
}

// x402 ClientStellarSigner for the smart account (C-address payer).
export function createSmartAccountSigner({ wallet, verifier, agentSecret, ruleId = 1, networkPassphrase = Networks.TESTNET }) {
  const agentKeypair = Keypair.fromSecret(agentSecret);
  return {
    address: wallet,
    // SEP-43 shape; the exact scheme only uses authorizeEntry for C accounts.
    signAuthEntry: async () => {
      throw new Error("smart-account signer signs via authorizeEntry, not signAuthEntry");
    },
    authorizeEntry: async (entry, _signer, validUntilLedger, passphrase) => {
      // @x402/stellar bundles stellar-sdk 17 whose auth entries are plain
      // objects; convert through XDR into this SDK's entry type and back.
      if (typeof entry.credentials !== "function") {
        return signPlainEntryAsAgent(entry, {
          wallet, verifier, agentKeypair, ruleId, validUntilLedger,
          networkPassphrase: passphrase ?? networkPassphrase,
        });
      }
      return signEntryAsAgent(entry, {
        wallet,
        verifier,
        agentKeypair,
        ruleId,
        validUntilLedger,
        networkPassphrase: passphrase ?? networkPassphrase,
      });
    },
  };
}
