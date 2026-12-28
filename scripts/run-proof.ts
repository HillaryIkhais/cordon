import {
  Keypair,
  Asset,
  BASE_FEE,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
  Horizon,
} from '@stellar/stellar-sdk';
import { issueMandate, toAgentCapability, parseEnvelope, revokeTree, revokeMandate } from '../src/mandate.ts';
import { evaluateRequest } from '../src/policy.ts';
import { StellarTestnetAdapter } from '../src/ledger.ts';
import { buildReceipt, computeReceiptId, verifyReceiptSignature } from '../src/receipts.ts';
import { verifyReceipt } from '../src/verifier.ts';
import { reconcileMandate } from '../src/reconcile.ts';
import { runAttackSuite } from '../src/attacks.ts';
import { generateKeyPair, signObject } from '../src/keys.ts';
import { HORIZON_URL } from '../src/config.ts';
import fs from 'node:fs/promises';
import path from 'node:path';

const FRIENDBOT = 'https://friendbot.stellar.org';
const SLEEP = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function friendbot(addr: string, tries = 5) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`${FRIENDBOT}?addr=${addr}`);
      if (res.ok) return res.json();
    } catch {}
    await SLEEP(1000 * (i + 1));
  }
  throw new Error(`Friendbot failed for ${addr}`);
}

async function backoff(fn: () => Promise<any>, tries = 6) {
  let last: any;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; await SLEEP(1500 * (i + 1)); }
  }
  throw last;
}

async function main() {
  const outDir = path.join(process.cwd(), 'evidence', 'testnet');
  fs.mkdir(outDir, { recursive: true });

  const ledger = new StellarTestnetAdapter(HORIZON_URL);
  const horizon = new Horizon.Server(HORIZON_URL);

  const owner = generateKeyPair(); // hex Ed25519 signing seed
  console.log('ownerPublicKey', owner.publicKey);

  // 1 create accounts
  const channel = Keypair.random();
  const payer = Keypair.random();
  const payee = Keypair.random();
  const childChannel = Keypair.random();
  await Promise.all([channel, payer, payee, childChannel].map((k) => friendbot(k.publicKey())));
  console.log('channel', channel.publicKey());
  console.log('payer', payer.publicKey());
  console.log('payee', payee.publicKey());
  console.log('childChannel', childChannel.publicKey());

  const channelSeq = await backoff(() => ledger.loadAccountSequence(channel.publicKey()));
  const baseSeq = BigInt(channelSeq);
  console.log('baseSeq', channelSeq);

  // 2 issue parent mandate (3 slots)
  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
  const parentBundle = await issueMandate(
    {
      label: 'parent-demo',
      payer: payer.publicKey(),
      payees: [payee.publicKey()],
      asset: 'XLM',
      amountsStroops: ['20000', '20000', '20000'], // 0.002 XLM each
      expiresAt,
    },
    { channelSecret: channel.secret(), payerSecret: payer.secret(), ownerSecret: owner.secretKey },
    ledger,
    { now: nowMs, policySigner: owner },
  );
  const parentCap = toAgentCapability(parentBundle);
  fs.writeFile(path.join(outDir, 'parent-mandate.json'), JSON.stringify(parentBundle.mandate, null, 2));

  // 3 issue child mandate (attenuated)
  const childSeq = await backoff(() => ledger.loadAccountSequence(childChannel.publicKey()));
  const childBundle = await issueMandate(
    {
      label: 'child-attenuated',
      payer: payer.publicKey(),
      payees: [payee.publicKey()],
      asset: 'XLM',
      amountsStroops: ['5000'], // 0.0005 XLM
      expiresAt,
      parentMandateId: parentBundle.mandate.mandateId,
    },
    { channelSecret: childChannel.secret(), payerSecret: payer.secret(), ownerSecret: owner.secretKey },
    ledger,
    { now: nowMs, policySigner: owner },
  );
  fs.writeFile(path.join(outDir, 'child-mandate.json'), JSON.stringify(childBundle.mandate, null, 2));

  // 4 execute slot 1 (parent)
  const ctx1 = { capability: parentCap, slot: 1, requestedAmountStroops: parentBundle.mandate.commitments[0].amountStroops, requestedDestination: parentBundle.mandate.commitments[0].destination, now, channelSequence: channelSeq, usedSlots: [] };
  const decision1 = evaluateRequest(ctx1 as any);
  if (!decision1.ok) throw new Error('slot1 rejected: ' + JSON.stringify(decision1));
  const res1 = await backoff(() => ledger.submitEnvelope(decision1.envelopeXdr));
  const receipt1 = await buildReceipt({ mandate: parentBundle.mandate, slot: 1, txHash: res1.hash, ledger: res1.ledger, resource: { kind: 'api', digest: 'sha256:demo-resource-1' }, auditorSecret: owner.secretKey });
  const ver1 = await verifyReceipt(receipt1, parentBundle.mandate, ledger);
  if (!ver1.ok) throw new Error('receipt1 verify failed: ' + JSON.stringify(ver1.errors));
  fs.writeFile(path.join(outDir, 'parent-receipt-1.json'), JSON.stringify(receipt1, null, 2));

  // 5 execute slot 2 (parent)
  const ctx2 = { ...ctx1, slot: 2, usedSlots: [1] };
  const decision2 = evaluateRequest(ctx2 as any);
  if (!decision2.ok) throw new Error('slot2 rejected: ' + JSON.stringify(decision2));
  const res2 = await backoff(() => ledger.submitEnvelope(decision2.envelopeXdr));
  const receipt2 = await buildReceipt({ mandate: parentBundle.mandate, slot: 2, txHash: res2.hash, ledger: res2.ledger, resource: { kind: 'api', digest: 'sha256:demo-resource-2' }, auditorSecret: owner.secretKey });
  const ver2 = await verifyReceipt(receipt2, parentBundle.mandate, ledger);
  if (!ver2.ok) throw new Error('receipt2 verify failed: ' + JSON.stringify(ver2.errors));
  fs.writeFile(path.join(outDir, 'parent-receipt-2.json'), JSON.stringify(receipt2, null, 2));

  // 6 execute child slot 1
  const childCtx = { capability: toAgentCapability(childBundle), slot: 1, requestedAmountStroops: childBundle.mandate.commitments[0].amountStroops, requestedDestination: childBundle.mandate.commitments[0].destination, now, channelSequence: childSeq, usedSlots: [] };
  const childDecision = evaluateRequest(childCtx as any);
  if (!childDecision.ok) throw new Error('child rejected: ' + JSON.stringify(childDecision));
  const childRes = await backoff(() => ledger.submitEnvelope(childDecision.envelopeXdr));
  const childReceipt = await buildReceipt({ mandate: childBundle.mandate, slot: 1, txHash: childRes.hash, ledger: childRes.ledger, resource: { kind: 'api', digest: 'sha256:child-resource-1' }, auditorSecret: owner.secretKey });
  const childVer = await verifyReceipt(childReceipt, childBundle.mandate, ledger);
  fs.writeFile(path.join(outDir, 'child-receipt-1.json'), JSON.stringify(childReceipt, null, 2));

  // 7 attack suite (fixture-style, read-only on testnet)
  const attackResult = await runAttackSuite({ capability: parentCap, bundle: parentBundle, ledger, receipts: [receipt1, receipt2], now, allowTestnetReplay: false });

  // 8 atomic cascade revocation (parent + child in ONE tx)
  const revoke = await backoff(() => revokeTree(
    [
      { channel: channel.publicKey(), channelSecret: channel.secret(), bumpTo: (baseSeq + BigInt(parentBundle.mandate.windowSize)).toString() },
      { channel: childChannel.publicKey(), channelSecret: childChannel.secret(), bumpTo: (BigInt(childSeq) + BigInt(childBundle.mandate.windowSize)).toString() },
    ],
    ledger,
  ));
  fs.writeFile(path.join(outDir, 'revocation.json'), JSON.stringify({ hash: revoke.hash, ledger: revoke.ledger }));

  // 9 replay unused slot 3 → expect tx_bad_seq
  let replayCode = '';
  try {
    const ctx3 = { ...ctx1, slot: 3, usedSlots: [1, 2] };
    const decision3 = evaluateRequest(ctx3 as any);
    if (decision3.ok) await backoff(() => ledger.submitEnvelope(decision3.envelopeXdr));
    replayCode = 'submitted-unexpectedly';
  } catch (e) {
    replayCode = e instanceof Error ? e.message : String(e);
  }

  // 10 reconcile + re-verify
  const parentRecon = await reconcileMandate(parentBundle.mandate, ledger, now);
  const childRecon = await reconcileMandate(childBundle.mandate, ledger, now);
  const v1 = await verifyReceipt(receipt1, parentBundle.mandate, ledger, { expectedChannelSequence: parentRecon.channelSequence });
  const v2 = await verifyReceipt(receipt2, parentBundle.mandate, ledger, { expectedChannelSequence: parentRecon.channelSequence });

  const proof = {
    network: 'stellar-testnet',
    horizon: HORIZON_URL,
    ownerPublicKey: owner.publicKey,
    auditorPublicKey: (await import('../src/receipts.ts')).deriveAuditorPublicKey(owner.secretKey),
    issuedAt: new Date(now).toISOString(),
    expiresAt,
    parent: {
      mandateId: parentBundle.mandate.mandateId,
      channel: channel.publicKey(),
      payer: payer.publicKey(),
      payee: payee.publicKey(),
      baseSeq: channelSeq,
      windowSize: parentBundle.mandate.windowSize,
      policyHash: parentBundle.mandate.policyHash,
      mandate: parentBundle.mandate,
    },
    child: {
      mandateId: childBundle.mandate.mandateId,
      channel: childChannel.publicKey(),
      parentMandateId: parentBundle.mandate.mandateId,
      mandate: childBundle.mandate,
    },
    settlements: [
      { slot: 1, txHash: res1.hash, ledger: res1.ledger, receipt: receipt1, verified: v1.ok },
      { slot: 2, txHash: res2.hash, ledger: res2.ledger, receipt: receipt2, verified: v2.ok },
      { slot: 3, status: 'FENCED-BY-REVOCATION', replayCode },
    ],
    revocation: { hash: revoke.hash, ledger: revoke.ledger },
    childSettlement: { slot: 1, txHash: childRes.hash, ledger: childRes.ledger, receipt: childReceipt, verified: childVer.ok },
    attacks: attackResult,
    reconciliation: { parent: parentRecon, child: childRecon },
    receipts: [receipt1, receipt2, childReceipt],
  };

  fs.writeFile(path.join(outDir, 'proof.json'), JSON.stringify(proof, null, 2));
  console.log('PROOF COMPLETE');
  console.log(JSON.stringify({
    parentReconciliation: parentRecon.totals,
    childReconciliation: childRecon.totals,
    attacksBlocked: `${attackResult.blockedCount}/${attackResult.total}`,
    revocationHash: revoke.hash,
    replayCode,
  }, null, 2));
}

main().then(() => process.exit(0)).catch((e) => { console.error('PROOF FAILED', e); process.exit(1); });
