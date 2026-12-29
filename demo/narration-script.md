# Cordon — final video narration scripts

Both videos are cut from ONE coherent live Stellar testnet recording session
(`demo/recording/last-run.json` records the exact timeline, mandate, transaction
hash, and ledger). Testnet XLM has no monetary value. All transaction hashes in
the footage are real Horizon submissions from that session.

Voice: macOS `Samantha` (en_US), -r 155, normalised to approximately -16 LUFS
with true peak near -1.5 dBTP. Burned-in SRT captions are generated from the
measured duration of each spoken segment, so captions match the audio.

## Primary — `demo/cordon-demo-technical.mp4` (Zyrelyx, full walkthrough)

### Beat 1 — THE THREAT (hero)
"An AI agent needs to pay for something. The easy option is to hand it a wallet key. But that key can do far more than the task requires — and once it is out, there is no fine-grained way to take just one spending decision back."

### Beat 2 — THE PRODUCT (product facts)
"Cordon takes a different approach. The owner signs a finite set of payment envelopes on a dedicated Stellar channel account. Each envelope is fixed to one destination, one amount and one expiry. The agent receives the envelopes, never the private key."

### Beat 3 — ARCHITECTURE (sequence window / policy)
"The model proposes a purchase. It sits outside the security boundary. A deterministic policy engine checks that proposal against the signed mandate, and Stellar itself enforces the transaction authority. Sequence numbers belong to the channel source account, and no server flag can enlarge what the envelopes permit."

### Beat 4 — ISSUE THE MANDATE (form submit)
"Here the owner issues a live testnet mandate: a fixed payment amount, a finite sequence window and a fixed recipient. Every slot is a pre-signed transaction at the next channel sequence number, with a commitment hash bound into its MemoHash. Testnet XLM has no monetary value."

### Beat 5 — AGENT PROPOSAL (proposal-only run)
"First, the agent runs without spending authority to execute. It receives a real goal, discovers a provider offer, inspects its permitted slots and emits native tool calls. The model chooses an offer and a slot. The host resolves every payment field from the signed mandate and the provider quote — the model cannot invent a destination or an amount."

### Beat 6 — REAL SETTLEMENT (autonomous execution)
"Now the autonomous agent executes. The deterministic policy approves the exact envelope, and Stellar confirms the payment in a real ledger. The provider independently checks settlement, then releases a live CoinGecko XLM/USD market snapshot with a signed delivery receipt."

### Beat 7 — STELLAR EXPERT (on-chain record)
"Anyone can open the transaction hash on Stellar Expert and confirm the channel source, the exact sequence number, the MemoHash commitment, the payment operation and the ledger. The receipt does not merely claim the hash; verification checks the real Horizon transaction against the signed mandate."

### Beat 8 — ADVERSARIAL ATTEMPT (security lab)
"Cordon's security lab runs thirteen named attacks. Twelve are executed and blocked with exact policy error codes; one on-chain replay is honestly skipped in the suite and proven separately by Horizon's tx-bad-seq response. No widened amount or substituted destination ever reaches the ledger."

### Beat 9 — REVOCATION (BumpSequence)
"The owner now executes BumpSequence. The sequence fence advances on-chain, so every unspent envelope becomes permanently invalid, while the already-settled payment stays settled. Sequence ordering and the shared revocation window are Stellar rules, not Cordon promises."

### Beat 10 — INDEPENDENT VERIFICATION AND CLOSING
"Finally, Cordon reconciles the channel history and verifies the receipt: owner signature, Cordon service auditor signature, provider delivery signature, commitment hash, MemoHash, destination, amount and ledger settlement. The auditor key is a disclosed service-side attestation, not owner-signed. Cordon gives agents enough authority to pay, and no more. github.com/HillaryIkhais/cordon. Stellar testnet only — no monetary value."

## Secondary — `demo/cordon-demo-stellar.mp4` (Stellar Full Orbit, 75–100s)

A distinct Stellar-focused edit from the same recording session.

### Beat S1 — PROBLEM (hero)
"Autonomous agents need spending authority on Stellar, but a wallet key grants permanent, unbounded authority. Cordon replaces the key with a finite set of pre-signed payment envelopes."

### Beat S2 — MANDATE ISSUANCE (issue form)
"The owner issues a mandate on a dedicated channel account. Each slot is a signed Stellar transaction with a fixed destination, a fixed amount, an expiry, and a 32-byte commitment hash carried in MemoHash."

### Beat S3 — SEQUENCE FENCE (sequence diagram)
"Every envelope targets the next sequence number of that channel source account. Stellar requires strictly sequential transactions, so a single BumpSequence from the owner can fence every unused slot at once — all or nothing, on-chain."

### Beat S4 — LIVE SETTLEMENT (agent execution)
"Here is a real testnet payment from this session. The agent holds no private key; the host submits the exact signed envelope after deterministic policy approval, and Horizon confirms it on the ledger."

### Beat S5 — STELLAR EXPERT (on-chain record)
"You can verify the transaction hash independently on Stellar Expert: channel source, exact sequence number, MemoHash commitment, payment operation, asset, destination, amount and time bounds."

### Beat S6 — REVOCATION AND REPLAY (revoke)
"Now the owner broadcasts BumpSequence. Unspent envelopes are fenced on-chain, while settled payments remain settled. Replaying an unused envelope returns Horizon's exact tx-bad-seq error — enforced by the network."

### Beat S7 — VERIFICATION AND CLOSING
"Every receipt is checked against Horizon, the signed mandate, the disclosed service auditor key, and the provider's delivery signature. Keyless agent execution, sequence-fenced authority, on-chain revocation, independent payment reconciliation — Cordon. Stellar testnet only, no monetary value."
