# Cordon — Threat model

## Security boundary

**Trusted (owner side):** channel keypair(s), payer keypair(s), Ed25519 owner signing seed, auditor signing seed.
**Untrusted (agent side):** the LLM planner, the agent process, the HTTP gateway, and any signed envelope already handed to the agent.

The agent receives `{ mode, mandate, envelopes }` and **no private keys**. Everything the agent can do is submit one of the N immutable XDR envelopes to Horizon, or submit a malformed transaction that fails signature verification.

## Properties enforced by Stellar consensus

| Property | Mechanism | Failure mode if attacked |
| --- | --- | --- |
| No authority widening | Envelope fields are signed by channel + payer | Modified XDR → `tx_bad_auth` |
| Bounded spend | Sum of pre-signed payment amounts = owner-approved budget | Cannot exceed, no server counter needed |
| Replay protection | Sequence numbers are strictly single-use | Same seq twice → `tx_bad_seq` |
| Instant revocation | `BumpSequence(bumpTo = S+N)` on channel account | All unspent envelopes → `tx_bad_seq` |
| Atomic cascade revocation | One tx with one `BumpSequence` op per tree channel | Parent + children fenced in one ledger |
| Expiry | `timeBounds.maxTime` in every envelope | Late submission → `tx_too_late` |
| Isolation from owner wallet | Dedicated channel account supplies sequence + fee | Unrelated wallet activity cannot collide |

## Checks enforced by deterministic host code (before submission)

11 ordered checks, first failure wins (`src/policy.ts`):
`MANDATE_SIGNATURE → EXPIRY → CHANNEL_FENCE → SLOT_RANGE → SLOT_UNUSED → PAYEE_ALLOWED → AMOUNT_MATCH → ENVELOPE_INTEGRITY → COMMITMENT_BIND → PARENT_ACTIVE → RATE_LIMIT`

The policy engine **never constructs or signs a transaction**; it either releases one exact pre-signed envelope or returns a structured `Rejection` with `{ code, message, retryable, nextAction }`.

## What an independent verifier checks (`src/verifier.ts`)

Given a canonical receipt, the signed mandate, and Horizon:
1. Zod validity of both artifacts; `receiptId === hashCanonical(receiptCore)`.
2. Owner signature over canonical mandate; auditor signature over canonical receipt core.
3. `mandateId`, `policyHash`, slot commitment (seq, destination, amount, maxTime) agree.
4. Recomputed `commitmentHash` equals receipt commitment AND ledger `MemoHash`.
5. Horizon transaction exists, `successful: true`, source == channel, seqNum == commitment seq, fee charged, maxTime matches.
6. Exactly one `payment` operation with op source == payer, destination == commitment destination, asset native, amount == commitment amount.
7. Channel account sequence >= slot seq (fence state).

A `MemoHash` is a **commitment, not a complete receipt**. The canonical receipt published separately carries the audit context (resource kind + digest), and the verifier reconstructs the hash and verifies the ledger facts — never trusting the receipt prose alone.

## Known limits (honest)

- **Already-settled payments cannot be reversed** by revocation. Revocation bounds only unspent authority; this is fundamental to pre-authorization and stated plainly.
- **Sequence ordering.** Transactions using one channel account must be submitted in strictly increasing sequence order. Concurrent submissions to the same channel fail with `tx_bad_seq`.
- **All-or-nothing revocation.** `BumpSequence(bumpTo = S+N)` invalidates every outstanding authorization at or below sequence `S+N`, not just a selectively chosen payment. You cannot revoke slot 3 while keeping slot 2 alive on the same channel — once the window moves, all earlier unspent envelopes are dead.
- **Shared revocation window.** Cascade revocation across parent and child mandates works when they share the relevant sequence account and revocation window. A child mandate on a different channel is revoked independently.
- **Fixed policy.** Amount, payee, asset and expiry are fixed per slot at issuance. Cordon intentionally does not implement arbitrary stateful rules; use a Soroban smart account (e.g. OpenZeppelin Agent Wallet) when you need them.
- **Key custody.** The demo uses ephemeral or explicitly-set distinct testnet keys (owner / auditor / provider). Production requiring non-custodial owner keys needs HSM/passkey signing on the owner side (roadmap).
- **Receipt signing.** The receipt is signed by Cordon's auditor key (disclosed per-run testnet key, published in `proof.json`). This is a service-side attestation, not an owner-signed proof. Owners who need non-repudiation should add their own countersignature.
- **MemoHash is a commitment, not a proof.** A MemoHash commits to a 32-byte hash; it does not independently prove payment compliance. The full verifier chain (signature validity, MemoHash match, actual settlement, payment details vs mandate, on-chain revocation state) is required.
- **Live provider delivery.** The provider independently verifies settlement on Horizon, then signs a delivery receipt over the delivered payload digest (live CoinGecko XLM/USD snapshot). No paid API key required.
- **Testnet only.** Testnet XLM has no monetary value.
