# Cordon — build-against PRD

## Wedge
Autonomous Stellar agents paying for APIs currently need classic-account secret keys with unlimited, permanent authority, or must deploy a programmable Soroban smart account. Cordon closes the missing middle: **pre-signed, sequence-fenced spending mandates on existing Stellar accounts, with zero agent-held keys and one-transaction on-chain revocation.**

## Hard invariant
An agent can spend only through a finite set of pre-signed Stellar transaction envelopes from a dedicated channel account; authority is enforced by Stellar consensus (Ed25519 signatures, monotonic sequence numbers, `BumpSequence`, `timeBounds.maxTime`), never by a server, gateway flag, or LLM. Every claim of compliance is independently verifiable from public ledger facts plus a canonical signed receipt.

## Concrete failure story
A startup gives an AI agent a Stellar keypair funded with 500 XLM to pay for metered APIs via x402/MPP. The agent's prompt is injection-attacked; within minutes the entire balance is drained to an attacker address. Rotation requires redeploying all agent secrets and does not recover funds. Worse, if the agent claims a payment succeeded, the operator has no independent way to verify that the settled transaction respected the original spend policy.

## Mechanism
1. Owner creates a dedicated channel keypair C (isolated sequence space) and defines N slot commitments: amount, payee, expiry.
2. `issueMandate()` builds and signs N XDR envelopes: `tx.source=C`, `seq=S+i`, `timeBounds.maxTime=T`, `MemoHash(commitment_i)`, `Operation.payment({source: payer, ...})`, signed by C and payer. Owner signs canonical `Mandate` with an Ed25519 owner key.
3. Agent receives `AgentCapability = { mode, mandate, envelopes }` — **no keys**.
4. Planner (Ollama `llama3.2:latest`) proposes a slot outside the security boundary; structured output is Zod-validated and malformed output or unavailability becomes `refuse`.
5. Pure 11-step policy engine evaluates ordered checks and releases one exact pre-signed envelope or returns a structured rejection.
6. Horizon settles the envelope; canonical receipt is Ed25519-signed by an independent auditor key and verified against live ledger facts.
7. `BumpSequence(bumpTo = S+N)` on C (plus child channels in the same transaction) fences every unspent envelope on-chain.
8. Reconciler enumerates every slot: `SETTLED | FENCED | EXPIRED | PENDING | ANOMALY`. No "unknown outcome" state.

## Definition of done
- [x] 93 deterministic Vitest unit tests + 8 browser E2E tests (issuance, policy, verifier, reconciliation, delegation, attacks, planner)
- [ ] Real Stellar testnet proof: issue → settle → attack → atomic revocation → `tx_bad_seq` replay → reconcile → re-verify
- [ ] Typed TypeScript SDK with keyless capability boundary
- [ ] Live web product: Overview, Issue Mandate, Security Lab (12 executed/12 blocked attacks, 1 honestly skipped), Verify & Reconcile
- [ ] CLI verifier (`cordon verify`) and reproduction guide (`## How to run` with env vars, one start command)
- [ ] Honesty table (`REAL_VS_MOCKED.md`), threat model, judge 60-second guide
- [ ] 3-minute narrated + captioned walkthrough video
- [ ] Public GitHub repo, live deployment, both hackathon submissions

## Cut list
- Mainnet deployment (testnet only; no mainnet XLM in scope)
- Third-party paid API integration (receipt records resource digest; no external metered API call)
- Passkey/HSM owner key custody (demo uses testnet keys + ephemeral channel keys)
- Arbitrary stateful Soroban policy rules (Cordon intentionally has a fixed bounded slot policy)
