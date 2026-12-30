# Cordon — Zyrelyx Global AI Hackathon Submission

## Project Name
Cordon

## One-Liner
Give agents spending authority — without giving them signing authority. Sequence-fenced spending mandates for autonomous agents on Stellar.

Cordon combines sequence-fenced pre-authorization, keyless agent execution, on-chain revocation and independent payment reconciliation in one implementation.

## The Problem
Autonomous agents that pay for APIs on Stellar (x402, MPP, or direct payments) need spending authority. Today that means either:
1. Handing the agent a classic account's secret key — **unlimited, permanent authority** over the entire balance, with revocation requiring key rotation; or
2. Deploying and auditing a programmable Soroban smart account per user — powerful, but a significant infrastructure step.

There is a third option that works with **existing Stellar accounts, no smart-contract deployment, and no agent-held private key**: sequence-fenced mandates.

## The Solution: Cordon
Cordon closes the missing middle with **sequence-fenced spending mandates**:

1. **ISSUE** — The owner creates a dedicated channel account C and pre-signs N payment envelopes: `tx.source = C`, `seq = S+i`, `timeBounds.maxTime = expiry`, `MemoHash(commitment_i)`, `Operation.payment({ source: payer, destination, amount })`, signed by both C and payer. The owner signs a canonical `Mandate` with an Ed25519 owner key.
2. **Capability** — The agent receives ONLY `{ mode, mandate, envelopes }`. **Zero private keys.** It can submit an envelope as-is; it cannot change recipient, amount, asset, expiry, or mint new authority (any mutation invalidates the signatures).
3. **Execute** — A deterministic 11-step policy engine checks ordered conditions and releases one exact signed XDR envelope or returns a structured rejection. The engine never constructs or signs a transaction.
4. **Revoke** — One transaction containing `BumpSequence(bumpTo = S+N)` operations for the parent channel **and all child channels** fences the entire mandate tree atomically. Settlement of already-confirmed payments is immutable; unspent envelopes die instantly.
5. **Reconcile & verify** — Every slot is classified `SETTLED | FENCED | EXPIRED | PENDING | ANOMALY` from Horizon. `npm run verify -- <receipt.json> --mandate <mandate.json> --auditor-key <hex> --owner-key <hex>` reconstructs the commitment hash and independently checks the ledger payment, memo, sequence, time bounds, mandate signature and receipt signature. A `MemoHash` commits to a 32-byte hash; it does not independently prove compliance — the full chain (receipt signature vs pinned auditor identity, MemoHash match, actual settlement, asset/destination/amount vs mandate, on-chain revocation state) is required.

## Real-World Consequence
A startup gives an AI agent a Stellar keypair funded with 500 XLM to pay for metered APIs. The agent is prompt-injected; within minutes the entire balance is drained. Cordon prevents this: the agent can only spend through N pre-signed envelopes with fixed destinations and amounts. One on-chain transaction revokes all remaining authority instantly. No key rotation needed. No funds lost beyond the pre-approved budget.

## Technical Architecture
- **TypeScript + Node.js** (no Rust/Soroban required — works with existing classic Stellar accounts)
- **Stellar testnet** via Horizon (Friendbot-funded demo accounts)
- **Ed25519 signatures** for mandate ownership and receipt auditing
- **Canonical JSON + SHA-256** for deterministic commitment hashes
- **11-step ordered policy engine** with stable error codes
- **Ollama llama3.2:latest** native tool-calling planner (outside the security boundary; unavailability or invalid output becomes `AGENT_PROVIDER_UNAVAILABLE`, never a purchase)
- **12 executed / 12 blocked live adversarial attacks** in the Security Lab; 1 honestly skipped (on-chain replay verified separately as `tx_bad_seq`)
- **Typed SDK** and CLI verifier
- **93 deterministic Vitest tests + 8 browser E2E tests** (fixture ledger, fully offline)

## Links
- **GitHub:** https://github.com/HillaryIkhais/cordon
- **Live demo:** run locally `npm start` → `http://127.0.0.1:8787` (Stellar testnet); or deploy to Vercel (`vercel.json` provided). Judges can clone and run without any deployment.
- **Demo video:** `demo/cordon-demo-technical.mp4` (primary Zyrelyx walkthrough) and `demo/cordon-demo-stellar.mp4` (Stellar-focused cut) — genuine footage from a single live testnet session
- **Judge guide:** [`JUDGES.md`](./JUDGES.md) — verify in 60 seconds
- **Reproduction:** [`REPRODUCE.md`](./REPRODUCE.md) — `npm install && npm test && npm run proof`
- **Live proof index:** [`PROOF_INDEX.md`](./PROOF_INDEX.md)

## Sequence Limitations (Honest)
Sequence numbers belong to transaction **source accounts**; a source account submits at most one transaction per ledger, while the payment operation inside an envelope can have a different operation source account. Consequently: (1) one channel's envelopes must be submitted in strict sequence order (`tx_bad_seq` on concurrent attempts); (2) `BumpSequence` revokes all or nothing — unspent slots at or below `bumpTo` die together; (3) cascade revocation requires a shared revocation window, otherwise parent and child channels are revoked independently.

## Honesty (Real vs Simplified)
See `REAL_VS_MOCKED.md`. Key honest notes:
- Testnet only; testnet XLM has no monetary value
- Runtime AI: local Ollama `llama3.2:latest` is used for this local demonstration only; without a reachable local Ollama (or verified runtime endpoint/credentials), the app fails closed with `AGENT_PROVIDER_UNAVAILABLE` and never simulates an AI decision or lets the model choose payment fields
- Owner key custody is simplified (ephemeral or explicitly-set distinct testnet keys)
- Receipt is signed by Cordon's auditor key — service-side attestation, not owner-signed proof
- Live provider delivery via public CoinGecko XLM/USD snapshot (no paid API key); provider verifies settlement on Horizon then signs a delivery receipt over the delivered payload digest
- Sequence limitations documented in `THREAT_MODEL.md` (sequence ordering, all-or-nothing revocation, shared revocation window)

## Rubric Mapping (Zyrelyx: 35/25/25/15)
- **Technical Architecture & Engineering Depth (35%):** Real Stellar testnet settlement, deterministic policy engine, canonical receipts, independent verifier, atomic revocation, typed SDK, 93 unit + 8 browser E2E tests
- **Innovation & Originality (25%):** Sequence-fenced mandates — combines sequence-fenced pre-authorization, keyless agent execution, on-chain revocation and independent payment reconciliation in one implementation
- **Real-World Utility & Scalability (25%):** Prevents agent fund drainage, bounded spend, instant revocation, works with existing accounts
- **Execution & Demo Clarity (15%):** Live web app, Security Lab, narrated video, judge 60-second guide

## Differentiation vs. OpenZeppelin Agent Wallet
OpenZeppelin gives an agent a restricted signing identity inside a programmable smart account. Cordon gives an agent pre-authorized transaction envelopes without giving it any signing identity — the agent cannot sign anything; it can only submit envelopes the owner already signed.