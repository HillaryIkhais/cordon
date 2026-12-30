# Agent instructions — Cordon

## Invariant (do not break)
An AI agent receives only signed transaction envelopes from a finite, sequence-fenced mandate — never a wallet key or signing identity. Authority is enforced by deterministic policy plus ledger consensus (signatures, sequence numbers, time bounds, `BumpSequence`), never by a server flag or an LLM. Every compliance claim is independently checkable from the public ledger plus a canonical receipt.

## Rules
- Never add private keys to `AgentCapability` or any API response served to the agent/browser.
- Never construct or sign a new transaction in `src/policy.ts`; release an exact pre-signed envelope or reject.
- Ordered checks, first failure wins; stable `ErrorCode` values from `src/protocol.ts`.
- Real settlement must be labelled `mode: 'stellar-testnet'` and backed by a Horizon tx hash; fixtures must be labelled `mode: 'fixture'`, `ai_generated: false`.
- The AI planner is outside the security boundary; malformed model JSON becomes `refuse`, never repaired authority.
- Canonical JSON = sorted keys, no whitespace (`src/hash.ts`); all money math in BigInt integer stroops.
- Add tests for every security property; never fake a test count or a tx hash.

## Layout
`src/protocol.ts` schemas/types · `hash.ts` canonical JSON/SHA-256 · `keys.ts` Ed25519 · `config.ts` disclosed testnet config · `mandate.ts` issuance & envelope parsing · `policy.ts` 11-step engine · `ledger.ts` Horizon/fixture adapters · `receipts.ts` canonical receipts · `verifier.ts` independent verifier · `reconcile.ts` slot reconciliation · `agents.ts` Ollama planner · `attacks.ts` adversarial suite · `server.ts` API · `web/` product surfaces · `scripts/run-proof.ts` live proof.
