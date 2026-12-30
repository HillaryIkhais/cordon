# Cordon — final video narration scripts (conversational cut)

Both videos are cut from ONE coherent live Stellar testnet recording session
(`demo/recording/last-run.json` records the exact timeline, mandate, transaction
hash, and ledger). Testnet XLM has no monetary value. All transaction hashes in
the footage are real Horizon submissions from that session.

Voice: Microsoft Edge neural `en-US-AvaNeural` (`edge_tts`, `+20%` rate) — a
conversational, expressive voice, normalised to approximately -16 LUFS with
true peak near -1.5 dBTP. No classic system synthesizer fallback: if the neural
voice is unavailable, regeneration fails loudly.

Burned-in captions are Swiss editorial poster typography (four semantic layout
templates — statement, indexed, split-verb, stamped-alert — with staggered word
reveals, ghost numerals, hairline rules and a sweeping progress rule), rendered
from the measured audio of each beat. `demo/*.srt` contains matching phrase-level
cues. Regenerate with `python3 demo/generate-voiceover.py`, then
`python3 demo/build-video.py`.

## Primary — `demo/cordon-demo-technical.mp4` (Zyrelyx, full walkthrough)

### Beat 1 — THE PROBLEM (hero)
"Hand an AI agent your wallet key and one bad instruction or one stuck loop can spend everything. You can't take back a spending decision you've already trusted."

### Beat 2 — THE SOLUTION (product facts)
"Cordon lets you delegate the purchase without surrendering control of the money. You approve who gets paid, how much, how many times, and for how long. The agent can only use what you approved — it cannot invent a new payment, change who gets paid, or change the amount."

### Beat 3 — HOW IT WORKS (sequence window / policy)
"First, you set the limits. Then the agent buys within those limits. You can cancel the rest and check the result. Technology is what makes this promise trustworthy."

### Beat 4 — SET YOUR LIMITS (form submit)
"You choose: who can be paid, how much each time, how many purchases, and when it expires. Cordon creates your approved window. Testnet XLM has no monetary value."

### Beat 5 — LET IT BUY (proposal-only run)
"The agent gets a real goal and makes real tool calls — it picks what to buy from the live offers, within your approved window. The host ensures it only submits what you already approved. Nothing is invented."

### Beat 6 — REAL PAYMENT (autonomous execution)
"We let it execute. Horizon confirms a real testnet payment on the ledger. The provider verifies that transaction, then releases a live CoinGecko XLM/USD market snapshot — with a provider-signed delivery receipt. This is a real ledger, and the hash is public. No fake. No simulation."

### Beat 7 — PUBLIC RECORD (on-chain record)
"Open the hash on Stellar Expert. Channel source, exact sequence number, payment operation, ledger — everything is public. Independent verification checks that real transaction against your approved limits."

### Beat 8 — STRESS TEST (security lab)
"Now we try to break it. Thirteen attacks. Twelve are stopped; one replay is honestly skipped—the network rejects it. Nothing widened reaches the ledger."

### Beat 9 — STOP THE REST (revoke)
"You cancel every unused permission in one step. The settled payment stays settled. Nothing new can go through. This is how you keep control."

### Beat 10 — CHECK RESULT (verification and closing)
"Verified on the ledger. Your agent made the purchase you approved. You can cancel what wasn't used. You can check what happened. github.com/HillaryIkhais/cordon. Testnet only."

## Secondary — `demo/cordon-demo-stellar.mp4` (Stellar-focused cut, ~91s)

A distinct Stellar-focused edit from the same recording session.

### Beat S1 — THE PROBLEM
"Agents need spending authority. A wallet key gives them permanent, unbounded authority. Cordon replaces the key with your pre-approved limits."

### Beat S2 — SET YOUR LIMITS
"You issue a mandate: who gets paid, how much per purchase, how many purchases, when it expires. Each purchase is a fixed amount to a fixed recipient."

### Beat S3 — THE FENCE
"Each approved purchase happens once, at the next allowed sequence. After you stop the window, unused purchase permissions die instantly — all on chain."

### Beat S4 — REAL PAYMENT + DELIVERED DATA
"Here's a real testnet payment from this exact session. The agent has no private key. After the order approval, Horizon confirms the payment. The seller checks the ledger, then releases the live data with a signed delivery receipt. You can check the transaction hash yourself."

### Beat S5 — PUBLIC LEDGER VS YOUR LIMITS
"Open the hash on Stellar Expert. Channel source, sequence, payment operation, asset, destination, amount. Verification checks that the public ledger fact matches what you approved."

### Beat S6 — CANCELLED ON-CHAIN
"You cancel unused permissions on chain. Settled payments stay settled. Replaying an unused envelope gives Horizon's tx_bad_seq error — the network enforces it."

### Beat S7 — VERIFIED PAYMENT + DELIVERY
"Receipt checked against Horizon and the disclosed auditor key. Keyless agent buying within your limits — Cordon. Testnet only."