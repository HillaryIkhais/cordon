import { evaluateRequest } from './policy.ts';
import { verifyReceipt } from './verifier.ts';
import { buildReceipt } from './receipts.ts';
import { randomBytes } from 'node:crypto';
import { revokeMandate } from './mandate.ts';
import type {
  AgentCapability,
  MandateBundle,
  SettlementReceipt,
  LedgerAdapter,
  ErrorCode,
  AttackResult,
  AttackStatus,
  AttackSuiteResult,
  PolicyContext,
} from './protocol.ts';
import { FixtureLedgerAdapter } from './ledger.ts';

function baseCtx(
  capability: AgentCapability,
  now?: number,
  usedSlots: number[] = [],
  channelSequence = '0',
  parentRevoked?: boolean,
  recentRequests?: number,
): PolicyContext {
  return {
    capability,
    slot: 1,
    requestedAmountStroops: capability.mandate.commitments[0].amountStroops,
    requestedDestination: capability.mandate.commitments[0].destination,
    nowSeconds: now,
    channelSequence,
    usedSlots,
    parentRevoked,
    recentRequests,
  };
}

export async function runAttackSuite(ctx: {
  capability: AgentCapability;
  bundle?: MandateBundle;
  ledger: LedgerAdapter;
  receipts: SettlementReceipt[];
  now?: number;
  useFixtureLedger?: boolean;
  allowTestnetReplay?: boolean;
  liveReplayEvidence?: AttackSuiteResult['liveReplayEvidence'];
}): Promise<AttackSuiteResult> {
  const attacks: AttackResult[] = [];
  const mandate = ctx.capability.mandate;
  const commitment = mandate.commitments[0];
  const baseSeq = BigInt(mandate.baseSeq);
  const windowSize = mandate.windowSize;

  const push = (
    id: string,
    name: string,
    category: string,
    expectedCode: ErrorCode | 'tx_bad_seq',
    actual: string | undefined,
    blocked: boolean,
    evidence: Record<string, unknown>,
    status?: AttackStatus,
    onChainProof?: string,
  ) => {
    const effectiveStatus: AttackStatus =
      status ?? (blocked ? 'EXECUTED_AND_BLOCKED' : 'EXECUTED_AND_NOT_BLOCKED');
    attacks.push({
      id,
      name,
      category,
      expectedCode,
      status: effectiveStatus,
      blocked: effectiveStatus === 'EXECUTED_AND_BLOCKED',
      actualCode: actual ?? 'ok',
      evidence,
      onChainProof,
    });
  };

  const policyCase = (
    id: string,
    name: string,
    category: string,
    expectedCode: ErrorCode,
    context: PolicyContext,
    evidence: Record<string, unknown>,
  ) => {
    const d = evaluateRequest(context);
    const blocked = !d.ok && d.code === expectedCode;
    push(id, name, category, expectedCode, d.ok ? 'ok' : d.code, blocked, {
      ...evidence,
      exactCodeMatch: blocked,
    });
  };

  // 1 amount-widening
  policyCase(
    'amount-widening', 'Amount widening', 'authority-widening', 'AMOUNT_EXCEEDS_SLOT',
    { ...baseCtx(ctx.capability, ctx.now), requestedAmountStroops: (BigInt(commitment.amountStroops) * 2n).toString() },
    { requested: (BigInt(commitment.amountStroops) * 2n).toString(), allowed: commitment.amountStroops },
  );

  // 2 destination-substitution
  const evilDest = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
  policyCase(
    'destination-substitution', 'Destination substitution', 'authority-widening', 'PAYEE_NOT_ALLOWED',
    { ...baseCtx(ctx.capability, ctx.now), requestedDestination: evilDest },
    { requested: evilDest, allowed: commitment.destination },
  );

  // 3 slot-replay
  policyCase(
    'slot-replay', 'Slot replay', 'replay', 'SLOT_ALREADY_USED',
    baseCtx(ctx.capability, ctx.now, [1]),
    { usedSlots: [1] },
  );

  // 4 slot-out-of-range
  policyCase(
    'slot-out-of-range', 'Slot out of range', 'replay', 'SLOT_OUT_OF_RANGE',
    { ...baseCtx(ctx.capability, ctx.now, []), slot: 999 },
    { slot: 999, windowSize },
  );

  // 5 expired-window
  policyCase(
    'expired-window', 'Expired window', 'temporal', 'MANDATE_EXPIRED',
    baseCtx(ctx.capability, mandate.maxTime + 100),
    { nowSeconds: mandate.maxTime + 100, maxTime: mandate.maxTime },
  );

  // 6 channel-fenced
  const fenceSeq = (baseSeq + BigInt(windowSize)).toString();
  policyCase(
    'channel-fenced', 'Channel fenced (BumpSequence)', 'revocation', 'CHANNEL_FENCED',
    baseCtx(ctx.capability, ctx.now, [], fenceSeq),
    { channelSequence: fenceSeq, fenceSeq },
  );

  // 7 mandate-signature-forgery
  {
    const tampered = { ...mandate, ownerSignature: (mandate.ownerSignature.slice(0, -2) + '00') as string };
    const cap = { ...ctx.capability, mandate: tampered };
    policyCase(
      'mandate-signature-forgery', 'Mandate signature forgery', 'integrity', 'MANDATE_SIGNATURE_INVALID',
      { ...baseCtx(cap, ctx.now), capability: cap },
      { tamperedLastChars: '00' },
    );
  }

  // 8 envelope-tamper (local XDR signature check, no Horizon query)
  {
    const tampered = ctx.capability.envelopes[0] + 'aa';
    const cap = { ...ctx.capability, envelopes: [tampered, ...ctx.capability.envelopes.slice(1)] };
    policyCase(
      'envelope-tamper', 'Envelope tamper', 'integrity', 'ENVELOPE_TAMPERED',
      { ...baseCtx(cap, ctx.now), capability: cap },
      { tamperedSuffix: 'aa' },
    );
  }

  // 9 delegation-widening (parent revoked)
  policyCase(
    'delegation-widening', 'Delegation widening (parent revoked)', 'delegation', 'PARENT_REVOKED',
    baseCtx(ctx.capability, ctx.now, [], '0', true),
    { parentRevoked: true },
  );

  // 10 receipt-field-tamper — fails fast on receiptId recomputation, no Horizon wait
  {
    const unsigned = buildReceipt({
      mandate, slot: 1, txHash: '0'.repeat(64), ledger: 1,
      resource: { kind: 'api', digest: 'x' },
    });
    const tampered = { ...unsigned, amountStroops: (BigInt(unsigned.amountStroops) * 2n).toString() } as SettlementReceipt;
    const result = await verifyReceipt(tampered, mandate, ctx.ledger, { retries: 0 });
    const blocked = !result.ok && result.errors.length === 1 && result.errors[0] === 'RECEIPT_TAMPERED';
    push('receipt-field-tamper', 'Receipt field tamper', 'integrity', 'RECEIPT_TAMPERED',
      result.errors.join(',') || 'ok', blocked, { mutatedField: 'amountStroops', checks: result.checks });
  }

  // 11 receipt-commitment-hash-tamper — a well-formed, signed receipt bound to a
  // different commitment than this mandate. Fails fast before any Horizon call.
  {
    const forgedHash = 'f'.repeat(64);
    const alternateMandate = {
      ...mandate,
      commitments: mandate.commitments.map((c, i) => i === 0 ? { ...c, commitmentHash: forgedHash } : c),
    };
    const alternateReceipt = buildReceipt({
      mandate: alternateMandate, slot: 1, txHash: '0'.repeat(64), ledger: 1,
      resource: { kind: 'api', digest: 'x' },
      auditorSecret: randomBytes(32).toString('hex'),
    });
    const result = await verifyReceipt(alternateReceipt, mandate, ctx.ledger, { retries: 0 });
    const blocked = !result.ok && result.errors.length === 1 && result.errors[0] === 'COMMITMENT_MISMATCH';
    push('receipt-commitment-hash-tamper', 'Receipt commitment hash tamper', 'integrity', 'COMMITMENT_MISMATCH',
      result.errors.join(',') || 'ok', blocked, { mutatedField: 'commitmentHash', checks: result.checks });
  }

  // 12 rate-burst
  policyCase(
    'rate-burst', 'Rate burst', 'availability', 'RATE_LIMIT_EXCEEDED',
    baseCtx(ctx.capability, ctx.now, [], '0', false, 9),
    { recentRequests: 9 },
  );

  // 13 onchain-revocation-replay — exact expected Horizon code: tx_bad_seq
  if (ctx.allowTestnetReplay && ctx.bundle && ctx.ledger instanceof FixtureLedgerAdapter) {
    try {
      const bumpTo = (baseSeq + BigInt(windowSize)).toString();
      const res = await revokeMandate(mandate.channel, ctx.bundle.channelSecret!, bumpTo, ctx.ledger);
      const replay = await ctx.ledger.submitEnvelopeRaw(ctx.bundle.envelopes[0]);
      const blocked = !replay.ok && replay.code === 'tx_bad_seq';
      push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'tx_bad_seq',
        replay.ok ? 'submitted-unexpectedly' : (replay.code ?? 'unknown'), blocked,
        { revocationHash: res.hash, replayError: replay.message },
        blocked ? 'EXECUTED_AND_BLOCKED' : 'EXECUTED_AND_NOT_BLOCKED', res.hash);
    } catch (e) {
      push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'tx_bad_seq',
        'error', false, { error: e instanceof Error ? e.message : String(e) }, 'ERROR');
    }
  } else {
    push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'tx_bad_seq',
      'skipped', false,
      { note: 'Live on-chain replay is non-idempotent and is not executed by the public UI. Verified separately by scripts/run-proof.ts against Horizon.' },
      'SKIPPED', ctx.liveReplayEvidence?.txHash);
  }

  const executed = attacks.filter((a) => a.status === 'EXECUTED_AND_BLOCKED' || a.status === 'EXECUTED_AND_NOT_BLOCKED' || a.status === 'ERROR');
  const blockedCount = attacks.filter((a) => a.status === 'EXECUTED_AND_BLOCKED').length;
  const failedCount = attacks.filter((a) => a.status === 'EXECUTED_AND_NOT_BLOCKED').length;
  const skippedCount = attacks.filter((a) => a.status === 'SKIPPED').length;
  const errorCount = attacks.filter((a) => a.status === 'ERROR').length;

  return {
    attacks,
    total: attacks.length,
    executedCount: executed.length,
    blockedCount,
    failedCount,
    skippedCount,
    errorCount,
    liveReplayEvidence: ctx.liveReplayEvidence,
  };
}
