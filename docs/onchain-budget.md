# On-chain enforced budget (smart account)

The client-side guardian can be deleted by whoever holds the agent key.
This layer cannot: the agent pays from an OpenZeppelin smart account whose
agent context rule is bound to a `spending_limit` policy. The cap is checked
inside `__check_auth` on Stellar, for **both** x402 and MPP payments, because
both ultimately authorize a USDC SAC `transfer` from the same C-address.

## Model

- **Owner rule** (`Default`, no policy): the human's key. Recovery / admin.
- **Agent rule** (id 1, `CallContract(USDC SAC)`, expiry): a fresh agent key
  that can only authorize calls to the USDC token contract, with the
  OpenZeppelin `spending_limit` policy attached: cumulative transfers capped
  per rolling period (deployed demo: **0.05 USDC / 17,280 ledgers ≈ 1 day**,
  rule valid 120,960 ledgers ≈ 7 days).
- The guardian still runs client-side (allowlist, per-endpoint budgets,
  anomaly breaker, ledger). The chain cap is the backstop that survives
  deleting the guardian — see the bypass check below.

Deployed on testnet (2026-12-17):

| Contract | ID |
| --- | --- |
| Agent smart account (wallet) | `CDYESJN5OBMTAQTDEQ4KU3BDFHUYCDPHXBGCE6SHRYOVGRYGBASSGELY` |
| Ed25519 verifier | `CCFVEGEYDIBDOHX43NC3PF3UZCKBH2LALMWNPANAKMBRBZ34KM5FVHDM` |
| Spending-limit policy | `CDEVRQTCPLM5TAUCX6U4AVQQWFTDFJKDOS7L75XXT6ZHO4UGXNEKHH6K` |
| Agent key (G-address, fee payer) | `GDAGAQQ2CD5LNAKBKUEPEOOVDLU2JIGQBA7KMXU6DJV27S5JDC3FIJ37` |

Deploy txs: verifier upload
[`c336d375…`](https://stellar.expert/explorer/testnet/tx/c336d375a00c5924329814199c057f5e8c1035cf18427c582ced4303db502071),
deploy
[`a9f7b852…`](https://stellar.expert/explorer/testnet/tx/a9f7b8523945ccadc538fb26fa8f30e5bb8a3a2d275d0d876320beea809559c3);
policy upload
[`86b0d63e…`](https://stellar.expert/explorer/testnet/tx/86b0d63e5f9869d8a17caff74c0a120460a9d85ebaf8a1d985eac115bcaf54ca),
deploy
[`12160401…`](https://stellar.expert/explorer/testnet/tx/12160401c2d6e97c1c8456e90cc6658a98dd2ce30e55a9df1785721c8a869ff8);
wallet upload
[`7a845db5…`](https://stellar.expert/explorer/testnet/tx/7a845db5d9df1d0058cdf1bb3228a6d3d4d1db2d2ed9653bcfa4e1f5e897a7fc),
deploy
[`8acfc4e9…`](https://stellar.expert/explorer/testnet/tx/8acfc4e95f34fb9a3f2e5974a9830a8d3c80fed932adedd7ca03c01160b1b3ab).
Wallet funded with 1 testnet USDC:
[`1b4c03de…`](https://stellar.expert/explorer/testnet/tx/1b4c03deeb8c525cb00467c79707f5bedb4a32e054b5e8c1cb583174b9c434ae).

## Proof sequence (cap 0.05 USDC, client budget deliberately set to 1 USDC)

The client-side budget was set far above the chain cap, so the chain was
the binding constraint in every step:

1. Raw agent key, direct transfer **0.06** (over cap, no guardian):
   **rejected on-chain**, `HostError: Error(Auth, InvalidAction)`, exit 2.
2. Raw agent key, direct transfer **0.01** (under cap, no guardian):
   settled
   [`fb00676b…`](https://stellar.expert/explorer/testnet/tx/fb00676bbc4dc65d28eca961d938b708999a391d9884adf50223adf982e7d152)
   — proves the signature path works and step 1 was the policy, not a bug.
3. **x402** payment from the smart account (`buyer --smart`): settled
   [`ef539a50…`](https://stellar.expert/explorer/testnet/tx/ef539a500bbea2a71d8382b9500923aa31eb0806e028b85f5354fc0ea0aa0987).
4. **MPP** payment from the same smart account (`buyer --smart --protocol mpp`):
   settled
   [`9c7ce175…`](https://stellar.expert/explorer/testnet/tx/9c7ce1759848aa0bf7584a0484692e93a68d7f2c298aa57ae2164cda734808f6).
   Steps 2+3+4 = 0.03 of the 0.05 cap, across both protocols.
5. Bypass attempt **0.03** (would total 0.06): **rejected on-chain**,
   `Error(Auth, InvalidAction)`, exit 2.
6. Bypass **0.01** (totals 0.04): settled
   [`45de0cbd…`](https://stellar.expert/explorer/testnet/tx/45de0cbda0457dc1dec9b57deb6ee99cb28ffeb2125ed9129e9ac3e3bee0c3cb)
   — the account is capped, not frozen.

`npm run smart:status` reads the policy back from chain:
`spending_limit 500000`, `cached_total_spent 400000`,
`period_ledgers 17280`, four 100000-unit entries in `spending_history`
(direct, x402, MPP, direct — one shared budget).

## Reproduce

Prerequisites: Rust + `wasm32v1-none` target, and the three wasms.
The account contract source is vendored in `contracts/agent-account/`
(OpenZeppelin `stellar-contracts` v0.8.0 multisig example with the
agent-wallet constructor); the verifier and policy are the stock v0.8.0
examples:

```bash
# account contract (standalone, pinned OZ v0.8.0 git deps):
stellar contract build --manifest-path contracts/agent-account/Cargo.toml
# verifier + policy (stock examples from the OZ repo):
git clone --branch v0.8.0 --depth 1 https://github.com/OpenZeppelin/stellar-contracts
cd stellar-contracts
stellar contract build --manifest-path examples/multisig-smart-account/ed25519-verifier/Cargo.toml
stellar contract build --manifest-path examples/multisig-smart-account/spending-limit-policy/Cargo.toml
cd ../agent-spend-guardian
# collect the three wasms into one dir for WASM_DIR below:
#   agent_account_example.wasm, multisig_ed25519_verifier_example.wasm,
#   multisig_spending_limit_policy_example.wasm
npm run setup:testnet        # buyer/seller + trustlines; fund buyer from Circle faucet
WASM_DIR=../stellar-contracts/target/wasm32v1-none/release npm run smart:deploy
npm run smart:fund           # Friendbot agent key + 1 testnet USDC into the wallet
npm run smart:status
npm run smart:bypass -- --amount 0.06   # rejected on-chain (exit 2)
npm run smart:bypass -- --amount 0.01   # settles (exit 0)
```

Paying through the guardian from the smart account needs the self-hosted
facilitator for x402 (next section) and the local seller for MPP:

```bash
npm run facilitator                                  # :4021
FACILITATOR_URL=http://localhost:4021 npm start      # seller :3001
DAILY_BUDGET_USDC=1 ALLOWLIST=localhost:3001 \
  npm run buyer -- --smart --calls 1
DAILY_BUDGET_USDC=1 ALLOWLIST=localhost:3001 \
  npm run buyer -- --smart --protocol mpp --calls 1
```

## Honest limitations (upstream, found while building this)

- **Public x402 facilitator rejects smart-account payers.** A
  `__check_auth` + policy run costs ~242,000 stroops of resource fee,
  above the default facilitator ceiling of 50,000
  (`maxTransactionFeeStroops`). Worse, `@x402/stellar`'s
  `validateSimulationEvents` rejects on *any* contract event whose first
  topic is not `transfer` — smart-account auth emits such events, so verify
  fails with `invalid_exact_stellar_payload_event_not_transfer` even though
  the transfer event is present and correct. `scripts/facilitator.js` is a
  self-hosted testnet facilitator that raises the fee ceiling and patches
  that check to validate the transfer event(s) and ignore unrelated
  contract events. The public OpenZeppelin Channels testnet facilitator
  failed the same payment; mainnet behavior is untested. Upstream:
  x402-foundation/x402 issue #3764, fix PR #4796 (skip non-transfer and
  failed-subcall events, keep asset/from/to/amount checks fail-closed).
  Our vendor patch (`src/facilitator-event-patch.js`, unit-tested) mirrors
  that fix until it ships in a release. The fee ceiling is facilitator
  configuration (`maxTransactionFeeStroops`, default 50,000 in
  `@x402/stellar`; the OZ relayer plugin exposes the same knob and leaves
  it unset = no ceiling by default), so a hosted facilitator can raise it
  for smart-account payers; Channels' own `MAX_FEE` defaults to 1,000,000.
- **Stock MPP server rejects C-address payers.**
  `@stellar/mpp`'s `publicKeyFromDID` runs `Keypair.fromPublicKey` on the
  credential source, so a smart account can never pay a stock MPP
  endpoint. The seller therefore accepts C-address pull credentials itself
  (`src/mpp-smart-server.js`): challenge HMAC, price/recipient/currency
  match, enforce-mode simulation (runs `__check_auth` + policy), broadcast,
  replay guards. G-address payers still go through stock mppx untouched.
  The stock MPP *client* likewise only accepts a G keypair, so
  `src/mpp-smart.js` hand-builds the pull credential.
- **SDK split:** `@stellar/mpp` pins stellar-sdk 15 while `@x402/stellar`
  bundles SDK 17, whose simulation returns `address_v2` auth credentials
  SDK 15 cannot parse. `src/smart-account.js` signs both shapes (v1
  preimage and the WithAddress preimage, envelope type 10) with the OZ
  v0.8.0 auth digest.
- Testnet only. The agent rule expires (120,960 ledgers from deploy);
  owner rule is the recovery path. Not audited.
