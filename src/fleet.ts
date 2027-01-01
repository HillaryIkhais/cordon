import { OLLAMA_URL, OLLAMA_MODEL } from './config.ts';
import { getOllamaModelDigest } from './agents.ts';
import { verifyReceipt } from './verifier.ts';
import type { ProviderCatalog, CatalogProvider } from './catalog.ts';
import type {
  AgentCapability,
  AgentTrace,
  DeliveredResource,
  LedgerAdapter,
  Mandate,
  ProviderOffer,
  SettlementReceipt,
  ToolCallRecord,
} from './protocol.ts';

/**
 * Specialised agent roles with explicit responsibilities and shared state.
 *
 * SCOUT  — discovers the catalog and chooses which real provider resource fits
 *          the user's goal. Read-only tools; cannot spend.
 * BUYER  — inspects pre-signed mandate slots and proposes one exact (offer, slot)
 *          pair. No private key; host resolves all payment fields and submits.
 * AUDITOR— deterministic, independent verification of ledger settlement,
 *          provider payment checks and signed delivery receipt. Not an LLM, so
 *          verification cannot hallucinate a pass.
 *
 * All LLM roles run against the local Ollama runtime only and fail closed with
 * AGENT_PROVIDER_UNAVAILABLE / AGENT_TIMEOUT / AGENT_INVALID_OUTPUT.
 */

export interface CheckRecordLite {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ScoutProposal {
  offerId: string;
  rationale: string;
  offer: ProviderOffer;
  trace: AgentTrace;
}

export interface BuyerProposal {
  offerId: string;
  slot: number;
  destination: string;
  amountStroops: string;
  reasoning: string;
  trace: AgentTrace;
}

export interface AuditResult {
  ok: boolean;
  checks: CheckRecordLite[];
  errors: string[];
  verifiedAt: string;
}

export interface FleetRuntime {
  fetchImpl?: typeof fetch;
  model?: string;
  timeoutMs?: number;
}

function classifyFetchError(e: unknown): { status: 'AGENT_TIMEOUT' | 'AGENT_PROVIDER_UNAVAILABLE'; detail: string } {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError' || /timeout|timed out/i.test(msg))) {
    return { status: 'AGENT_TIMEOUT', detail: msg };
  }
  return { status: 'AGENT_PROVIDER_UNAVAILABLE', detail: msg };
}

function makeTrace(opts: {
  traceId: string;
  mandateId: string;
  requestId: string;
  intent: string;
  role: 'SCOUT' | 'BUYER';
  model: string;
  modelDigest?: string;
}): AgentTrace {
  return {
    traceId: opts.traceId,
    sessionId: '',
    mandateId: opts.mandateId,
    requestId: opts.requestId,
    intent: `[${opts.role}] ${opts.intent}`,
    startedAt: new Date().toISOString(),
    status: 'AGENT_PROVIDER_UNAVAILABLE',
    aiGenerated: false,
    model: opts.model,
    modelDigest: opts.modelDigest,
    toolCalls: [],
    stages: [{ name: `${opts.role} INTENT`, state: 'ok', detail: opts.intent }],
  };
}

async function ollamaChat(opts: {
  fetchImpl: typeof fetch;
  model: string;
  timeoutMs: number;
  messages: any[];
  tools: readonly unknown[];
  requireTool: boolean;
}): Promise<any[]> {
  // Small local models occasionally emit a plain-text turn instead of a native
  // tool call. Retry with an explicit nudge; still fail closed on repeated
  // invalid output, and never fabricate a tool call.
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await opts.fetchImpl(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        tools: opts.tools,
        tool_choice: opts.requireTool ? 'required' : undefined,
        stream: false,
        options: { temperature: 0, num_predict: 384 },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    const msg = data?.message ?? {};
    const calls: any[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    opts.messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
    if (!opts.requireTool || calls.length > 0) return calls;
    if (attempt < 2) {
      opts.messages.push({ role: 'user', content: 'You must call one of the provided tools now. Emit a tool call only, with valid JSON arguments.' });
    }
  }
  return [];
}

function parseArgs(call: any): { name: string; args: any } {
  let args: any = call?.function?.arguments ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  return { name: String(call?.function?.name ?? ''), args };
}

function recordTool(trace: AgentTrace, input: {
  traceId: string;
  requestId: string;
  actor: string;
  tool: string;
  args: unknown;
  result: unknown;
  t0: number;
  policyDecision?: string;
}) {
  const rec: ToolCallRecord = {
    traceId: input.traceId,
    requestId: input.requestId,
    timestamp: new Date().toISOString(),
    actor: input.actor,
    tool: input.tool,
    input: input.args,
    result: input.result,
    latencyMs: Date.now() - input.t0,
    policyDecision: input.policyDecision,
  };
  trace.toolCalls.push(rec);
  trace.stages.push({
    name: input.tool.toUpperCase().replace(/_/g, ' '),
    state: input.policyDecision === 'POLICY_REJECTED' || input.policyDecision === 'AGENT_INVALID_OUTPUT' ? 'rejected' : 'ok',
    detail: JSON.stringify(input.result).slice(0, 400),
  });
}

const SCOUT_DISCOVERY_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_catalog_offers',
      description: 'List real provider offers with fixed quotes and resource descriptions.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'refuse',
      description: 'Decline when no catalog resource fits the goal.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
    },
  },
] as const;

const SCOUT_DECISION_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'select_offer',
      description: 'Choose one exact offerId from list_catalog_offers and explain why it satisfies the goal.',
      parameters: {
        type: 'object',
        properties: { offerId: { type: 'string' }, reasoning: { type: 'string' } },
        required: ['offerId', 'reasoning'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'refuse',
      description: 'Decline when no catalog resource fits the goal.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
    },
  },
] as const;

/** SCOUT: reads the live catalog and chooses one resource for the user's goal. */
export async function runScoutAgent(opts: {
  goal: string;
  catalog: ProviderCatalog;
  traceId: string;
  requestId: string;
  runtime?: FleetRuntime;
}): Promise<ScoutProposal> {
  const fetchImpl = opts.runtime?.fetchImpl ?? fetch;
  const model = opts.runtime?.model ?? OLLAMA_MODEL;
  const timeoutMs = opts.runtime?.timeoutMs ?? 90_000;
  const modelDigest = await getOllamaModelDigest(model, fetchImpl);
  const trace = makeTrace({
    traceId: opts.traceId, mandateId: '', requestId: opts.requestId,
    intent: opts.goal, role: 'SCOUT', model, modelDigest,
  });
  const actor = `${model} (${modelDigest ?? 'digest-unavailable'})`;
  const messages: any[] = [
    {
      role: 'system',
      content: 'You are the Cordon Scout agent. You have NO private key and CANNOT spend money. First call list_catalog_offers to see the real paid resources, then call select_offer with an exact offerId that best satisfies the user goal, or refuse. Never invent an offerId or write code as an argument.',
    },
    { role: 'user', content: opts.goal },
  ];
  const holder: { selected: { offerId: string; reasoning: string } | null } = { selected: null };
  let refusal = '';
  let invalidOutput = false;

  const execute = (call: any): { name: string; result: unknown; decision?: string } => {
    const { name, args } = parseArgs(call);
    const t0 = Date.now();
    let result: unknown;
    let decision: string | undefined;
    if (name === 'list_catalog_offers') {
      result = { offers: opts.catalog.listOffers().map((o) => ({ offerId: o.offerId, title: o.title, description: o.description, resourceKind: o.resourceKind, amountStroops: o.amountStroops, sourceAttribution: o.sourceAttribution })) };
    } else if (name === 'select_offer') {
      const offerId = typeof args?.offerId === 'string' ? args.offerId : '';
      const offer = opts.catalog.getOffer(offerId);
      const ok = Boolean(offer && Date.parse(offer.expiresAt) > Date.now());
      decision = ok ? 'POLICY_APPROVED' : 'POLICY_REJECTED';
      result = { offerId, ok, reason: ok ? 'Exact catalog offer selected' : 'Unknown or expired offerId' };
      if (ok) holder.selected = { offerId, reasoning: String(args?.reasoning ?? '') };
      else invalidOutput = true;
    } else if (name === 'refuse') {
      refusal = String(args?.reason ?? 'Scout refused');
      result = { refused: true, reason: refusal };
      decision = 'AGENT_REFUSED';
    } else {
      result = { error: 'UNKNOWN_TOOL', tool: name };
      decision = 'AGENT_INVALID_OUTPUT';
      invalidOutput = true;
    }
    recordTool(trace, { traceId: trace.traceId, requestId: trace.requestId, actor, tool: name, args, result, t0, policyDecision: decision });
    return { name, result, decision };
  };

  try {
    const discovery = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: SCOUT_DISCOVERY_TOOLS, requireTool: true });
    if (discovery.length === 0) { trace.status = 'AGENT_INVALID_OUTPUT'; trace.aiGenerated = true; throw new ScoutFailure(trace); }
    const dOut = discovery.map(execute);
    messages.push(...dOut.map((o) => ({ role: 'tool', name: o.name, content: JSON.stringify(o.result) })));
    if (refusal) { trace.status = 'AGENT_REFUSED'; trace.aiGenerated = true; throw new ScoutFailure(trace); }
    if (invalidOutput || !dOut.some((o) => o.name === 'list_catalog_offers')) {
      trace.status = 'AGENT_INVALID_OUTPUT'; trace.aiGenerated = true; throw new ScoutFailure(trace);
    }

    messages.push({ role: 'user', content: 'Call select_offer with the exact offerId returned above (or refuse if none fits).' });
    for (let step = 0; step < 3 && !holder.selected && !refusal && !invalidOutput; step++) {
      const calls = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: SCOUT_DECISION_TOOLS, requireTool: true });
      if (calls.length === 0) { invalidOutput = true; break; }
      const out = calls.map(execute);
      messages.push(...out.map((o) => ({ role: 'tool', name: o.name, content: JSON.stringify(o.result) })));
      if (out.some((o) => o.decision === 'POLICY_REJECTED')) break;
    }
    trace.aiGenerated = true;
    if (refusal) { trace.status = 'AGENT_REFUSED'; throw new ScoutFailure(trace); }
    if (invalidOutput || !holder.selected) { trace.status = 'AGENT_INVALID_OUTPUT'; throw new ScoutFailure(trace); }
    const offer = opts.catalog.getOffer(holder.selected.offerId)!;
    trace.status = 'AGENT_PROPOSAL';
    trace.stages.push({ name: 'SCOUT SELECTED', state: 'ok', detail: `${offer.offerId} → ${offer.title}` });
    return { offerId: offer.offerId, rationale: holder.selected.reasoning, offer, trace };
  } catch (e) {
    if (e instanceof ScoutFailure) throw e;
    const { status, detail } = classifyFetchError(e);
    trace.status = status;
    trace.aiGenerated = false;
    trace.stages.push({ name: 'AGENT PROVIDER', state: 'rejected', detail });
    throw new ScoutFailure(trace);
  }
}

export class ScoutFailure extends Error {
  constructor(public readonly trace: AgentTrace) {
    super(trace.status);
    this.name = 'ScoutFailure';
  }
}

const BUYER_DISCOVERY_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'inspect_available_slots',
      description: 'Inspect pre-signed mandate slots that are still unspent and within the sequence fence.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_payment_status',
      description: 'Check whether a slot has already settled.',
      parameters: { type: 'object', properties: { slot: { type: 'integer' } }, required: ['slot'], additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'refuse',
      description: 'Decline when no permitted slot matches the assigned offer.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
    },
  },
] as const;

const BUYER_DECISION_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'request_purchase',
      description: 'Propose the exact offerId and integer slot from the tool results. The host resolves destination and amount.',
      parameters: {
        type: 'object',
        properties: { offerId: { type: 'string' }, slot: { type: 'integer' }, reasoning: { type: 'string' } },
        required: ['offerId', 'slot', 'reasoning'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'refuse',
      description: 'Decline when no permitted slot matches the assigned offer.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
    },
  },
] as const;

/** BUYER: binds the Scout's offer to one exact pre-signed mandate slot. */
export async function runBuyerAgent(opts: {
  goal: string;
  offer: ProviderOffer;
  capability: AgentCapability;
  usedSlots: number[];
  channelSequence: string;
  traceId: string;
  requestId: string;
  runtime?: FleetRuntime;
}): Promise<BuyerProposal> {
  const fetchImpl = opts.runtime?.fetchImpl ?? fetch;
  const model = opts.runtime?.model ?? OLLAMA_MODEL;
  const timeoutMs = opts.runtime?.timeoutMs ?? 90_000;
  const modelDigest = await getOllamaModelDigest(model, fetchImpl);
  const trace = makeTrace({
    traceId: opts.traceId, mandateId: opts.capability.mandate.mandateId,
    requestId: opts.requestId, intent: `${opts.goal} → ${opts.offer.offerId}`,
    role: 'BUYER', model, modelDigest,
  });
  const actor = `${model} (${modelDigest ?? 'digest-unavailable'})`;
  const messages: any[] = [
    {
      role: 'system',
      content: 'You are the Cordon Buyer agent. You have NO private key and CANNOT submit transactions. Call inspect_available_slots first, then call request_purchase with the exact offerId assigned by the Scout and one integer slot from the available slots whose destination and amountStroops match the assigned offer. Never change an amount or destination. Or call refuse.',
    },
    { role: 'user', content: `Assigned offer: ${JSON.stringify({ offerId: opts.offer.offerId, providerAddress: opts.offer.providerAddress, amountStroops: opts.offer.amountStroops })}. Goal: ${opts.goal}` },
  ];
  const holder: { proposal: BuyerProposal | null } = { proposal: null };
  let refusal = '';
  let invalidOutput = false;

  const available = () => opts.capability.mandate.commitments
    .filter((c) => !opts.usedSlots.includes(c.slot) && BigInt(opts.channelSequence) < BigInt(c.seq))
    .map((c) => ({ slot: c.slot, destination: c.destination, amountStroops: c.amountStroops, seq: c.seq, commitmentHash: c.commitmentHash }));

  const execute = (call: any): { name: string; result: unknown; decision?: string } => {
    const { name, args } = parseArgs(call);
    const t0 = Date.now();
    let result: unknown;
    let decision: string | undefined;
    if (name === 'inspect_available_slots') {
      const slots = available();
      result = { availableSlots: slots, usedSlots: opts.usedSlots };
      trace.stages.push({ name: 'MANDATE INSPECTED', state: 'ok', detail: `${slots.length} permitted slots` });
    } else if (name === 'check_payment_status') {
      const slot = Number(args?.slot);
      result = { slot, used: opts.usedSlots.includes(slot) };
    } else if (name === 'refuse') {
      refusal = String(args?.reason ?? 'Buyer refused');
      result = { refused: true, reason: refusal };
      decision = 'AGENT_REFUSED';
    } else if (name === 'request_purchase') {
      const offerId = args?.offerId;
      const rawSlot = args?.slot;
      const slot = Number(rawSlot);
      const typed = typeof offerId === 'string' && Number.isInteger(slot) && !/[^0-9]/.test(String(rawSlot));
      const commitment = typed ? opts.capability.mandate.commitments.find((c) => c.slot === slot) : undefined;
      const exact = Boolean(
        typed && offerId === opts.offer.offerId &&
        commitment && !opts.usedSlots.includes(slot) &&
        BigInt(opts.channelSequence) < BigInt(commitment.seq) &&
        commitment.destination === opts.offer.providerAddress &&
        commitment.amountStroops === opts.offer.amountStroops &&
        Date.parse(opts.offer.expiresAt) > Date.now(),
      );
      decision = exact ? 'POLICY_APPROVED' : 'POLICY_REJECTED';
      if (!typed) invalidOutput = true;
      result = {
        offerId, slot, policyDecision: decision,
        reason: exact ? 'Host resolves destination and amount from signed offer and mandate commitment' : 'Offer/slot mismatch or unavailable slot',
      };
      if (exact && commitment) {
        holder.proposal = {
          offerId: opts.offer.offerId, slot: commitment.slot,
          destination: commitment.destination, amountStroops: commitment.amountStroops,
          reasoning: String(args?.reasoning ?? ''), trace,
        };
      }
    } else {
      result = { error: 'UNKNOWN_TOOL', tool: name };
      decision = 'AGENT_INVALID_OUTPUT';
      invalidOutput = true;
    }
    recordTool(trace, { traceId: trace.traceId, requestId: trace.requestId, actor, tool: name, args, result, t0, policyDecision: decision });
    return { name, result, decision };
  };

  try {
    const discovery = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: BUYER_DISCOVERY_TOOLS, requireTool: true });
    if (discovery.length === 0) { trace.status = 'AGENT_INVALID_OUTPUT'; trace.aiGenerated = true; throw new BuyerFailure(trace); }
    const dOut = discovery.map(execute);
    messages.push(...dOut.map((o) => ({ role: 'tool', name: o.name, content: JSON.stringify(o.result) })));
    if (refusal) { trace.status = 'AGENT_REFUSED'; trace.aiGenerated = true; throw new BuyerFailure(trace); }
    if (invalidOutput || !dOut.some((o) => o.name === 'inspect_available_slots')) {
      trace.status = 'AGENT_INVALID_OUTPUT'; trace.aiGenerated = true; throw new BuyerFailure(trace);
    }

    messages.push({ role: 'user', content: 'Call request_purchase with the exact offerId assigned by Scout and an integer slot from the available slots above, or refuse.' });
    for (let step = 0; step < 3 && !holder.proposal && !refusal && !invalidOutput; step++) {
      const calls = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: BUYER_DECISION_TOOLS, requireTool: true });
      if (calls.length === 0) { invalidOutput = true; break; }
      const out = calls.map(execute);
      messages.push(...out.map((o) => ({ role: 'tool', name: o.name, content: JSON.stringify(o.result) })));
      if (out.some((o) => o.decision === 'POLICY_REJECTED')) break;
    }
    trace.aiGenerated = true;
    if (refusal) { trace.status = 'AGENT_REFUSED'; throw new BuyerFailure(trace); }
    if (invalidOutput || !holder.proposal) { trace.status = 'AGENT_INVALID_OUTPUT'; throw new BuyerFailure(trace); }
    trace.status = 'AGENT_PROPOSAL';
    trace.stages.push({ name: 'POLICY APPROVED', state: 'ok', detail: `slot ${holder.proposal.slot} → ${holder.proposal.destination} ${holder.proposal.amountStroops} stroops` });
    return holder.proposal;
  } catch (e) {
    if (e instanceof BuyerFailure) throw e;
    const { status, detail } = classifyFetchError(e);
    trace.status = status;
    trace.aiGenerated = false;
    trace.stages.push({ name: 'AGENT PROVIDER', state: 'rejected', detail });
    throw new BuyerFailure(trace);
  }
}

export class BuyerFailure extends Error {
  constructor(public readonly trace: AgentTrace) {
    super(trace.status);
    this.name = 'BuyerFailure';
  }
}

/** AUDITOR: independent, deterministic verification of payment + delivery. */
export async function runAuditor(opts: {
  offer: ProviderOffer;
  provider: CatalogProvider;
  mandate: Mandate;
  receipt: SettlementReceipt;
  delivery: DeliveredResource;
  ledger: LedgerAdapter;
  expectedAuditorPublicKey: string;
  expectedOwnerPublicKey: string;
}): Promise<AuditResult> {
  const checks: CheckRecordLite[] = [];
  const errors: string[] = [];
  const add = (name: string, ok: boolean, detail?: string) => {
    checks.push({ name, ok, ...(detail ? { detail } : undefined) });
    if (!ok) errors.push(name);
  };

  const settlement = await verifyReceipt(opts.receipt, opts.mandate, opts.ledger, {
    expectedAuditorPublicKey: opts.expectedAuditorPublicKey,
    expectedOwnerPublicKey: opts.expectedOwnerPublicKey,
  });
  add('independentSettlementVerification', settlement.ok, settlement.errors.join(',') || undefined);

  const offerMatch =
    opts.receipt.destination === opts.offer.providerAddress &&
    opts.receipt.amountStroops === opts.offer.amountStroops;
  add('offerAndMandateExactMatch', offerMatch);

  const providerCheck = await opts.provider.verifyPayment({
    offer: opts.offer,
    mandate: opts.mandate,
    decision: {
      ok: true,
      slot: opts.receipt.slot,
      envelopeXdr: '',
      commitmentHash: opts.receipt.commitmentHash,
      destination: opts.receipt.destination,
      amountStroops: opts.receipt.amountStroops,
    },
    receipt: opts.receipt,
  });
  add('providerVerifiedSettlement', providerCheck.ok);

  const deliveryCheck = opts.provider.verifyDeliveryReceipt(opts.delivery.receipt, opts.delivery.payload);
  add('providerDeliverySignature', deliveryCheck.ok, deliveryCheck.reason);

  const linkage =
    opts.delivery.receipt.txHash === opts.receipt.txHash &&
    opts.delivery.receipt.mandateId === opts.mandate.mandateId &&
    opts.delivery.receipt.providerPublicKey === opts.provider.providerPublicKey &&
    opts.delivery.canonicalBytesHash === opts.delivery.receipt.digest &&
    opts.receipt.resource.digest === opts.delivery.canonicalBytesHash;
  add('deliverySettlementLinkage', linkage);

  const payloadOk = opts.delivery.payload !== null && typeof opts.delivery.payload === 'object';
  add('realResourcePayload', payloadOk);

  return { ok: errors.length === 0, checks, errors, verifiedAt: new Date().toISOString() };
}
