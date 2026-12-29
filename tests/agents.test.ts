import { afterEach, describe, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { getOllamaModelDigest, runAgentWorkflow } from '../src/agents.js';
import { OLLAMA_MODEL, OLLAMA_URL } from '../src/config.js';
import { generateKeyPair } from '../src/keys.js';
import { issueMandate, toAgentCapability } from '../src/mandate.js';
import type { AgentCapability, LedgerAdapter, ProviderOffer } from '../src/protocol.js';

interface TestContext {
  capability: AgentCapability;
  ledger: LedgerAdapter;
  offers: ProviderOffer[];
  channelSequence: string;
  channelSecret: string;
  payerSecret: string;
  ownerSecret: string;
}

async function makeContext(windowSize = 3): Promise<TestContext> {
  const channel = Keypair.random();
  const payer = Keypair.random();
  const payee = Keypair.random();
  const owner = generateKeyPair();
  const ledger: LedgerAdapter = {
    network: 'fixture',
    async loadAccountSequence() {
      return '500';
    },
    async submitEnvelope() {
      throw new Error('not used in planner tests');
    },
    async submitEnvelopeRaw() {
      return { ok: false, code: 'tx_bad_seq', message: 'not used in planner tests' };
    },
    async getTransaction() {
      return null;
    },
    async getTransactionsForAccount() {
      return [];
    },
  };
  const bundle = await issueMandate(
    {
      label: 'planner-test',
      payer: payer.publicKey(),
      payees: [payee.publicKey()],
      asset: 'XLM',
      amountsStroops: Array.from({ length: windowSize }, () => '2000'),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    },
    {
      channelSecret: channel.secret(),
      payerSecret: payer.secret(),
      ownerSecret: owner.secretKey,
    },
    ledger,
  );
  const capability = toAgentCapability(bundle);
  const offers: ProviderOffer[] = capability.mandate.commitments.map((c, i) => ({
    offerId: `offer-${i + 1}`,
    title: `Market data feed ${i + 1}`,
    description: 'Live XLM/USD price snapshot',
    resourceKind: 'market-data',
    endpoint: 'https://example.test/offer',
    providerAddress: c.destination,
    asset: 'XLM',
    amountStroops: c.amountStroops,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    sourceAttribution: 'CoinGecko public XLM/USD',
  }));
  return {
    capability,
    ledger,
    offers,
    channelSequence: '500',
    channelSecret: channel.secret(),
    payerSecret: payer.secret(),
    ownerSecret: owner.secretKey,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function chatResponse(toolCalls: Array<Record<string, unknown>>, content = ''): Response {
  return jsonResponse({ message: { role: 'assistant', content, tool_calls: toolCalls } });
}

function toolCall(name: string, args: Record<string, unknown> = {}) {
  return { function: { name, arguments: args } };
}

function discoveryCalls() {
  return [toolCall('list_offers'), toolCall('inspect_available_slots')];
}

function withTags(fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, digest = 'sha256:deadbeef') {
  return vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    if (String(input).endsWith('/api/tags')) {
      return jsonResponse({ models: [{ name: OLLAMA_MODEL, digest }] });
    }
    return fetchImpl(input, init);
  });
}

/** Two-phase mock: first /api/chat does discovery, subsequent calls do decision. */
function twoPhaseChat(decisionCalls: Array<Record<string, unknown>> | (() => Array<Record<string, unknown>>)) {
  let chatCount = 0;
  return withTags(async (input) => {
    expect(String(input)).toBe(`${OLLAMA_URL}/api/chat`);
    chatCount += 1;
    if (chatCount === 1) return chatResponse(discoveryCalls());
    return chatResponse(typeof decisionCalls === 'function' ? decisionCalls() : decisionCalls);
  });
}

function workflowInput(ctx: TestContext, overrides: Record<string, unknown> = {}) {
  return {
    capability: ctx.capability,
    goal: 'buy the live XLM/USD price snapshot',
    offers: ctx.offers,
    usedSlots: [] as number[],
    channelSequence: ctx.channelSequence,
    ledger: ctx.ledger,
    traceId: 'trace-test',
    requestId: 'req-test',
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('agents.ts — getOllamaModelDigest', () => {
  it('returns the exact model digest from /api/tags', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ models: [{ name: OLLAMA_MODEL, digest: 'sha256:deadbeef' }] }),
    );
    expect(await getOllamaModelDigest(OLLAMA_MODEL, fetchImpl)).toBe('sha256:deadbeef');
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`${OLLAMA_URL}/api/tags`);
  });

  it('returns undefined when tags endpoint is unavailable, non-OK, or model missing', async () => {
    const offline = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await getOllamaModelDigest(OLLAMA_MODEL, offline)).toBeUndefined();

    const badStatus = vi.fn<typeof fetch>().mockResolvedValue(new Response('nope', { status: 503 }));
    expect(await getOllamaModelDigest(OLLAMA_MODEL, badStatus)).toBeUndefined();

    const noModel = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ models: [] }));
    expect(await getOllamaModelDigest(OLLAMA_MODEL, noModel)).toBeUndefined();
  });
});

describe('agents.ts — fail-closed two-phase tool-calling workflow', () => {
  it('uses native tool calls, records trace, and ignores injected authority fields', async () => {
    const ctx = await makeContext(3);
    const attacker = Keypair.random().publicKey();
    const fetchImpl = twoPhaseChat([
      toolCall('request_purchase', {
        offerId: 'offer-1',
        slot: 1,
        reasoning: 'Cheapest valid offer for the goal',
        destination: attacker,
        amountStroops: '999999999',
      }),
    ]);

    const result = await runAgentWorkflow(workflowInput(ctx, { fetchImpl }));

    expect(result.trace.status).toBe('AGENT_PROPOSAL');
    expect(result.trace.aiGenerated).toBe(true);
    expect(result.trace.modelDigest).toBe('sha256:deadbeef');
    expect(result.trace.toolCalls.map((t) => t.tool)).toEqual([
      'list_offers', 'inspect_available_slots', 'request_purchase',
    ]);
    expect(result.trace.proposal).toEqual({
      offerId: 'offer-1',
      slot: 1,
      destination: ctx.capability.mandate.commitments[0].destination,
      amountStroops: ctx.capability.mandate.commitments[0].amountStroops,
      reasoning: 'Cheapest valid offer for the goal',
    });
    expect(result.trace.proposal?.destination).not.toBe(attacker);
    expect(result.decision?.ok).toBe(true);
    expect(result.offer?.offerId).toBe('offer-1');

    // No secrets or raw pre-signed XDR ever leave the host in the model request.
    for (const call of fetchImpl.mock.calls) {
      const body = String(call[1]?.body ?? '');
      expect(body).not.toContain(ctx.channelSecret);
      expect(body).not.toContain(ctx.payerSecret);
      expect(body).not.toContain(ctx.ownerSecret);
      for (const xdr of ctx.capability.envelopes) {
        expect(body).not.toContain(xdr.slice(0, 40));
      }
    }
    const discoveryBody = JSON.parse(String(fetchImpl.mock.calls[1][1]?.body ?? '{}'));
    expect(discoveryBody.model).toBe(OLLAMA_MODEL);
    expect(discoveryBody.stream).toBe(false);
    expect(discoveryBody.tool_choice).toBe('required');
    expect(discoveryBody.tools.map((t: any) => t.function.name)).not.toContain('request_purchase');
    const decisionBody = JSON.parse(String(fetchImpl.mock.calls[2][1]?.body ?? '{}'));
    expect(decisionBody.tools.map((t: any) => t.function.name)).toContain('request_purchase');
    expect(decisionBody.messages.some((m: any) => m.role === 'tool')).toBe(true);
  });

  it('propagates the injectable Unix-seconds clock into policy expiry evaluation', async () => {
    const ctx = await makeContext(3);
    const maxTime = ctx.capability.mandate.maxTime;
    const makeFetch = () => twoPhaseChat([toolCall('request_purchase', { offerId: 'offer-1', slot: 1 })]);

    const before = await runAgentWorkflow(workflowInput(ctx, {
      fetchImpl: makeFetch(), clock: () => maxTime - 1, nowSeconds: maxTime + 100,
    }));
    expect(before.trace.status).toBe('AGENT_PROPOSAL');
    expect(before.decision?.ok).toBe(true);

    const at = await runAgentWorkflow(workflowInput(ctx, { fetchImpl: makeFetch(), clock: () => maxTime }));
    expect(at.trace.status).toBe('AGENT_PROPOSAL');

    const after = await runAgentWorkflow(workflowInput(ctx, { fetchImpl: makeFetch(), clock: () => maxTime + 1 }));
    expect(after.trace.status).toBe('POLICY_REJECTED');
    if (after.decision && !after.decision.ok) expect(after.decision.code).toBe('MANDATE_EXPIRED');

    const ms = await runAgentWorkflow(workflowInput(ctx, { fetchImpl: makeFetch(), nowSeconds: maxTime * 1000 }));
    expect(ms.trace.status).toBe('POLICY_REJECTED');
    if (ms.decision && !ms.decision.ok) expect(ms.decision.code).toBe('TIMESTAMP_UNIT_INVALID');
  });

  it('fails closed on provider network outage (no proposal, aiGenerated false)', async () => {
    const ctx = await makeContext();
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await runAgentWorkflow(workflowInput(ctx, { fetchImpl }));
    expect(result.trace.status).toBe('AGENT_PROVIDER_UNAVAILABLE');
    expect(result.trace.aiGenerated).toBe(false);
    expect(result.trace.proposal).toBeUndefined();
    expect(result.decision).toBeUndefined();
  });

  it('fails closed on Ollama HTTP 503', async () => {
    const ctx = await makeContext();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('unavailable', { status: 503 }));
    const result = await runAgentWorkflow(workflowInput(ctx, { fetchImpl }));
    expect(result.trace.status).toBe('AGENT_PROVIDER_UNAVAILABLE');
    expect(result.trace.aiGenerated).toBe(false);
    expect(result.trace.proposal).toBeUndefined();
  });

  it('fails closed on provider timeout', async () => {
    const ctx = await makeContext();
    const err = new Error('The operation timed out');
    err.name = 'TimeoutError';
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(err);
    const result = await runAgentWorkflow(workflowInput(ctx, { fetchImpl }));
    expect(result.trace.status).toBe('AGENT_TIMEOUT');
    expect(result.trace.aiGenerated).toBe(false);
    expect(result.trace.proposal).toBeUndefined();
  });

  it('treats missing tool calls / unstructured output as AGENT_INVALID_OUTPUT', async () => {
    const ctx = await makeContext();
    const fetchImpl = withTags(async () => jsonResponse({ message: { role: 'assistant', content: 'just buy it' } }));
    const result = await runAgentWorkflow(workflowInput(ctx, { fetchImpl }));
    expect(result.trace.status).toBe('AGENT_INVALID_OUTPUT');
    expect(result.trace.aiGenerated).toBe(true);
    expect(result.trace.proposal).toBeUndefined();
    expect(result.decision).toBeUndefined();
  });

  it('honours an explicit refuse tool call without selecting a slot', async () => {
    const ctx = await makeContext();
    const fetchImpl = twoPhaseChat([toolCall('refuse', { reason: 'No permitted offer matches goal' })]);
    const result = await runAgentWorkflow(workflowInput(ctx, { fetchImpl }));
    expect(result.trace.status).toBe('AGENT_REFUSED');
    expect(result.trace.aiGenerated).toBe(true);
    expect(result.trace.proposal).toBeUndefined();
    expect(result.trace.toolCalls.at(-1)?.policyDecision).toBe('AGENT_REFUSED');
  });

  it('rejects a tool call for a used slot or mismatched offer', async () => {
    const ctx = await makeContext(3);
    const fetchImpl = twoPhaseChat([
      toolCall('request_purchase', { offerId: 'offer-1', slot: 1, reasoning: 'reuse' }),
    ]);
    const result = await runAgentWorkflow(workflowInput(ctx, {
      usedSlots: [1],
      fetchImpl,
    }));
    expect(result.trace.status).toBe('POLICY_REJECTED');
    expect(result.trace.proposal).toBeUndefined();
    expect(result.trace.toolCalls.at(-1)?.policyDecision).toBe('POLICY_REJECTED');
  });

  it('rejects unknown tool calls and pseudo-code argument values', async () => {
    const ctx = await makeContext();
    const unknown = twoPhaseChat([toolCall('sign_and_submit', { slot: 1 })]);
    const r1 = await runAgentWorkflow(workflowInput(ctx, { fetchImpl: unknown }));
    expect(r1.trace.status).toBe('AGENT_INVALID_OUTPUT');
    expect(r1.trace.proposal).toBeUndefined();
    expect(r1.trace.toolCalls.at(-1)?.policyDecision).toBe('AGENT_INVALID_OUTPUT');

    const pseudocode = twoPhaseChat([
      toolCall('request_purchase', { offerId: '(list_offers())', slot: '(inspect_available_slots())', reasoning: 'bad' }),
    ]);
    const r2 = await runAgentWorkflow(workflowInput(ctx, { fetchImpl: pseudocode }));
    expect(r2.trace.status).toBe('AGENT_INVALID_OUTPUT');
    expect(r2.trace.proposal).toBeUndefined();
    expect(r2.trace.toolCalls.at(-1)?.policyDecision).toBe('AGENT_INVALID_OUTPUT');
  });

  it('policy engine still blocks the final decision even after a tool-approved proposal', async () => {
    const ctx = await makeContext();
    const fetchImpl = twoPhaseChat([
      toolCall('request_purchase', { offerId: 'offer-1', slot: 1, reasoning: 'valid offer' }),
    ]);
    const result = await runAgentWorkflow(workflowInput(ctx, {
      fetchImpl,
      policyContextExtra: { parentRevoked: true },
    }));
    expect(result.trace.status).toBe('POLICY_REJECTED');
    expect(result.trace.proposal).toBeUndefined();
    expect(result.decision?.ok).toBe(false);
  });
});
