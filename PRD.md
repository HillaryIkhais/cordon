# Cordon — build-against PRD

## Wedge
Autonomous AI agents that pay for APIs need spending authority. The default — handing the agent a wallet key — gives any prompt injection or leaked credential unlimited, permanent control over the whole balance. The sophisticated alternative — a programmable smart account with a restricted signing identity for the agent — requires deploying and auditing a contract per user and still leaves the agent holding a signing identity. Cordon closes the missing middle: **pre-authorized, sequence-fenced payment envelopes with zero agent-held keys and one-transaction revocation**, settled on Stellar testnet.

## Hard invariant
An AI agent can spend only through a finite set of pre-signed transaction envelopes from a dedicated channel account; authority is enforced by ledger consensus (Ed25519 signatures, monotonic sequence numbers, `BumpSequence`, `timeBounds.maxTime`), never by a server, gateway flag, or LLM. Every claim of compliance is independently verifiable from public ledger facts plus a canonical signed receipt.

## Concrete failure story
A startup gives an AI agent a funded wallet keypair to pay for metered APIs via x402/MPP. The agent's prompt is injection-attacked; within minutes the entire balance is drained to an attacker address. Rotation requires redeploying all agent secrets and does not recover funds. Worse, if the agent claims a payment succeeded, the operator has no independent way to verify that the settled transaction respected the original spend policy.

## Mechanism
1. Owner creates a dedicated channel keypair C (isolated sequence space) and defines N slot commitments: amount, payee, expiry.
2. `issueMandate()` builds and signs N XDR envelopes: `tx.source=C`, `seq=S+i`, `timeBounds.maxTime=T`, `MemoHash(commitment_i)`, `Operation.payment({source: payer, ...})`, signed by C and payer. Owner signs canonical `Mandate` with an Ed25519 owner key.
3. Agent receives `AgentCapability = { mode, mandate, envelopes }` — **no keys**.
4. Planner (Ollama `llama3.2:latest`, local demo-only) proposes an offer and slot outside the security boundary through native two-phase tool calls; structured output is Zod-validated and malformed output or unavailability becomes `AGENT_PROVIDER_UNAVAILABLE` / `refuse`, never a simulated purchase.
5. Pure 11-step policy engine evaluates ordered checks and releases one exact pre-signed envelope or returns a structured rejection.
6. Horizon settles the envelope; canonical receipt is Ed25519-signed by a disclosed Cordon auditor key and verified against live ledger facts.
7. `BumpSequence(bumpTo = S+N)` on C (plus child channels in the same transaction) fences every unspent envelope on-chain.
8. Reconciler enumerates every slot: `SETTLED | FENCED | EXPIRED | PENDING | ANOMALY`. No "unknown outcome" state.

## Definition of done
- [x] 93 deterministic Vitest unit tests + 8 browser E2E tests (issuance, policy, verifier, reconciliation, delegation, attacks, planner)
- [x] Real Stellar testnet proof: issue → settle → attack → atomic revocation → `tx_bad_seq` replay → reconcile → re-verify
- [x] Typed TypeScript SDK with keyless capability boundary
- [x] Live web product: Overview, Issue Mandate, Security Lab (12 executed/12 blocked attacks, 1 honestly skipped), Verify & Reconcile
- [x] CLI verifier (`cordon verify`) and reproduction guide (`## How to run` with env vars, one start command)
- [x] Honesty table (`REAL_VS_MOCKED.md`), threat model, judge 60-second guide
- [x] Narrated + captioned walkthrough video on the neo-brutalist UI
- [x] Public GitHub repo, live deployment, both hackathon submissions

## Cut list
- Mainnet deployment (testnet only; no mainnet XLM in scope)
- Third-party paid API integration (receipt records resource digest; live CoinGecko XLM/USD snapshot used as a free real resource)
- Passkey/HSM owner key custody (demo uses testnet keys + ephemeral channel keys)
- Arbitrary stateful smart-account policy rules (Cordon intentionally has a fixed bounded slot policy)
