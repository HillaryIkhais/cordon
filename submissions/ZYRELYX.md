# Cordon — Zyrelyx Global AI Hackathon Submission

## Project Name
Cordon

## One-Liner
Sequence-fenced spending mandates for autonomous agents on Stellar — signed envelopes only, never a private key, one BumpSequence transaction revokes all unspent authority.

## The Problem
Autonomous agents that pay for APIs on Stellar (x402, MPP, or direct payments) need spending authority. Today that means either:
1. Handing the agent a classic account's secret key — **unlimited, permanent authority** over the entire balance, revoked only by key rotation; or
2. Deploying and auditing a programmable Soroban smart account per user — powerful, but significant infrastructure.

Neither option gives a bounded, revocable, independently verifiable spending capability that works with existing Stellar accounts.

## The Solution: Cordon
Cordon closes the missing middle with **sequence-fenced spending mandates**:

1. **ISSUE** — The owner creates a dedicated channel account C and pre-signs N payment envelopes: `tx.source = C`, `seq = S+i`, `timeBounds.maxTime = expiry`, `MemoHash(commitment_i)`, `Operation.payment({ source: payer, destination, amount })`, signed by both C and payer. The owner signs a canonical Mandate with an Ed25519 owner key.
2. **CAPABILITY** — The agent receives ONLY `{ mode, mandate, envelopes }`. **Zero private keys.** It can submit an envelope as-is; it cannot change recipient, amount, asset, expiry, or mint new authority (any mutation invalidates the signatures).
3. **EXECUTE** — A deterministic 11-step policy engine checks ordered conditions and releases one exact signed XDR envelope or returns a structured rejection. The engine never constructs or signs a transaction.
4. **REVOKE** — One `BumpSequence(bumpTo = S+N)` transaction fences every unspent envelope on-chain. Atomic cascade revocation across parent + child mandate trees in a single transaction.
5. **RECONCILE & VERIFY** — Every slot is classified `SETTLED | FENCED | EXPIRED | PENDING | ANOMALY` from Horizon. Canonical Ed25519-signed receipts are independently verifiable against live ledger facts. **There is no ambiguous "unknown payment outcome" state.**

## Real-World Consequence
A startup gives an AI agent a Stellar keypair funded with 500 XLM to pay for metered APIs. The agent is prompt-injected; within minutes the entire balance is drained. Cordon prevents this: the agent can only spend through N pre-signed envelopes with fixed destinations and amounts. One on-chain transaction revokes all remaining authority instantly. No key rotation needed. No funds lost beyond the pre-approved budget.

## Technical Architecture
- **TypeScript + Node.js** (no Rust/Soroban required — works with existing classic Stellar accounts)
- **Stellar testnet** via Horizon (Friendbot-funded demo accounts)
- **Ed25519 signatures** for mandate ownership and receipt auditing
- **Canonical JSON + SHA-256** for deterministic commitment hashes
- **11-step ordered policy engine** with stable error codes
- **Ollama qwen3:4b** structured-output planner (outside the security boundary; malformed output becomes refuse)
- **13 live adversarial attacks** in the Security Lab
- **Typed SDK** and CLI verifier
- **100+ deterministic Vitest tests** (fixture ledger, fully offline)

## Links
- **GitHub:** [PENDING — user to create public repo]
- **Live demo:** [PENDING — deploy via cloudflared quick tunnel]
- **Video demo:** `demo/cordon-demo-narrated.mp4` (3-minute narrated walkthrough)
- **Judge guide:** `JUDGES.md` — verify in 60 seconds
- **Reproduction:** `REPRODUCE.md` — `npm install && npm test && npm run proof`

## Honesty (Real vs Simplified)
See `REAL_VS_MOCKED.md`. Key honest notes:
- Testnet only; testnet XLM has no monetary value
- Owner key custody is simplified (disclosed/ephemeral testnet keys)
- No third-party paid API integration (receipt records resource digest)
- No mainnet deployment

## Rubric Mapping (Zyrelyx: 35/25/25/15)
- **Technical Architecture & Engineering Depth (35%):** Real Stellar testnet settlement, deterministic policy engine, canonical receipts, independent verifier, atomic revocation, typed SDK, 100+ tests
- **Innovation & Originality (25%):** Sequence-fenced mandates — a novel middle ground between raw keys and smart accounts
- **Real-World Utility & Scalability (25%):** Prevents agent fund drainage, bounded spend, instant revocation, works with existing accounts
- **Execution & Demo Clarity (15%):** Live web app, Security Lab, narrated video, judge 60-second guide
