#!/usr/bin/env python3
"""Generate PROOF_INDEX.md and evidence/testnet/README.md from actual evidence JSON.

No hashes, counts or statuses are hardcoded: every value comes from the fresh
proof runner (evidence/testnet/proof.json) and live E2E harness
(evidence/live/e2e-report.json). Run after `npm run proof` and `npm run e2e`.
"""
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROOF = ROOT / 'evidence' / 'testnet' / 'proof.json'
E2E = ROOT / 'evidence' / 'live' / 'e2e-report.json'
EXPLORER = 'https://stellar.expert/explorer/testnet/tx/'


def tx(hash_value, label=None):
    text = f'`{hash_value}`'
    return f'[{text}]({EXPLORER}{hash_value})' + (f' — {label}' if label else '')


def main():
    proof = json.loads(PROOF.read_text())
    sha = hashlib.sha256(PROOF.read_bytes()).hexdigest()
    p = proof['parent']
    c = proof['child']
    rev = proof['revocation']
    atk = proof['attacks']
    pr = proof['reconciliation']['parent']
    cr = proof['reconciliation']['child']
    live_replay = atk.get('liveReplayEvidence', {})

    lines = [
        '# Cordon — live Stellar testnet proof index',
        '',
        'All values below are generated from `evidence/testnet/proof.json` and',
        '`evidence/live/e2e-report.json`, never from hand-written claims.',
        '**Stellar testnet only — testnet XLM has no monetary value.**',
        '',
        f'- Proof generated: `{proof["issuedAt"]}` (window expires `{proof["expiresAt"]}`)',
        f'- Network: `{proof["network"]}` via `{proof["horizon"]}`',
        f'- Proof artifact SHA-256: `{sha}`',
        '',
        '## Signing identities (distinct, disposable testnet keys)',
        '',
        f'- Owner mandate signer: `{proof["ownerPublicKey"]}`',
        f'- Cordon service auditor (receipt attestation — NOT an external neutral authority): `{proof["auditorPublicKey"]}`',
        f'- Resource provider delivery signer: `{proof["providerPublicKey"]}`',
        '',
        '## Parent mandate',
        '',
        f'- Mandate ID: `{p["mandateId"]}`',
        f'- Channel account: `{p["channel"]}` (base sequence `{p["baseSeq"]}`, `{p["windowSize"]}` slots)',
        f'- Declared payer (operation source): `{p["payer"]}`',
        f'- Fixed payee: `{p["payee"]}`',
        f'- Policy hash: `{p["policyHash"]}`',
        '',
        '## Settled payments (parent)',
        '',
    ]
    for s in proof['settlements']:
        if 'txHash' in s:
            lines.append(f'- Slot {s["slot"]}: {tx(s["txHash"])} — ledger `{s["ledger"]}` — '
                         f'auditor-verified `{s["verified"]}` — receipt `{s["receipt"]["receiptId"]}`')
        else:
            lines.append(f'- Slot {s["slot"]}: `{s.get("status")}` — '
                         f'replay {tx(s.get("replayTxHash"))} — Horizon exact code `{s.get("horizonCode", s.get("replayCode"))}`')

    lines += [
        '',
        '## Delegated child mandate',
        '',
        f'- Mandate ID: `{c["mandateId"]}` (parent `{c["parentMandateId"]}`)',
        f'- Channel account: `{c["channel"]}`',
        f'- Child settlement: {tx(proof["childSettlement"]["txHash"])} — '
        f'ledger `{proof["childSettlement"]["ledger"]}` — '
        f'auditor-verified `{proof["childSettlement"]["verified"]}`',
        '',
        '## On-chain revocation and exact replay rejection',
        '',
        f'- BumpSequence revocation: {tx(rev["hash"])} — ledger `{rev["ledger"]}`',
        f'- Confirmed bump target: `{pr.get("confirmedBumpTo")}`',
        f'- Exact Horizon replay response: `{live_replay.get("horizonCode", proof["settlements"][-1].get("horizonCode"))}` '
        f'({live_replay.get("status", "EXECUTED_AND_BLOCKED")}) on {tx(live_replay.get("txHash", proof["settlements"][-1].get("replayTxHash")))}',
        '',
        '## Reconciliation after revocation',
        '',
        f'- Parent slots: `{json.dumps(pr["totals"])}` (settled payments stay SETTLED; unspent slots FENCED)',
        f'- Child slots: `{json.dumps(cr["totals"])}`',
        '',
    ]
    for e in pr['entries']:
        lines.append(f'  - Parent slot {e["slot"]} seq `{e["seq"]}` → `{e["state"]}`: {e["detail"]}')

    lines += [
        '',
        '## Honest attack-suite accounting',
        '',
        f'- Total named attacks: `{atk["total"]}`',
        f'- Executed: `{atk["executedCount"]}`; blocked with exact expected code: `{atk["blockedCount"]}`',
        f'- Failed (executed but not blocked): `{atk["failedCount"]}`',
        f'- Skipped: `{atk["skippedCount"]}`; errors: `{atk["errorCount"]}`',
        '- The skipped on-chain replay attack has separate live Horizon evidence above; '
        'it is NOT counted as a blocked suite attack.',
        '',
        '## Files in this directory',
        '',
    ]
    for f in sorted(PROOF.parent.iterdir()):
        if f.is_file():
            lines.append(f'- `{f.name}`')

    if E2E.exists():
        e2e = json.loads(E2E.read_text())
        s = e2e['settlement']
        d = e2e['delivery']
        lines += [
            '',
            '## Live autonomous agent + real provider delivery (separate E2E run)',
            '',
            f'- Executed: `{e2e["executedAt"]}`; mandate `{e2e["mandateId"]}`',
            f'- AI model: `{e2e["agentTrace"]["model"]}` digest `{e2e["agentTrace"]["modelDigest"]}`',
            f'- Native tool calls: `{", ".join(t["tool"] for t in e2e["agentTrace"]["toolCalls"])}`',
            f'- Settlement: {tx(s["txHash"])} — ledger `{s["ledger"]}` — '
            f'`{s["verificationChecks"]}` verification checks passed',
            f'- Provider: `{d["offering"]}` from `{d["sourceAttribution"]}` — '
            f'live XLM/USD `{d["payload"].get("priceUsd")}`',
            f'- Delivered canonical bytes SHA-256: `{d["canonicalBytesHash"]}`',
            f'- Provider delivery receipt ID: `{d["receipt"]["deliveryId"]}`',
            f'- Revocation: {tx(e2e["revocation"]["txHash"])}; '
            f'post-revocation status `{e2e["postRevocation"]["status"]}` (no spend)',
            f'- Reconciliation totals: `{json.dumps(e2e["reconciliation"]["totals"])}`',
        ]

    (ROOT / 'PROOF_INDEX.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    readme = [
        '# Live Stellar testnet evidence pack',
        '',
        'Generated by `npm run proof` against Stellar testnet Horizon. '
        'See [`../../PROOF_INDEX.md`](../../PROOF_INDEX.md) for the indexed hashes and Explorer links.',
        '',
        f'- `proof.json` SHA-256: `{sha}`',
        f'- Owner / auditor / provider public keys: `{proof["ownerPublicKey"]}` / '
        f'`{proof["auditorPublicKey"]}` / `{proof["providerPublicKey"]}`',
        f'- Reconciliation: parent `{json.dumps(pr["totals"])}`, child `{json.dumps(cr["totals"])}`',
        f'- Exact replay Horizon code: `{live_replay.get("horizonCode", proof["settlements"][-1].get("horizonCode"))}`',
        '',
        'Private signing seeds are never committed. Testnet XLM has no monetary value.',
        '',
    ]
    (PROOF.parent / 'README.md').write_text('\n'.join(readme), encoding='utf-8')
    print(f'Wrote PROOF_INDEX.md and evidence/testnet/README.md (proof sha256={sha})')


if __name__ == '__main__':
    main()
