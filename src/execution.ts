import { z } from 'zod';
import { evaluateRequest } from './policy.ts';
import { buildReceipt } from './receipts.ts';
import { verifyReceipt } from './verifier.ts';
import { toAgentCapability, verifyAncestorsAtExecution } from './mandate.ts';
import type { ProviderCatalog } from './catalog.ts';
import type {
  LedgerAdapter,
  MandateBundle,
  Mandate,
  SettlementReceipt,
  SubmitResult,
} from './protocol.ts';

export const ExecuteBodySchema = z.object({
  slot: z.number().int().min(1).max(16),
  requestedAmountStroops: z.string().regex(/^[1-9][0-9]*$/).optional(),
  requestedDestination: z.string().regex(/^G[A-Z2-7]{55}$/).optional(),
  resource: z.object({ kind: z.string().min(1), digest: z.string().min(1), endpoint: z.string().optional() }).optional(),
  offerId: z.string().optional(),
  idempotencyKey: z.string().min(8).max(128).optional(),
});

export type ExecuteBody = z.infer<typeof ExecuteBodySchema>;
export interface ExecOutcome { status: number; body: any }

export interface ExecutionDeps {
  ledger: LedgerAdapter;
  catalog: ProviderCatalog;
  ownerPub: string;
  auditorPub: string;
  auditorSecret: string;
  listBundles: () => MandateBundle[];
  listReceipts: (mandateId?: string) => SettlementReceipt[];
  getRevocations: (mandateId: string) => any[];
  getIdempotency: (scope: string, key: string) => unknown | undefined;
  saveIdempotency: (scope: string, key: string, response: unknown) => Promise<void>;
  saveReceipt: (receipt: SettlementReceipt) => Promise<void>;
  rateLimit: (key: string, limit: number, windowMs: number) => boolean;
  rateWindowHits: (key: string, windowMs: number) => number;
  withChannelLock: <T>(channel: string, fn: () => Promise<T>) => Promise<T>;
  inFlight: Map<string, Promise<ExecOutcome>>;
}

export interface ExecuteRequest extends ExecuteBody {
  idemKey?: string;
}

export function createExecutionEngine(deps: ExecutionDeps) {
  const fail = (status: number, code: string, message: string, requestId: string, extra: Record<string, unknown> = {}): ExecOutcome => ({
    status, body: { ok: false, code, message, requestId, ...extra },
  });

  return async function executeSlot(
    bundle: MandateBundle,
    parsed: ExecuteRequest,
    sessionId: string,
    requestId: string,
  ): Promise<ExecOutcome> {
    const idemKey = parsed.idemKey ?? parsed.idempotencyKey;
    const idemScope = `exec:${bundle.mandate.mandateId}`;
    const inFlightKey = idemKey ? `${idemScope}:${idemKey}` : undefined;
    if (idemKey) {
      const cached = deps.getIdempotency(idemScope, idemKey);
      if (cached) return { status: 200, body: cached as any };
      const pending = deps.inFlight.get(inFlightKey!);
      if (pending) return pending;
    }
    const operation = deps.withChannelLock(bundle.mandate.channel, async () => {
      if (!deps.rateLimit(`exec:${sessionId}`, 20, 60_000)) {
        return fail(429, 'RATE_LIMIT_EXCEEDED', 'Execution rate limit reached', requestId);
      }
      const recentRequests = deps.rateWindowHits(`exec:${sessionId}`, 60_000);
      const channelSeq = await deps.ledger.loadAccountSequence(bundle.mandate.channel);
      const usedSlots = deps.listReceipts(bundle.mandate.mandateId).map((r) => r.slot);
      const revocations = deps.getRevocations(bundle.mandate.mandateId);
      const anc = await verifyAncestorsAtExecution(bundle.mandate, deps.listBundles(), deps.ledger, revocations);
      if (!anc.ok) {
        return fail(400, anc.code ?? 'PARENT_REVOKED', anc.message ?? 'Ancestor constraint violated', requestId, { ai_generated: false });
      }
      const decision = evaluateRequest({
        capability: toAgentCapability(bundle),
        slot: parsed.slot,
        requestedAmountStroops: parsed.requestedAmountStroops,
        requestedDestination: parsed.requestedDestination,
        nowSeconds: Math.floor(Date.now() / 1000),
        channelSequence: channelSeq,
        usedSlots,
        recentRequests,
      });
      if (!decision.ok) {
        return fail(400, decision.code, decision.message, requestId, { rejection: decision, ai_generated: false });
      }

      let res: SubmitResult;
      try {
        res = await deps.ledger.submitEnvelopeRaw(decision.envelopeXdr);
      } catch (e) {
        return fail(502, 'NETWORK_ERROR', e instanceof Error ? e.message : String(e), requestId, { rejection: decision });
      }
      if (!res.ok || !res.hash || res.ledger === undefined) {
        return fail(409, res.code === 'tx_bad_seq' ? 'CHANNEL_FENCED' : 'NETWORK_ERROR',
          res.message ?? 'Ledger rejected envelope', requestId, { horizonCode: res.code, status: res.status, rejection: decision });
      }

      const offer = parsed.offerId ? deps.catalog.getOffer(parsed.offerId) : undefined;
      const provider = offer ? deps.catalog.getProvider(offer.offerId) : undefined;
      const resource = offer
        ? { kind: offer.resourceKind, digest: `pending-delivery:${res.hash}`, endpoint: offer.endpoint }
        : parsed.resource ?? { kind: 'api', digest: 'sha256:demo' };
      const receipt = buildReceipt({
        mandate: bundle.mandate, slot: decision.slot, txHash: res.hash, ledger: res.ledger,
        resource, auditorSecret: deps.auditorSecret, expectedAuditorPublicKey: deps.auditorPub,
        settlementMode: deps.ledger.network,
      });
      const verification = await verifyReceipt(receipt, bundle.mandate, deps.ledger, {
        expectedAuditorPublicKey: deps.auditorPub, expectedOwnerPublicKey: deps.ownerPub, retries: 8,
      });
      if (!verification.ok) {
        return fail(500, 'LEDGER_MISMATCH', 'Settlement receipt failed independent verification', requestId, { verification });
      }
      await deps.saveReceipt(receipt);

      let delivery: any;
      if (offer && provider) {
        const providerCheck = await provider.verifyPayment({
          offer, mandate: bundle.mandate, decision, receipt,
        });
        if (!providerCheck.ok) {
          return fail(502, 'LEDGER_MISMATCH', 'Provider payment verification failed', requestId, { providerCheck });
        }
        delivery = await provider.deliverResource({ offer, receipt });
        const deliveryCheck = provider.verifyDeliveryReceipt(delivery.receipt, delivery.payload);
        if (!deliveryCheck.ok) {
          return fail(500, 'RECEIPT_TAMPERED', deliveryCheck.reason ?? 'Delivery receipt invalid', requestId);
        }
        // Bind the final delivered payload digest into the receipt, re-sign and re-verify.
        const finalReceipt = buildReceipt({
          mandate: bundle.mandate, slot: decision.slot, txHash: res.hash, ledger: res.ledger,
          resource: { kind: offer.resourceKind, digest: delivery.canonicalBytesHash, endpoint: offer.endpoint },
          auditorSecret: deps.auditorSecret, expectedAuditorPublicKey: deps.auditorPub,
          settlementMode: deps.ledger.network,
        });
        await deps.saveReceipt(finalReceipt);
        const finalVerification = await verifyReceipt(finalReceipt, bundle.mandate, deps.ledger, {
          expectedAuditorPublicKey: deps.auditorPub, expectedOwnerPublicKey: deps.ownerPub, retries: 0,
        });
        delivery.verification = finalVerification;
        const resultBody = {
          ok: true, receipt: finalReceipt, verification: finalVerification,
          delivery, txHash: res.hash, ledger: res.ledger, reconciled: res.reconciled ?? false,
          ai_generated: false, executionMode: 'manual', requestId,
        };
        if (idemKey) await deps.saveIdempotency(idemScope, idemKey, resultBody);
        return { status: 200, body: resultBody };
      }

      const resultBody = {
        ok: true, receipt, verification, txHash: res.hash, ledger: res.ledger,
        reconciled: res.reconciled ?? false, ai_generated: false, executionMode: 'manual', requestId,
      };
      if (idemKey) await deps.saveIdempotency(idemScope, idemKey, resultBody);
      return { status: 200, body: resultBody };
    });
    if (inFlightKey) {
      deps.inFlight.set(inFlightKey, operation);
      operation.finally(() => { if (deps.inFlight.get(inFlightKey) === operation) deps.inFlight.delete(inFlightKey); }).catch(() => undefined);
    }
    return operation;
  };
}
