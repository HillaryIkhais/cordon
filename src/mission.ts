import { randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { issueMandate, toAgentCapability } from './mandate.ts';
import { reconcileMandate } from './reconcile.ts';
import { runScoutAgent, runBuyerAgent, runAuditor, ScoutFailure, BuyerFailure } from './fleet.ts';
import type { FleetRuntime } from './fleet.ts';
import type { ProviderCatalog } from './catalog.ts';
import type { ExecOutcome, ExecuteRequest } from './execution.ts';
import type {
  AgentTrace,
  LedgerAdapter,
  MandateBundle,
  SettlementReceipt,
} from './protocol.ts';
import type { MissionRecord } from './store.ts';

/**
 * Continuous purchasing mission: one shared execution state across specialised
 * Scout, Buyer and Auditor roles, from identifying a resource need through
 * bounded authority, keyless settlement, provider delivery, independent
 * verification, over-mandate rejection, on-chain revocation and replay denial.
 */
export interface MissionDeps {
  ledger: LedgerAdapter;
  catalog: ProviderCatalog;
  ownerSecret: string;
  auditorSecret: string;
  ownerPub: string;
  auditorPub: string;
  executeSlot: (bundle: MandateBundle, parsed: ExecuteRequest, sessionId: string, requestId: string) => Promise<ExecOutcome>;
  fundTestnetAccount: (address: string) => Promise<void>;
  ensureProviderFunded: () => Promise<boolean>;
  getBundle: (mandateId: string) => MandateBundle | undefined;
  listReceipts: (mandateId?: string) => SettlementReceipt[];
  saveBundle: (bundle: MandateBundle) => Promise<void>;
  saveTrace: (trace: AgentTrace) => Promise<void>;
  saveRevocation: (entry: { mandateId: string; txHash: string; ledger: number; createdAt: string; bumpTo?: string; channel?: string }) => Promise<void>;
  saveMission: (mission: MissionRecord) => Promise<void>;
  getMission: (missionId: string) => MissionRecord | undefined;
  touchSession: (sessionId: string, mandateId?: string) => Promise<void>;
  withChannelLock: <T>(channel: string, fn: () => Promise<T>) => Promise<T>;
  revokeMandate: (channel: string, channelSecret: string, bumpTo: string, ledger: LedgerAdapter) => Promise<{ hash: string; ledger: number }>;
  runtime?: FleetRuntime;
}

export interface MissionStep {
  step: string;
  ok: boolean;
  code?: string;
  detail: string;
}

export interface MissionRunResult {
  ok: boolean;
  mission: MissionRecord;
  steps: MissionStep[];
  error?: { status: number; code: string; message: string; trace?: AgentTrace };
}

const MISSION_SLOTS = 2; // one purchase + one unused slot for overrun & replay proof

export function createMissionRunner(deps: MissionDeps) {
  const touch = async (m: MissionRecord, patch: Partial<MissionRecord>): Promise<MissionRecord> => {
    const next: MissionRecord = { ...m, ...patch, updatedAt: new Date().toISOString() };
    await deps.saveMission(next);
    return next;
  };

  const discover = async (goal: string, sessionId: string, requestId: string): Promise<{
    ok: boolean;
    mission: MissionRecord;
    trace?: AgentTrace;
    status: number;
    code?: string;
  }> => {
    let scout;
    try {
      scout = await runScoutAgent({
        goal, catalog: deps.catalog, traceId: randomUUID(), requestId, runtime: deps.runtime,
      });
    } catch (e) {
      const trace = e instanceof ScoutFailure ? e.trace : undefined;
      if (trace) await deps.saveTrace({ ...trace, sessionId });
      const code = trace?.status ?? 'AGENT_PROVIDER_UNAVAILABLE';
      const mission: MissionRecord = {
        missionId: randomUUID(), sessionId, goal,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        status: 'DENIED', scoutTraceStatus: code as any,
        errors: [`Scout stopped with ${code}`],
        traceIds: trace ? [trace.traceId] : [],
      };
      await deps.saveMission(mission);
      return { ok: false, mission, trace, status: code === 'AGENT_PROVIDER_UNAVAILABLE' || code === 'AGENT_TIMEOUT' ? 503 : 400, code };
    }
    await deps.saveTrace({ ...scout.trace, sessionId });
    const mission: MissionRecord = {
      missionId: randomUUID(), sessionId, goal,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      status: 'DISCOVERING',
      selectedOfferId: scout.offerId,
      selectedOfferTitle: scout.offer.title,
      scoutTraceStatus: scout.trace.status,
      errors: [],
      traceIds: [scout.trace.traceId],
    };
    await deps.saveMission(mission);
    return { ok: true, mission, trace: scout.trace, status: 200 };
  };

  const authorize = async (mission: MissionRecord, sessionId: string, requestId: string): Promise<{
    ok: boolean; mission: MissionRecord; bundle?: MandateBundle; status: number; code?: string; message?: string;
  }> => {
    void requestId;
    const offer = mission.selectedOfferId ? deps.catalog.getOffer(mission.selectedOfferId) : undefined;
    if (!offer) {
      return { ok: false, mission, status: 400, code: 'MANDATE_NOT_FOUND', message: 'Mission has no selected catalog offer' };
    }
    const channelKp = Keypair.random();
    const payerKp = Keypair.random();
    if (deps.ledger.network === 'stellar-testnet') {
      await deps.ensureProviderFunded();
      try {
        await Promise.all([
          deps.fundTestnetAccount(channelKp.publicKey()),
          deps.fundTestnetAccount(payerKp.publicKey()),
        ]);
      } catch (e) {
        return { ok: false, mission, status: 502, code: 'NETWORK_ERROR', message: `Testnet funding failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    const amountsStroops = Array.from({ length: MISSION_SLOTS }, () => offer.amountStroops);
    const expiresAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    let bundle: MandateBundle;
    try {
      bundle = await issueMandate(
        {
          label: `mission:${mission.missionId.slice(0, 8)}`,
          payer: payerKp.publicKey(),
          payees: [offer.providerAddress],
          asset: 'XLM',
          amountsStroops,
          expiresAt,
        },
        {
          channelSecret: channelKp.secret(),
          payerSecret: payerKp.secret(),
          ownerSecret: deps.ownerSecret,
        },
        deps.ledger,
        { now: Date.now(), policySigner: { publicKey: deps.ownerPub, secretKey: deps.ownerSecret } },
      );
    } catch (e) {
      return { ok: false, mission, status: 500, code: 'NETWORK_ERROR', message: `Mandate issuance failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    bundle.sessionId = sessionId;
    await deps.saveBundle(bundle);
    await deps.touchSession(sessionId, bundle.mandate.mandateId);
    const updated = await touch(mission, { status: 'AUTHORIZED', mandateId: bundle.mandate.mandateId });
    return { ok: true, mission: updated, bundle, status: 200 };
  };

  const purchase = async (mission: MissionRecord, sessionId: string, requestId: string): Promise<{
    ok: boolean; mission: MissionRecord; execution?: any; audit?: any; status: number; code?: string; message?: string; trace?: AgentTrace;
  }> => {
    if (!mission.mandateId) {
      return { ok: false, mission, status: 409, code: 'MANDATE_NOT_FOUND', message: 'Mission has no authorized mandate' };
    }
    const bundle = deps.getBundle(mission.mandateId);
    const offer = mission.selectedOfferId ? deps.catalog.getOffer(mission.selectedOfferId) : undefined;
    if (!bundle || !offer) {
      return { ok: false, mission, status: 404, code: 'MANDATE_NOT_FOUND', message: 'Mission mandate or offer missing' };
    }
    const channelSeq = await deps.ledger.loadAccountSequence(bundle.mandate.channel);
    const usedSlots = deps.listReceipts(bundle.mandate.mandateId).map((r) => r.slot);
    let buyer;
    try {
      buyer = await runBuyerAgent({
        goal: mission.goal, offer, capability: toAgentCapability(bundle),
        usedSlots, channelSequence: channelSeq, traceId: randomUUID(), requestId, runtime: deps.runtime,
      });
    } catch (e) {
      const trace = e instanceof BuyerFailure ? e.trace : undefined;
      if (trace) await deps.saveTrace({ ...trace, sessionId, mandateId: bundle.mandate.mandateId });
      const code = trace?.status ?? 'AGENT_PROVIDER_UNAVAILABLE';
      const updated = await touch(mission, {
        status: 'FAILED', buyerTraceStatus: code as any,
        errors: [...mission.errors, `Buyer stopped with ${code}`],
        traceIds: trace ? [...mission.traceIds, trace.traceId] : mission.traceIds,
      });
      return { ok: false, mission: updated, status: code === 'AGENT_PROVIDER_UNAVAILABLE' || code === 'AGENT_TIMEOUT' ? 503 : 400, code, message: `Buyer stopped with ${code}`, trace };
    }
    await deps.saveTrace({ ...buyer.trace, sessionId, mandateId: bundle.mandate.mandateId });
    mission = await touch(mission, { traceIds: [...mission.traceIds, buyer.trace.traceId] });

    const exec = await deps.executeSlot(bundle, {
      slot: buyer.slot,
      requestedAmountStroops: offer.amountStroops,
      requestedDestination: offer.providerAddress,
      offerId: offer.offerId,
      idempotencyKey: `mission:${mission.missionId}:${buyer.slot}`,
    }, sessionId, requestId);
    if (!exec.body.ok) {
      const updated = await touch(mission, {
        status: 'FAILED', buyerTraceStatus: buyer.trace.status,
        errors: [...mission.errors, `Execution rejected: ${exec.body.code}`],
      });
      return { ok: false, mission: updated, status: exec.status, code: exec.body.code, message: exec.body.message };
    }

    const provider = deps.catalog.getProvider(offer.offerId)!;
    const audit = await runAuditor({
      offer, provider, mandate: bundle.mandate,
      receipt: exec.body.receipt as SettlementReceipt,
      delivery: exec.body.delivery,
      ledger: deps.ledger,
      expectedAuditorPublicKey: deps.auditorPub,
      expectedOwnerPublicKey: deps.ownerPub,
    });
    const updated = await touch(mission, {
      status: audit.ok ? 'DELIVERED' : 'FAILED',
      buyerTraceStatus: buyer.trace.status,
      settlement: {
        txHash: exec.body.txHash, ledger: exec.body.ledger,
        slot: exec.body.receipt.slot, receiptId: exec.body.receipt.receiptId,
      },
      delivery: {
        resourceId: exec.body.delivery.resourceId,
        digest: exec.body.delivery.canonicalBytesHash,
        sourceAttribution: exec.body.delivery.sourceAttribution,
        payload: exec.body.delivery.payload,
      },
      audit,
      errors: audit.ok ? mission.errors : [...mission.errors, ...audit.errors],
    });
    return { ok: audit.ok, mission: updated, execution: exec.body, audit, status: audit.ok ? 200 : 500, code: audit.ok ? undefined : 'LEDGER_MISMATCH' };
  };

  const attemptOverrun = async (mission: MissionRecord, sessionId: string, requestId: string): Promise<{
    ok: boolean; blocked: boolean; code?: string; message?: string; mission: MissionRecord;
  }> => {
    if (!mission.mandateId) return { ok: false, blocked: false, code: 'MANDATE_NOT_FOUND', mission };
    const bundle = deps.getBundle(mission.mandateId);
    if (!bundle) return { ok: false, blocked: false, code: 'MANDATE_NOT_FOUND', mission };
    const used = deps.listReceipts(bundle.mandate.mandateId);
    const nextSlot = bundle.mandate.commitments.find((c) => !used.some((r) => r.slot === c.slot))?.slot;
    if (!nextSlot || (mission.settlement && mission.settlement.slot === nextSlot && bundle.mandate.windowSize === 1)) {
      return { ok: false, blocked: false, code: 'SLOT_OUT_OF_RANGE', mission };
    }
    const commitment = bundle.mandate.commitments.find((c) => c.slot === nextSlot)!;
    const overAmount = String(BigInt(commitment.amountStroops) * 2n);
    const exec = await deps.executeSlot(bundle, {
      slot: nextSlot,
      requestedAmountStroops: overAmount,
      requestedDestination: commitment.destination,
      idempotencyKey: `mission:${mission.missionId}:overrun:${nextSlot}`,
    }, sessionId, requestId);
    const blocked = exec.body.ok === false;
    const updated = await touch(mission, {
      overrunAttempt: blocked
        ? { ok: false, code: exec.body.code, message: exec.body.message, status: exec.status }
        : { ok: false, code: 'OVERRUN_NOT_BLOCKED', message: 'Over-mandate attempt was not rejected', status: 500 },
      errors: blocked ? mission.errors : [...mission.errors, 'OVERRUN_NOT_BLOCKED'],
    });
    return { ok: blocked, blocked, code: exec.body.code, message: exec.body.message, mission: updated };
  };

  const revoke = async (mission: MissionRecord, sessionId: string, requestId: string): Promise<{
    ok: boolean; code?: string; message?: string; mission: MissionRecord;
  }> => {
    void sessionId; void requestId;
    if (!mission.mandateId) return { ok: false, code: 'MANDATE_NOT_FOUND', mission };
    const bundle = deps.getBundle(mission.mandateId);
    if (!bundle) return { ok: false, code: 'MANDATE_NOT_FOUND', mission };
    const result = await deps.withChannelLock(bundle.mandate.channel, async () => {
      const recon = await reconcileMandate(bundle.mandate, deps.ledger);
      const bumpTo = recon.confirmedBumpTo
        ? String(BigInt(recon.confirmedBumpTo) > BigInt(bundle.mandate.baseSeq) ? BigInt(recon.confirmedBumpTo) : BigInt(bundle.mandate.commitments.at(-1)!.seq))
        : bundle.mandate.commitments.at(-1)!.seq;
      const rev = await deps.revokeMandate(bundle.mandate.channel, bundle.channelSecret!, bumpTo, deps.ledger);
      await deps.saveRevocation({
        mandateId: bundle.mandate.mandateId, txHash: rev.hash, ledger: rev.ledger,
        createdAt: new Date().toISOString(), bumpTo, channel: bundle.mandate.channel,
      });
      // Attempt to replay an unused pre-signed envelope directly against the ledger.
      const used = deps.listReceipts(bundle.mandate.mandateId);
      const unusedIdx = bundle.mandate.commitments.findIndex((c) => !used.some((r) => r.slot === c.slot));
      const replay = unusedIdx >= 0
        ? await deps.ledger.submitEnvelopeRaw(bundle.envelopes[unusedIdx])
        : { ok: false, code: 'no_unused_envelope' };
      const replayBlocked = replay.ok === false && replay.code === 'tx_bad_seq';
      return { rev, bumpTo, replay, replayBlocked };
    });
    const updated = await touch(mission, {
      status: 'REVOKED',
      revocation: {
        txHash: result.rev.hash, ledger: result.rev.ledger, bumpTo: result.bumpTo,
        replayCode: result.replay.code, replayTxHash: result.replay.hash,
      },
      errors: result.replayBlocked ? mission.errors : [...mission.errors, `Replay not rejected with tx_bad_seq: ${result.replay.code ?? 'unknown'}`],
    });
    return { ok: result.replayBlocked, code: result.replayBlocked ? undefined : 'REPLAY_NOT_BLOCKED', message: result.replayBlocked ? undefined : `Replay returned ${result.replay.code ?? 'unknown'}`, mission: updated };
  };

  const runFull = async (goal: string, sessionId: string, requestId: string): Promise<MissionRunResult> => {
    const steps: MissionStep[] = [];
    const d = await discover(goal, sessionId, requestId);
    steps.push({ step: '01_SCOUT_DISCOVERS_NEED', ok: d.ok, code: d.code, detail: d.ok ? `Selected ${d.mission.selectedOfferTitle}` : `Stopped: ${d.code}` });
    if (!d.ok) return { ok: false, mission: d.mission, steps, error: { status: d.status, code: d.code!, message: `Scout stopped: ${d.code}`, trace: d.trace } };

    const a = await authorize(d.mission, sessionId, requestId);
    steps.push({ step: '02_CORDON_ISSUES_BOUNDED_AUTHORITY', ok: a.ok, code: a.code, detail: a.ok ? `Mandate ${a.mission.mandateId!.slice(0, 12)}… (${MISSION_SLOTS} exact slots)` : a.message ?? 'Authorization failed' });
    if (!a.ok) return { ok: false, mission: a.mission, steps, error: { status: a.status, code: a.code!, message: a.message! } };

    const p = await purchase(a.mission, sessionId, requestId);
    steps.push({ step: '03_BUYER_SETTLES_PROVIDER_DELIVERS_AUDITOR_VERIFIES', ok: p.ok, code: p.code, detail: p.ok ? `Ledger ${p.execution.ledger} · tx ${String(p.execution.txHash).slice(0, 12)}… · ${p.mission.delivery?.sourceAttribution}` : p.message ?? 'Purchase failed' });
    if (!p.ok) return { ok: false, mission: p.mission, steps, error: { status: p.status, code: p.code!, message: p.message!, trace: p.trace } };

    const o = await attemptOverrun(p.mission, sessionId, requestId);
    steps.push({ step: '04_OVER_MANDATE_ATTEMPT_REJECTED', ok: o.blocked, code: o.code, detail: o.blocked ? `Blocked with ${o.code}` : o.message ?? 'Not blocked' });

    const r = await revoke(o.mission, sessionId, requestId);
    steps.push({ step: '05_REVOKE_AND_LEDGER_REPLAY_DENIAL', ok: r.ok, code: r.code, detail: r.ok ? `Bump ${r.mission.revocation?.bumpTo} · replay ${r.mission.revocation?.replayCode}` : r.message ?? 'Revocation failed' });

    return {
      ok: steps.every((s) => s.ok),
      mission: r.mission,
      steps,
      ...(r.ok ? {} : { error: { status: 500, code: r.code!, message: r.message! } }),
    };
  };

  return { discover, authorize, purchase, attemptOverrun, revoke, runFull };
}
