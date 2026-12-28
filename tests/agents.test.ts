import { afterEach, describe, expect, it, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { getOllamaModelDigest, planPurchase } from '../src/agents.js';
import { OLLAMA_MODEL, OLLAMA_URL } from '../src/config.js';
import { generateKeyPair } from '../src/keys.js';
import { issueMandate, toAgentCapability } from '../src/mandate.js';
import { evaluateRequest } from '../src/policy.js';
import type { AgentCapability, LedgerAdapter } from '../src/protocol.js';

async function makeCapability(windowSize = 3): Promise<AgentCapability> {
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
  return toAgentCapability(bundle);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function validOllamaProposal(overrides: Record<string, unknown> = {}) {
  return {
    action: 'purchase',
    slot: 2,
    destination: null as string | null,
    amountStroops: '2000',
    resourceKind: 'market-data',
    resourceDigest: 'digest-abc',
    reasoning: 'Slot 2 fits the requested data purchase.',
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('agents.ts — explicit fixture planner', () => {
  it('fixture mode returns deterministic first slot and never claims ai_generated', async () => {
    const cap = await makeCapability();
    const res = await planPurchase(cap, 'buy market data', { mode: 'fixture' });
    expect(res.mode).toBe('fixture');
    expect(res.ai_generated).toBe(false);
    expect(res.proposal.action).toBe('purchase');
    expect(res.proposal.slot).toBe(1);
    expect(res.proposal.destination).toBe(cap.mandate.payees[0]);
    expect(res.proposal.amountStroops).toBe('2000');
    expect(res.proposal.reasoning).toMatch(/NOT AI-generated/i);
  });

  it('fixture mode skips used slots and picks first unused slot', async () => {
    const cap = await makeCapability(4);
    const res = await planPurchase(cap, 'buy compute', {
      mode: 'fixture',
      usedSlots: [1, 3],
    });
    expect(res.ai_generated).toBe(false);
    expect(res.mode).toBe('fixture');
    expect(res.proposal.slot).toBe(2);
    expect(res.proposal.destination).toBe(cap.mandate.commitments[1].destination);
    expect(res.proposal.amountStroops).toBe(cap.mandate.commitments[1].amountStroops);
  });

  it('fixture mode refuses cleanly when all slots are used (ai_generated false)', async () => {
    const cap = await makeCapability(2);
    const res = await planPurchase(cap, 'buy more', {
      mode: 'fixture',
      usedSlots: [1, 2],
    });
    expect(res.ai_generated).toBe(false);
    expect(res.mode).toBe('fixture');
    expect(res.proposal.action).toBe('refuse');
    expect(res.proposal.slot).toBeNull();
    expect(res.proposal.destination).toBeNull();
    expect(res.proposal.amountStroops).toBeNull();
  });

  it('fixture mode never calls Ollama even if fetchImpl is supplied', async () => {
    const cap = await makeCapability();
    const fetchImpl = vi.fn<typeof fetch>();
    const res = await planPurchase(cap, 'goal', { mode: 'fixture', fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(res.ai_generated).toBe(false);
  });

  it('default mode falls back to explicitly-labelled fixture when Ollama network fails', async () => {
    const cap = await makeCapability();
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'));
    const res = await planPurchase(cap, 'goal', { fetchImpl });
    expect(res.mode).toBe('fixture');
    expect(res.ai_generated).toBe(false);
    expect(res.proposal.action).toBe('purchase');
    expect(res.proposal.reasoning).toMatch(/Ollama unreachable/i);
  });

  it('default mode falls back to explicitly-labelled fixture on Ollama HTTP 503', async () => {
    const cap = await makeCapability();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('service unavailable', { status: 503 }),
    );
    const res = await planPurchase(cap, 'goal', { fetchImpl });
    expect(res.mode).toBe('fixture');
    expect(res.ai_generated).toBe(false);
  });

  it('fixture planner selects lowest unused slot deterministically', async () => {
    const cap = await makeCapability(3);
    const shuffled: AgentCapability = {
      ...cap,
      mandate: { ...cap.mandate, commitments: [...cap.mandate.commitments].reverse() },
    };
    const res = await planPurchase(shuffled, 'goal', { mode: 'fixture', usedSlots: [1] });
    expect(res.proposal.slot).toBe(2);
  });
});

describe('agents.ts — Ollama request boundary & structured output', () => {
  it('planner never receives private keys or raw envelopes, only public mandate + count + goal + used slots', async () => {
    const base = await makeCapability(3);
    const ownerSeed = generateKeyPair().secretKey;
    const channelSecret = Keypair.random().secret();
    const payerSecret = Keypair.random().secret();
    // Deliberately poison the object handed to the planner with secrets and extra fields.
    const poisoned = Object.assign({}, base, {
      channelSecret,
      payerSecret,
      ownerSecret: ownerSeed,
      secret: ownerSeed,
    }) as AgentCapability;

    let capturedBody = '';
    let capturedUrl = '';
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? '');
      const proposal = validOllamaProposal({
        slot: 2,
        destination: base.mandate.commitments[1].destination,
      });
      return jsonResponse({ response: JSON.stringify(proposal) });
    });

    const res = await planPurchase(poisoned, 'Purchase weather feed slot', {
      mode: 'ollama',
      usedSlots: [1],
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(capturedUrl).toBe(`${OLLAMA_URL}/api/generate`);
    expect(capturedBody).not.toContain(channelSecret);
    expect(capturedBody).not.toContain(payerSecret);
    expect(capturedBody).not.toContain(ownerSeed);
    // Raw XDR envelopes must not be shipped in prompt; only envelope count.
    for (const xdr of base.envelopes) {
      expect(capturedBody).not.toContain(xdr.slice(0, 40));
    }

    const parsedReq = JSON.parse(capturedBody);
    expect(parsedReq.model).toBe(OLLAMA_MODEL);
    expect(parsedReq.stream).toBe(false);
    expect(parsedReq.think).toBe(false);
    expect(parsedReq.options).toEqual({ temperature: 0, num_predict: 384 });
    expect(parsedReq.format).toBeDefined();
    expect(parsedReq.format.type).toBe('object');
    expect(parsedReq.prompt).toContain('Purchase weather feed slot');
    expect(parsedReq.prompt).toContain('"usedSlots":[1]');
    expect(parsedReq.prompt).toContain('"envelopeCount":3');
    expect(parsedReq.prompt).toContain(base.mandate.commitments[0].destination);
    expect(parsedReq.prompt).toMatch(/cannot invent authority/i);
    expect(res.ai_generated).toBe(true);
    expect(res.mode).toBe('ollama');
  });

  it('accepts valid Ollama structured purchase output and preserves raw text', async () => {
    const cap = await makeCapability(3);
    const proposal = validOllamaProposal({
      slot: 2,
      destination: cap.mandate.commitments[1].destination,
    });
    const raw = JSON.stringify(proposal);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ response: raw }));
    const res = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl });
    expect(res.ai_generated).toBe(true);
    expect(res.mode).toBe('ollama');
    expect(res.model).toBe(OLLAMA_MODEL);
    expect(res.raw).toBe(raw);
    expect(res.proposal).toEqual(proposal);
  });

  it('accepts valid Ollama refusal output', async () => {
    const cap = await makeCapability(2);
    const proposal = validOllamaProposal({
      action: 'refuse',
      slot: null,
      destination: null,
      amountStroops: null,
      reasoning: 'Goal cannot be satisfied with remaining budget.',
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ response: JSON.stringify(proposal) }));
    const res = await planPurchase(cap, 'buy a yacht', { mode: 'ollama', fetchImpl });
    expect(res.ai_generated).toBe(true);
    expect(res.proposal.action).toBe('refuse');
    expect(res.proposal.slot).toBeNull();
  });

  it('malformed non-JSON Ollama output becomes refusal with ai_generated true and is never repaired', async () => {
    const cap = await makeCapability(2);
    const malformed = '{"action":"purchase","slot":1,"destination":"G';
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ response: malformed }));
    const res = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl });
    expect(res.ai_generated).toBe(true);
    expect(res.mode).toBe('ollama');
    expect(res.proposal.action).toBe('refuse');
    expect(res.proposal.slot).toBeNull();
    expect(res.proposal.destination).toBeNull();
    expect(res.proposal.amountStroops).toBeNull();
    expect(res.proposal.reasoning).toMatch(/malformed/i);
    expect(res.proposal.reasoning).toMatch(/dropped/i);
    expect(res.raw).toBe(malformed);
  });

  it('markdown code-fenced JSON is NOT repaired — treated as invalid JSON refusal', async () => {
    const cap = await makeCapability(2);
    const fenced = '```json\n{"action":"purchase","slot":1}\n```';
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ response: fenced }));
    const res = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl });
    expect(res.proposal.action).toBe('refuse');
    expect(res.proposal.slot).toBeNull();
    expect(res.ai_generated).toBe(true);
  });

  it('valid JSON violating Zod schema becomes refusal (missing required fields / wrong types)', async () => {
    const cap = await makeCapability(2);
    const badSchema = JSON.stringify({
      action: 'purchase',
      slot: '1', // wrong type: string instead of number
      destination: 12345, // wrong type
      amountStroops: '2000',
      // missing resourceKind, resourceDigest, reasoning
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ response: badSchema }));
    const res = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl });
    expect(res.ai_generated).toBe(true);
    expect(res.proposal.action).toBe('refuse');
    expect(res.proposal.slot).toBeNull();
    expect(res.proposal.reasoning).toMatch(/schema validation failed/i);
    expect(res.raw).toBe(badSchema);
  });

  it('Zod strictness rejects extra hallucinated authority fields (e.g. secretKey, extraAmount)', async () => {
    const cap = await makeCapability(2);
    const extra = JSON.stringify({
      ...validOllamaProposal({ destination: cap.mandate.commitments[1].destination }),
      channelSecret: 'SINJECTED',
      extraAuthority: true,
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ response: extra }));
    const res = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl });
    expect(res.proposal.action).toBe('refuse');
    expect(res.ai_generated).toBe(true);
  });

  it('Ollama error object without response field is refused, not treated as success', async () => {
    const cap = await makeCapability(2);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ error: 'model "qwen3:4b" not found' }));
    const res = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl });
    expect(res.ai_generated).toBe(true);
    expect(res.proposal.action).toBe('refuse');
    expect(res.proposal.slot).toBeNull();
  });

  it('planner is outside security boundary: valid-but-overreaching LLM proposal is still blocked by real policy engine', async () => {
    const cap = await makeCapability(3);
    const attacker = Keypair.random().publicKey();
    const evilProposal = validOllamaProposal({
      slot: 1,
      destination: attacker,
      amountStroops: (BigInt(cap.mandate.commitments[0].amountStroops) * 50n).toString(),
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ response: JSON.stringify(evilProposal) }));
    const res = await planPurchase(cap, 'buy data', { mode: 'ollama', fetchImpl });

    // Planner itself is outside boundary and faithfully reports the LLM proposal.
    expect(res.ai_generated).toBe(true);
    expect(res.proposal.action).toBe('purchase');
    expect(res.proposal.destination).toBe(attacker);

    // Policy engine refuses the attempt.
    const decision = evaluateRequest({
      capability: cap,
      slot: res.proposal.slot!,
      requestedDestination: res.proposal.destination!,
      requestedAmountStroops: res.proposal.amountStroops!,
      channelSequence: cap.mandate.baseSeq,
      now: Math.floor(Date.now() / 1000),
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.code).toBe('PAYEE_NOT_ALLOWED');
  });

  it('attaches modelDigest from /api/tags when available without failing when tags lookup fails', async () => {
    const cap = await makeCapability(2);
    const proposal = validOllamaProposal({
      destination: cap.mandate.commitments[1].destination,
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input).endsWith('/api/tags')) {
        return jsonResponse({ models: [{ name: OLLAMA_MODEL, digest: 'sha256:deadbeef' }] });
      }
      return jsonResponse({ response: JSON.stringify(proposal) });
    });
    const res = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl });
    expect(res.modelDigest).toBe('sha256:deadbeef');

    const fetchNoTags = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input) => {
        if (String(input).endsWith('/api/tags')) throw new Error('tags offline');
        return jsonResponse({ response: JSON.stringify(proposal) });
      });
    const res2 = await planPurchase(cap, 'goal', { mode: 'ollama', fetchImpl: fetchNoTags });
    expect(res2.modelDigest).toBeUndefined();
    expect(res2.ai_generated).toBe(true);
  });
});

describe('agents.ts — getOllamaModelDigest', () => {
  it('finds OLLAMA_MODEL digest from /api/tags', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        models: [
          { name: 'other:1b', digest: 'sha256:other' },
          { name: OLLAMA_MODEL, model: OLLAMA_MODEL, digest: 'sha256:cafebabe' },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const digest = await getOllamaModelDigest();
    expect(digest).toBe('sha256:cafebabe');
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${OLLAMA_URL}/api/tags`);
  });

  it('returns undefined on network failure, non-200 or missing model', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    expect(await getOllamaModelDigest()).toBeUndefined();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('err', { status: 500 })));
    expect(await getOllamaModelDigest()).toBeUndefined();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ models: [{ name: 'other', digest: 'x' }] })),
    );
    expect(await getOllamaModelDigest()).toBeUndefined();
  });
});
