# Cordon — final video narration scripts (conversational cut)

Both videos are cut from ONE coherent live Stellar testnet recording session
(`demo/recording/last-run.json` records the exact timeline, mandate, transaction
hash, and ledger). Testnet XLM has no monetary value. All transaction hashes in
the footage are real Horizon submissions from that session.

Voice: Microsoft Edge neural `en-US-AvaNeural` (`edge_tts`, `+20%` rate) — a
conversational, expressive voice, normalised to approximately -16 LUFS with
true peak near -1.5 dBTP. No classic system synthesizer fallback: if the neural
voice is unreachable, regeneration fails loudly.

Burned-in captions are Swiss editorial poster typography (four semantic layout
templates — statement, indexed, split-verb, stamped-alert — with staggered word
reveals, ghost numerals, hairline rules and a sweeping progress rule), rendered
from the measured audio of each beat. `demo/*.srt` contains matching phrase-level
cues. Regenerate with `python3 demo/generate-voiceover.py`, then
`python3 demo/build-video.py`.

## Primary — `demo/cordon-demo-technical.mp4` (Zyrelyx, full walkthrough)

### Beat 1 — THE THREAT (hero)
"Your agent needs to pay for an API. Hand it a wallet key, and it can drain everything. You can't take one spending decision back."

### Beat 2 — THE PRODUCT (product facts)
"Cordon's fix: pre-signed envelopes. Fixed destination, amount, and expiry. The agent gets envelopes — never the key."

### Beat 3 — ARCHITECTURE (sequence window / policy)
"The model proposes from outside the boundary. Deterministic policy checks it; Stellar enforces the sequence fence. No server flag can widen it."

### Beat 4 — ISSUE THE MANDATE (form submit)
"Owner issues a testnet mandate: one amount, three slots, one recipient. Each slot is pre-signed at the next channel sequence, with a commitment hash in MemoHash. Testnet XLM has no monetary value."

### Beat 5 — AGENT PROPOSAL (proposal-only run)
"First up: proposal only, no spending. The agent gets a real goal and makes real tool calls — it discovers the offer, inspects permitted slots, and chooses an offer and a slot. And here's the key part: the host fills in every destination, amount, and asset from the signed mandate and the provider quote. The model can't invent a payment."

### Beat 6 — REAL SETTLEMENT (autonomous execution)
"Now we let it execute. Watch the policy approve the exact signed envelope, and Horizon confirm a real testnet payment on the ledger. The provider checks that transaction on Horizon, then releases a live CoinGecko XLM/USD market snapshot — with a provider-signed delivery receipt and a disclosed Cordon service auditor attestation. No fake API response, no simulated payment. This is a real ledger, and the hash is right there."

### Beat 7 — STELLAR EXPERT (on-chain record)
"Let's open the hash on Stellar Expert. Channel source, exact sequence number, MemoHash commitment, payment operation, ledger — all public. Verification checks that real transaction against the signed mandate, not just what the receipt claims."

### Beat 8 — ADVERSARIAL ATTEMPT (security lab)
"Now the fun part: thirteen attacks. Twelve are executed and blocked; one replay is honestly skipped and proven separately by Horizon's tx_bad_seq. Nothing widened reaches the ledger."

### Beat 9 — REVOCATION (BumpSequence)
"Time to pull the plug. One BumpSequence transaction advances the fence on-chain. Every unspent envelope dies instantly; the settled payment stays settled. That's a Stellar rule, not a Cordon promise."

### Beat 10 — INDEPENDENT VERIFICATION AND CLOSING
"Verified on the ledger. Keyless agents, bounded spend: github.com/HillaryIkhais/cordon. Testnet only."

## Secondary — `demo/cordon-demo-stellar.mp4` (Stellar-focused cut, ~91s)

A distinct Stellar-focused edit from the same recording session.

### Beat S1 — PROBLEM (hero)
"Agents need spending authority on Stellar. A wallet key gives them permanent, unbounded authority. Cordon replaces the key with pre-signed envelopes."

### Beat S2 — MANDATE ISSUANCE (issue form)
"The owner issues a mandate on a dedicated channel account. Each slot is a signed Stellar transaction: fixed destination, fixed amount, expiry, and a 32-byte commitment hash in MemoHash."

### Beat S3 — SEQUENCE FENCE (sequence diagram)
"Every envelope targets the next sequence of the channel source. One BumpSequence fences every unused slot at once — all or nothing, on-chain."

### Beat S4 — LIVE SETTLEMENT (agent execution)
"Here's a real testnet payment from this exact session. The agent holds no private key. The host submits the exact signed envelope after deterministic policy approval, and Horizon confirms it on the ledger. The provider verifies that settlement independently before releasing a live market snapshot with a signed delivery receipt. You can check the transaction hash yourself — channel source, sequence number, MemoHash, destination, amount, and time bounds."

### Beat S5 — STELLAR EXPERT (on-chain record)
"Open the hash on Stellar Expert. Channel source, exact sequence, MemoHash commitment, payment operation, asset, destination, amount, time bounds. Verification checks that real ledger transaction against the signed mandate."

### Beat S6 — REVOCATION AND REPLAY (revoke)
"Now BumpSequence. Unspent envelopes are fenced on-chain; settled payments stay settled. Replaying an unused envelope gives you Horizon's exact tx_bad_seq error — the network enforces it, not a server flag."

### Beat S7 — VERIFICATION AND CLOSING
"Receipt checked against Horizon and the disclosed auditor key. Keyless, fenced, verifiable — Cordon. Testnet only."
