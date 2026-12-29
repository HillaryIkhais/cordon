import { verifyMandateSignature, parseEnvelope } from './mandate.ts';
import type {
  Mandate,
  AgentCapability,
  PolicyDecision,
  Rejection,
  ErrorCode,
  PolicyContext,
} from './protocol.ts';
export type { PolicyContext } from './protocol.ts';

export const POLICY_ORDER = [
  'MANDATE_SIGNATURE',
  'EXPIRY',
  'CHANNEL_FENCE',
  'SLOT_RANGE',
  'SLOT_UNUSED',
  'PAYEE_ALLOWED',
  'AMOUNT_MATCH',
  'ENVELOPE_INTEGRITY',
  'COMMITMENT_BIND',
  'PARENT_ACTIVE',
  'RATE_LIMIT',
] as const;

function rejection(
  code: ErrorCode,
  message: string,
  retryable = false,
  nextAction: string,
): Rejection {
  return { ok: false, code, message, retryable, nextAction };
}

export function evaluateRequest(ctx: PolicyContext): PolicyDecision {
  const { capability, slot, nowSeconds, clock, channelSequence, usedSlots = [] } = ctx;
  const mandate = capability.mandate;
  const now = clock ? clock() : nowSeconds ?? Math.floor(Date.now() / 1000);

  // 0 UNIT GUARD — Stellar time bounds and mandate.maxTime are Unix seconds.
  // A millisecond timestamp (~1.79e12) must never be accepted as "now"; fail closed.
  if (!Number.isFinite(now) || now < 0 || now > 100_000_000_000) {
    return rejection(
      'TIMESTAMP_UNIT_INVALID',
      `nowSeconds=${now} is not a valid Unix-seconds timestamp (milliseconds are not accepted)`,
      false,
      'Pass Unix seconds via nowSeconds or an injectable clock returning seconds',
    );
  }

  // 1 MANDATE_SIGNATURE
  if (!verifyMandateSignature(mandate)) {
    return rejection(
      'MANDATE_SIGNATURE_INVALID',
      'Mandate owner signature invalid — authority not established',
      false,
      'Re-issue the mandate with a valid owner signature',
    );
  }

  // 2 EXPIRY — now and maxTime are both Unix seconds
  if (now > mandate.maxTime) {
    return rejection(
      'MANDATE_EXPIRED',
      `Mandate expired at ${mandate.expiresAt} (nowSeconds=${now}, maxTime=${mandate.maxTime})`,
      false,
      'Issue a new mandate with a later expiry',
    );
  }

  // 3 CHANNEL_FENCE — fenced once the channel sequence reaches or passes this
  // slot's sequence. Out-of-range slots are handled by SLOT_RANGE (#4), so a
  // missing commitment is skipped here.
  const fenceCommitment = mandate.commitments.find((x) => x.slot === slot);
  if (fenceCommitment && BigInt(channelSequence) >= BigInt(fenceCommitment.seq)) {
    return rejection(
      'CHANNEL_FENCED',
      'Channel sequence has been bumped past this slot — mandate window revoked',
      false,
      'Issue a new mandate',
    );
  }

  // 4 SLOT_RANGE
  if (
    !Number.isFinite(slot) ||
    !Number.isInteger(slot) ||
    slot < 1 ||
    slot > mandate.windowSize
  ) {
    return rejection(
      'SLOT_OUT_OF_RANGE',
      `Slot ${slot} outside mandate window 1..${mandate.windowSize}`,
      false,
      `Use a slot between 1 and ${mandate.windowSize}`,
    );
  }

  const commitment = commitmentForSlot(mandate, slot);

  // 5 SLOT_UNUSED
  if (usedSlots.includes(slot)) {
    return rejection(
      'SLOT_ALREADY_USED',
      `Slot ${slot} already spent`,
      false,
      'Use an unused slot',
    );
  }

  const { requestedAmountStroops, requestedDestination } = ctx;

  // 6 PAYEE_ALLOWED
  if (requestedDestination && requestedDestination !== commitment.destination) {
    if (!mandate.payees.includes(requestedDestination)) {
      return rejection(
        'PAYEE_NOT_ALLOWED',
        `Destination ${requestedDestination} not in mandate payee list`,
        false,
        `Pay one of: ${mandate.payees.join(', ')}`,
      );
    }
    return rejection(
      'PAYEE_NOT_ALLOWED',
      `Slot ${slot} is bound to ${commitment.destination}, not ${requestedDestination}`,
      false,
      `Pay ${commitment.destination} for slot ${slot}`,
    );
  }

  // 7 AMOUNT_MATCH
  if (requestedAmountStroops && requestedAmountStroops !== commitment.amountStroops) {
    return rejection(
      'AMOUNT_EXCEEDS_SLOT',
      `Requested ${requestedAmountStroops} stroops, slot allows ${commitment.amountStroops}`,
      false,
      `Pay exactly ${commitment.amountStroops} stroops`,
    );
  }

  // 8 ENVELOPE_INTEGRITY
  const parsed = parseEnvelope(
    capability.envelopes[slot - 1],
    mandate.channel,
    mandate.payer,
  );
  if (!parsed.signaturesValid) {
    return rejection(
      'ENVELOPE_TAMPERED',
      'Envelope channel/payer signatures invalid — XDR was modified',
      false,
      'Re-issue the mandate',
    );
  }

  // 9 COMMITMENT_BIND — exact XDR binding to the signed commitment
  if (
    parsed.memoHex !== commitment.commitmentHash ||
    parsed.seq !== commitment.seq ||
    parsed.source !== mandate.channel ||
    parsed.maxTime !== mandate.maxTime ||
    !parsed.payment ||
    parsed.payment.source !== mandate.payer ||
    parsed.payment.asset !== mandate.asset ||
    parsed.payment.destination !== commitment.destination ||
    parsed.payment.amountStroops !== commitment.amountStroops
  ) {
    return rejection(
      'COMMITMENT_MISMATCH',
      'Envelope does not match the signed commitment for this slot',
      false,
      'Re-issue the mandate',
    );
  }

  // 10 PARENT_ACTIVE / DELEGATION_WIDENING
  if (ctx.parentRevoked === true) {
    return rejection(
      'PARENT_REVOKED',
      'Parent mandate revoked — child authority cascade-revoked',
      false,
      'Issue a new independent mandate',
    );
  }
  if (ctx.delegation && !ctx.delegation.ok) {
    const code = ctx.delegation.code ?? 'DELEGATION_WIDENING';
    return rejection(
      code === 'PARENT_REVOKED' || code === 'MANDATE_EXPIRED' || code === 'BUDGET_EXCEEDED'
        ? code
        : 'DELEGATION_WIDENING',
      ctx.delegation.message ?? 'Delegation constraint violated',
      false,
      'Issue a new independent mandate within ancestor limits',
    );
  }

  // 11 RATE_LIMIT
  if ((ctx.recentRequests ?? 0) > 8) {
    return rejection(
      'RATE_LIMIT_EXCEEDED',
      'Too many recent requests',
      false,
      'Retry after the cooldown window',
    );
  }

  return {
    ok: true,
    slot,
    envelopeXdr: capability.envelopes[slot - 1],
    commitmentHash: commitment.commitmentHash,
    destination: commitment.destination,
    amountStroops: commitment.amountStroops,
  };
}

function commitmentForSlot(mandate: Mandate, slot: number) {
  const c = mandate.commitments.find((x) => x.slot === slot);
  if (!c) throw new Error(`No commitment for slot ${slot}`);
  return c;
}
