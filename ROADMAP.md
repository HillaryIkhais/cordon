# Roadmap

## Shipped (December 2026)
- Sequence-fenced mandate issuance on Stellar testnet, dedicated channel accounts, keyless `AgentCapability`
- 11-step deterministic policy engine, BigInt stroop arithmetic, canonical hashes + Ed25519 signatures
- Canonical signed receipts, independent Horizon verifier, definitive slot reconciliation
- Atomic parent + child `BumpSequence` cascade revocation
- Real Ollama `llama3.2:latest` native tool-calling planner outside the security boundary
- Live Security Lab (12 executed/12 blocked adversarial attacks, 1 honestly skipped), typed SDK, CLI verifier, web app, live CoinGecko provider delivery with signed receipts

## Next (post-hackathon)
1. Owner-side passkey / HSM signing so the operator never has raw seed material on the server.
2. Real x402 / MPP resource delivery bound to `resource.digest` (pay-to-fetch with receipt-verified authorization).
3. Mainnet pilot with USDC (Soroban token / classic trustline) and multi-sig owner approval thresholds.
4. Delegated sub-agent manifests with attenuation proofs and per-branch ancestor commitments.
5. Soroban smart-account hybrid for stateful policies, keeping sequence-fenced mandates as the fast path.
