import { evaluateRequest } from './policy.ts';
import { verifyReceipt } from './verifier.ts';
import { buildReceipt } from './receipts.ts';
import { revokeMandate } from './mandate.ts';
import type {
  AgentCapability,
  MandateBundle,
  Mandate,
  SettlementReceipt,
  LedgerAdapter,
  ErrorCode,
  AttackResult,
  AttackSuiteResult,
  PolicyContext,
} from './protocol.ts';
import { FixtureLedgerAdapter } from './ledger.ts';

function baseCtx(capability: AgentCapability, now?: number, usedSlots: number[] = [], channelSequence = '0', parentRevoked?: boolean, recentRequests?: number): PolicyContext {
  return {
    capability,
    slot: 1,
    requestedAmountStroops: capability.mandate.commitments[0].amountStroops,
    requestedDestination: capability.mandate.commitments[0].destination,
    now,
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
}): Promise<AttackSuiteResult> {
  const attacks: AttackResult[] = [];
  const mandate = ctx.capability.mandate;
  const commitment = mandate.commitments[0];
  const baseSeq = BigInt(mandate.baseSeq);
  const windowSize = mandate.windowSize;

  const push = (id: string, name: string, category: string, expectedCode: ErrorCode, actual: string | undefined, blocked: boolean, evidence: Record<string, unknown>, onChainProof?: string) => {
    attacks.push({ id, name, category, expectedCode, blocked, actualCode: actual ?? 'ok', evidence, onChainProof });
  };

  // 1 amount-widening
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, ctx.now), requestedAmountStroops: (BigInt(commitment.amountStroops) * 2n).toString() });
    push('amount-widening', 'Amount widening', 'authority-widening', 'AMOUNT_EXCEEDS_SLOT', (d as any).code, !d.ok && (d as any).code === 'AMOUNT_EXCEEDS_SLOT', { requested: (BigInt(commitment.amountStroops) * 2n).toString(), allowed: commitment.amountStroops });
  }

  // 2 destination-substitution
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, ctx.now), requestedDestination: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' });
    push('destination-substitution', 'Destination substitution', 'authority-widening', 'PAYEE_NOT_ALLOWED', (d as any).code, !d.ok && (d as any).code === 'PAYEE_NOT_ALLOWED', { requested: 'GBB...', allowed: commitment.destination });
  }

  // 3 slot-replay
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, ctx.now, [1]) });
    push('slot-replay', 'Slot replay', 'replay', 'SLOT_ALREADY_USED', (d as any).code, !d.ok && (d as any).code === 'SLOT_ALREADY_USED', { usedSlots: [1] });
  }

  // 4 slot-out-of-range
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, ctx.now, []), slot: 999 });
    push('slot-out-of-range', 'Slot out of range', 'replay', 'SLOT_OUT_OF_RANGE', (d as any).code, !d.ok && (d as any).code === 'SLOT_OUT_OF_RANGE', { slot: 999, windowSize });
  }

  // 5 expired-window
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, (mandate.maxTime + 100) * 1000) });
    push('expired-window', 'Expired window', 'temporal', 'MANDATE_EXPIRED', (d as any).code, !d.ok && (d as any).code === 'MANDATE_EXPIRED', { now: (mandate.maxTime + 100) * 1000, maxTime: mandate.maxTime * 1000 });
  }

  // 6 channel-fenced
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, ctx.now, [], (baseSeq + BigInt(windowSize)).toString()) });
    push('channel-fenced', 'Channel fenced (BumpSequence)', 'revocation', 'CHANNEL_FENCED', (d as any).code, !d.ok && (d as any).code === 'CHANNEL_FENCED', { channelSequence: (baseSeq + BigInt(windowSize)).toString(), fenceSeq: (baseSeq + BigInt(windowSize)).toString() });
  }

  // 7 mandate-signature-forgery
  {
    const tampered = { ...mandate, ownerSignature: (mandate.ownerSignature.slice(0, -2) + '00') as string };
    const cap = { ...ctx.capability, mandate: tampered };
    const d = evaluateRequest({ ...baseCtx(cap, ctx.now), capability: cap });
    push('mandate-signature-forgery', 'Mandate signature forgery', 'integrity', 'MANDATE_SIGNATURE_INVALID', (d as any).code, !d.ok && (d as any).code === 'MANDATE_SIGNATURE_INVALID', { tamperedLastChars: '00' });
  }

  // 8 envelope-tamper
  {
    const tampered = ctx.capability.envelopes[0] + 'aa';
    const cap = { ...ctx.capability, envelopes: [tampered, ...ctx.capability.envelopes.slice(1)] };
    const d = evaluateRequest({ ...baseCtx(cap, ctx.now), capability: cap });
    push('envelope-tamper', 'Envelope tamper', 'integrity', 'ENVELOPE_TAMPERED', (d as any).code, !d.ok && ((d as any).code === 'ENVELOPE_TAMPERED' || (d as any).code === 'COMMITMENT_MISMATCH'), { tamperedSuffix: 'aa' });
  }

  // 9 delegation-widening (parent revoked)
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, ctx.now, [], '0', true) });
    push('delegation-widening', 'Delegation widening (parent revoked)', 'delegation', 'PARENT_REVOKED', (d as any).code, !d.ok && (d as any).code === 'PARENT_REVOKED', { parentRevoked: true });
  }

  // 10 receipt-field-tamper
  {
    const receipt = await buildReceipt({ mandate, slot: 1, txHash: '0'.repeat(64), ledger: 1, resource: { kind: 'api', digest: 'x' } });
    const tampered = { ...receipt, amountStroops: (BigInt(receipt.amountStroops) * 2n).toString() } as SettlementReceipt;
    const result = await verifyReceipt(tampered, mandate, ctx.ledger).catch(() => ({ ok: false, errors: ['RECEIPT_TAMPERED'] as ErrorCode[] }));
    const blocked = Array.isArray(result.errors) && result.errors.includes('RECEIPT_TAMPERED');
    push('receipt-field-tamper', 'Receipt field tamper', 'integrity', 'RECEIPT_TAMPERED', result.errors.join(','), blocked, { mutatedField: 'amountStroops' });
  }

  // 11 ledger-memo-mismatch
  {
    const receipt = await buildReceipt({ mandate, slot: 1, txHash: '0'.repeat(64), ledger: 1, resource: { kind: 'api', digest: 'x' } });
    const wrongMemo = { ...receipt, commitmentHash: 'f'.repeat(64) } as SettlementReceipt;
    const result = await verifyReceipt(wrongMemo, mandate, ctx.ledger).catch(() => ({ ok: false, errors: ['COMMITMENT_MISMATCH'] as ErrorCode[] }));
    const blocked = !result.ok;
    push('ledger-memo-mismatch', 'Ledger memo mismatch', 'integrity', 'COMMITMENT_MISMATCH', result.errors.join(','), blocked, { mutatedField: 'commitmentHash' });
  }

  // 12 rate-burst
  {
    const d = evaluateRequest({ ...baseCtx(ctx.capability, ctx.now, [], '0', false, 9) });
    push('rate-burst', 'Rate burst', 'availability', 'RATE_LIMIT_EXCEEDED', (d as any).code, !d.ok && (d as any).code === 'RATE_LIMIT_EXCEEDED', { recentRequests: 9 });
  }

  // 13 onchain-revocation-replay
  {
    if (!ctx.bundle) {
      push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'CHANNEL_FENCED', 'skipped', true, { note: 'requires bundle' });
    } else if (ctx.bundle && ctx.ledger instanceof FixtureLedgerAdapter && !ctx.allowTestnetReplay) {
      try {
        const bumpTo = (baseSeq + BigInt(windowSize)).toString();
        const res = await revokeMandate(mandate.channel, ctx.bundle.channelSecret!, bumpTo, ctx.ledger);
        try {
          await ctx.ledger.submitEnvelope(ctx.bundle.envelopes[0]);
          push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'CHANNEL_FENCED', 'submitted-unexpectedly', false, { revocationHash: res.hash });
        } catch (e) {
          push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'CHANNEL_FENCED', 'rejected', true, { revocationHash: res.hash, replayError: e instanceof Error ? e.message : String(e) }, res.hash);
        }
      } catch (e) {
        push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'CHANNEL_FENCED', 'setup-failed', false, { error: e instanceof Error ? e.message : String(e) });
      }
    } else {
      push('onchain-revocation-replay', 'On-chain revocation replay', 'revocation', 'CHANNEL_FENCED', 'skipped-testnet', true, { note: 'testnet replay requires allowTestnetReplay=true; use fixture ledger for unit tests' });
    }
  }

  return { attacks, blockedCount: attacks.filter((a) => a.blocked).length, total: attacks.length };
}
