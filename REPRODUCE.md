# Reproduction

```bash
npm install
npm run typecheck
npm test
npm run proof
npm run verify -- evidence/testnet/parent-receipt-1.json \
  --mandate evidence/testnet/parent-mandate.json \
  --auditor-key bdc8a8e5ca4f345391f8c9081de7881ffc2138ac19fef6991fd0cf363b9fcba8 \
  --owner-key 2aaa14a27ceaa83a548214448ff9ff1e03554708fafe31cfa1c8a49672effced
```

- `npm test` is fully offline (fixture ledger). 93 deterministic tests across policy, mandate, agent and security-hardening suites.
- `npm run proof` hits `https://horizon-testnet.stellar.org` and `https://friendbot.stellar.org`, creates fresh testnet-only accounts, and writes `evidence/testnet/proof.json` plus receipt/mandate/revocation JSON files.
- The CLI verifier is fail-closed: it requires `--mandate`, `--auditor-key` and `--owner-key` (pinned from `evidence/testnet/proof.json` / `PROOF_INDEX.md`) and rejects any other identity. Omitting them exits 1.
- `npm start` serves the live web app on `http://127.0.0.1:8787` using real Stellar testnet. Set `CORDON_MODE=fixture` for an offline run.
- Every response and receipt carries `mode: 'stellar-testnet' | 'fixture'` and no secrets are ever returned to the agent or browser.

Public judging deployment: `https://cordon-nine.vercel.app` (`/api/health`, `/api/meta`, `/api/evidence`). It serves the live UI and real Horizon proof with ephemeral disclosed testnet identities; live autonomous-agent execution requires a local Ollama `llama3.2:latest` instance, so the hosted deployment honestly reports `AGENT_PROVIDER_UNAVAILABLE` rather than simulating a decision.

No Stellar CLI, Rust toolchain, Docker, or API keys are required.
