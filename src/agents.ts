import { OLLAMA_URL, OLLAMA_MODEL } from './config.ts';
import { evaluateRequest } from './policy.ts';
import type {
  AgentCapability,
  AgentStopStatus,
  AgentTrace,
  ToolCallRecord,
  ProviderOffer,
  PolicyDecision,
  Rejection,
  LedgerAdapter,
} from './protocol.ts';

const LIST_OFFERS = {
  type: 'function',
  function: {
    name: 'list_offers',
    description: 'List currently available provider offers with fixed quotes.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
};

const INSPECT_SLOTS = {
  type: 'function',
  function: {
    name: 'inspect_available_slots',
    description: 'Inspect pre-signed mandate slots that are still unspent and within the fence.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
};

const CHECK_PAYMENT_STATUS = {
  type: 'function',
  function: {
    name: 'check_payment_status',
    description: 'Check whether a slot has already settled.',
    parameters: {
      type: 'object',
      properties: { slot: { type: 'integer' } },
      required: ['slot'],
      additionalProperties: false,
    },
  },
};

const REQUEST_PURCHASE = {
  type: 'function',
  function: {
    name: 'request_purchase',
    description: 'Propose one offered resource and one existing permitted slot. The host resolves destination and amount.',
    parameters: {
      type: 'object',
      properties: {
        offerId: { type: 'string' },
        slot: { type: 'integer' },
        reasoning: { type: 'string' },
      },
      required: ['offerId', 'slot', 'reasoning'],
      additionalProperties: false,
    },
  },
};

const REFUSE = {
  type: 'function',
  function: {
    name: 'refuse',
    description: 'Decline to purchase when no permitted offer/slot pair fits the user goal.',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
};

// Phase 1 restricts the model to read-only discovery tools so it cannot invent
// an offer/slot pair before observing real signed mandate commitments.
const DISCOVERY_TOOLS = [LIST_OFFERS, INSPECT_SLOTS, CHECK_PAYMENT_STATUS, REFUSE] as const;
// Phase 2 allows only a proposal or an explicit refusal, with tool_choice=required.
const DECISION_TOOLS = [REQUEST_PURCHASE, REFUSE] as const;

export async function getOllamaModelDigest(model = OLLAMA_MODEL, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const res = await fetchImpl(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return undefined;
    const data = await res.json();
    const models = data?.models ?? [];
    const m = models.find((x: any) => x.name === model || x.name === `${model}:latest`);
    return m?.digest;
  } catch {
    return undefined;
  }
}

function classifyFetchError(e: unknown): { status: AgentStopStatus; detail: string } {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError' || /timeout|timed out/i.test(msg))) {
    return { status: 'AGENT_TIMEOUT', detail: msg };
  }
  return { status: 'AGENT_PROVIDER_UNAVAILABLE', detail: msg };
}

/** Fail-closed tool-calling workflow: provider outage, timeout or invalid output NEVER selects a slot. */
export interface AgentWorkflowInput {
  capability: AgentCapability;
  goal: string;
  offers: ProviderOffer[];
  usedSlots: number[];
  channelSequence: string;
  ledger: LedgerAdapter;
  traceId: string;
  requestId: string;
  /** Unix seconds (never milliseconds). */
  nowSeconds?: number;
  /** Injectable clock returning Unix seconds; takes precedence over nowSeconds. */
  clock?: () => number;
  fetchImpl?: typeof fetch;
  model?: string;
  timeoutMs?: number;
  policyContextExtra?: Partial<Parameters<typeof evaluateRequest>[0]>;
}

export interface AgentWorkflowResult {
  trace: AgentTrace;
  decision?: PolicyDecision;
  offer?: ProviderOffer;
}

/** Real two-phase tool-calling workflow against the local Ollama runtime. */
export async function runAgentWorkflow(input: AgentWorkflowInput): Promise<AgentWorkflowResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const model = input.model ?? OLLAMA_MODEL;
  const modelDigest = await getOllamaModelDigest(model, fetchImpl);
  const startedAt = new Date().toISOString();
  const trace: AgentTrace = {
    traceId: input.traceId,
    sessionId: '',
    mandateId: input.capability.mandate.mandateId,
    requestId: input.requestId,
    intent: input.goal,
    startedAt,
    status: 'AGENT_PROVIDER_UNAVAILABLE',
    aiGenerated: false,
    model,
    modelDigest,
    toolCalls: [],
    stages: [{ name: 'INTENT', state: 'ok', detail: input.goal }],
  };

  const systemPrompt = `You are the Cordon spending agent. You have NO private key and CANNOT submit transactions. Use ONLY the provided tools. First call list_offers and inspect_available_slots. Then call either request_purchase with the exact offerId and an integer slot from those tool results, or refuse. The host resolves all payment fields from the signed mandate and provider quote. Never write code or function calls as argument values.`;
  const messages: any[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: input.goal },
  ];

  const holder: { proposal: { offerId: string; slot: number; reasoning: string } | null } = { proposal: null };
  let refusal = '';
  let invalidOutput = false;

  const recordTool = (tool: string, callInput: unknown, result: unknown, t0: number, policyDecision?: string) => {
    const rec: ToolCallRecord = {
      traceId: input.traceId,
      requestId: input.requestId,
      timestamp: new Date().toISOString(),
      actor: `${model} (${modelDigest ?? 'digest-unavailable'})`,
      tool,
      input: callInput,
      result,
      latencyMs: Date.now() - t0,
      policyDecision,
    };
    trace.toolCalls.push(rec);
    trace.stages.push({
      name: tool.toUpperCase().replace(/_/g, ' '),
      state: policyDecision === 'POLICY_REJECTED' || policyDecision === 'AGENT_INVALID_OUTPUT' ? 'rejected' : 'ok',
      detail: JSON.stringify(result).slice(0, 400),
    });
    return rec;
  };

  const chat = async (tools: readonly unknown[], requireTool: boolean): Promise<any[]> => {
    const res = await fetchImpl(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: requireTool ? 'required' : undefined,
        stream: false,
        options: { temperature: 0, num_predict: 384 },
      }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 45000),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    const msg = data?.message ?? {};
    const calls: any[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
    if (calls.length === 0) {
      invalidOutput = true;
      trace.stages.push({ name: 'AGENT OUTPUT', state: 'rejected', detail: String(msg.content ?? '').slice(0, 400) || 'no tool calls emitted' });
      return [];
    }
    return calls;
  };

  const executeCall = (call: any): { name: string; result: unknown; policyDecision?: string } => {
    const name: string = call?.function?.name ?? '';
    let args: any = call?.function?.arguments ?? {};
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    const callStart = Date.now();
    let result: unknown;
    let policyDecision: string | undefined;

    if (name === 'list_offers') {
      result = { offers: input.offers.map((o) => ({ offerId: o.offerId, title: o.title, amountStroops: o.amountStroops, providerAddress: o.providerAddress, expiresAt: o.expiresAt })) };
      trace.stages[0].state = 'ok';
    } else if (name === 'inspect_available_slots') {
      const slots = input.capability.mandate.commitments
        .filter((c) => !input.usedSlots.includes(c.slot) && BigInt(input.channelSequence) < BigInt(c.seq))
        .map((c) => ({ slot: c.slot, destination: c.destination, amountStroops: c.amountStroops, seq: c.seq, commitmentHash: c.commitmentHash }));
      result = { availableSlots: slots, usedSlots: input.usedSlots };
      trace.stages.push({ name: 'MANDATE INSPECTED', state: 'ok', detail: `${slots.length} permitted slots` });
    } else if (name === 'check_payment_status') {
      const slot = Number(args?.slot);
      result = { slot, used: input.usedSlots.includes(slot) };
    } else if (name === 'refuse') {
      refusal = String(args?.reason ?? 'Agent refused');
      result = { refused: true, reason: refusal };
      policyDecision = 'AGENT_REFUSED';
    } else if (name === 'request_purchase') {
      const offerId = args?.offerId;
      const rawSlot = args?.slot;
      const slot = Number(rawSlot);
      const typedArgs = typeof offerId === 'string' && Number.isInteger(slot) && !/[^0-9]/.test(String(rawSlot));
      const offer = typedArgs ? input.offers.find((o) => o.offerId === offerId) : undefined;
      const commitment = typedArgs ? input.capability.mandate.commitments.find((c) => c.slot === slot) : undefined;
      const validOffer = Boolean(offer && Date.parse(offer.expiresAt) > Date.now());
      const validSlot = Boolean(commitment && !input.usedSlots.includes(slot) && BigInt(input.channelSequence) < BigInt(commitment.seq));
      const exactMatch = Boolean(offer && commitment && offer.providerAddress === commitment.destination && offer.amountStroops === commitment.amountStroops);
      if (!typedArgs) {
        policyDecision = 'AGENT_INVALID_OUTPUT';
        result = { error: 'INVALID_TOOL_ARGUMENTS', offerId, slot: rawSlot };
        invalidOutput = true;
      } else {
        policyDecision = validOffer && validSlot && exactMatch ? 'POLICY_APPROVED' : 'POLICY_REJECTED';
        result = {
          offerId, slot, policyDecision,
          reason: policyDecision === 'POLICY_APPROVED'
            ? 'Host resolved destination and amount from signed offer and mandate commitment'
            : 'Offer/slot mismatch or unavailable slot',
        };
        if (policyDecision === 'POLICY_APPROVED') {
          holder.proposal = { offerId, slot, reasoning: String(args?.reasoning ?? '') };
        }
      }
    } else {
      result = { error: 'UNKNOWN_TOOL', tool: name };
      policyDecision = 'AGENT_INVALID_OUTPUT';
      invalidOutput = true;
    }

    recordTool(name, args, result, callStart, policyDecision);
    return { name, result, policyDecision };
  };

  try {
    // Phase 1: discovery only.
    const discoveryCalls = await chat(DISCOVERY_TOOLS, true);
    if (discoveryCalls.length === 0) {
      trace.status = 'AGENT_INVALID_OUTPUT';
      trace.aiGenerated = true;
      return { trace };
    }
    const discoveryOutputs = discoveryCalls.map(executeCall);
    messages.push(...discoveryOutputs.map((o) => ({ role: 'tool', name: o.name, content: JSON.stringify(o.result) })));

    if (refusal) {
      trace.status = 'AGENT_REFUSED';
      trace.aiGenerated = true;
      return { trace };
    }
    if (invalidOutput || !discoveryOutputs.some((o) => o.name === 'list_offers' || o.name === 'inspect_available_slots')) {
      trace.status = 'AGENT_INVALID_OUTPUT';
      trace.aiGenerated = true;
      return { trace };
    }

    // Phase 2: model must propose one (offerId, slot) pair or refuse.
    messages.push({ role: 'user', content: 'Using the exact offerId and integer slot returned by the tools above, call request_purchase now (or refuse if none fits the goal).' });
    for (let step = 0; step < 3 && !holder.proposal && !refusal && !invalidOutput; step++) {
      const calls = await chat(DECISION_TOOLS, true);
      if (calls.length === 0) break;
      const outputs = calls.map(executeCall);
      messages.push(...outputs.map((o) => ({ role: 'tool', name: o.name, content: JSON.stringify(o.result) })));
      if (outputs.some((o) => o.policyDecision === 'POLICY_REJECTED')) break;
    }

    trace.aiGenerated = true;
    if (refusal) { trace.status = 'AGENT_REFUSED'; return { trace }; }
    if (invalidOutput) { trace.status = 'AGENT_INVALID_OUTPUT'; return { trace }; }
    if (!holder.proposal) {
      const rejected = trace.toolCalls.some((t) => t.policyDecision === 'POLICY_REJECTED');
      trace.status = rejected ? 'POLICY_REJECTED' : 'AGENT_INVALID_OUTPUT';
      return { trace };
    }

    // Host resolves ALL payment fields; the model only chose (offerId, slot).
    const selected = holder.proposal;
    const offer = input.offers.find((o) => o.offerId === selected.offerId)!;
    const commitment = input.capability.mandate.commitments.find((c) => c.slot === selected.slot)!;
    const decision = evaluateRequest({
      capability: input.capability,
      slot: selected.slot,
      requestedAmountStroops: offer.amountStroops,
      requestedDestination: offer.providerAddress,
      nowSeconds: input.nowSeconds,
      clock: input.clock,
      channelSequence: input.channelSequence,
      usedSlots: input.usedSlots,
      ...input.policyContextExtra,
    });

    if (decision.ok === false) {
      const rejection = decision as Rejection;
      trace.status = 'POLICY_REJECTED';
      trace.stages.push({ name: 'POLICY ENGINE', state: 'rejected', detail: `${rejection.code}: ${rejection.message}` });
      return { trace, decision, offer };
    }
    trace.status = 'AGENT_PROPOSAL';
    trace.proposal = {
      offerId: offer.offerId,
      slot: selected.slot,
      destination: commitment.destination,
      amountStroops: commitment.amountStroops,
      reasoning: selected.reasoning,
    };
    trace.stages.push({ name: 'POLICY APPROVED', state: 'ok', detail: `slot ${selected.slot} → ${commitment.destination} ${commitment.amountStroops} stroops` });
    return { trace, decision, offer };
  } catch (e) {
    const { status, detail } = classifyFetchError(e);
    trace.status = status;
    trace.aiGenerated = false;
    trace.stages.push({ name: 'AGENT PROVIDER', state: 'rejected', detail });
    return { trace };
  }
}
