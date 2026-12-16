# Mainnet settle — preparation (human funds, agent verifies)

Goal: one real **$0.01 USDC** settle on Stellar mainnet through the
guardian, as proof beyond testnet. No step here is automated with money:
funding and the final buyer run are done by the human operator.

## What is already prepared in code

- `NETWORK=stellar:pubnet` switches facilitator default to
  `https://channels.openzeppelin.com/x402`, buyer RPC default to a mainnet
  Soroban RPC, and the MPP endpoint currency to the pubnet USDC SAC
  `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`
  (note: `@stellar/mpp@0.7.1` ships a truncated 54-char constant; the
  canonical 56-char address is hardcoded with a comment in `src/app.js`).
- `.env.mainnet.example` — fill-in template.
- `npm run mainnet:preflight` — read-only check (env, accounts, trustlines,
  balances). Sends nothing.

## Exact amounts (human step)

| Account | XLM | USDC |
| --- | --- | --- |
| Buyer (new) | 2 recommended (1.5 reserve minimum) | 0.05 (5 calls) or 0.01 (single call) |
| Seller (new) | 2 recommended (1.5 reserve minimum) | 0 (receives) + USDC trustline |

Minimum total if both accounts are new: **3 XLM reserves + 0.01 USDC**.
XLM is locked as account/trustline reserve, not spent. x402 network fees
are sponsored by the OpenZeppelin Channels facilitator; the buyer needs no
XLM for fees. Both accounts need a trustline to Circle USDC issuer
`GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`.

Also required: a **mainnet** facilitator API key from
https://channels.openzeppelin.com/gen (GitHub OAuth). The testnet key does
not work on mainnet.

## Runbook

```bash
cp .env.mainnet.example .env   # fill addresses/secrets/key, never commit
npm run mainnet:preflight      # all checks must pass
npm start                      # seller on :3001 (mainnet config)
npm run buyer -- --calls 1     # ONE real $0.01 settle through the guardian
```

Then record the tx hash in the README proof section with a
`https://stellar.expert/explorer/public/tx/<hash>` link.
