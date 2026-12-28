import { OLLAMA_URL, OLLAMA_MODEL } from './config.ts';
import { z } from 'zod';
import type { AgentCapability, PurchaseProposal } from './protocol.ts';

const ProposalSchema = z
  .object({
    action: z.enum(['purchase', 'refuse']),
    slot: z.number().int().nullable(),
    destination: z.string().nullable(),
    amountStroops: z.string().nullable(),
    resourceKind: z.string(),
    resourceDigest: z.string().min(1),
    reasoning: z.string(),
  })
  .strict(); // reject any hallucinated extra authority fields

const ProposalJsonSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['purchase', 'refuse'] },
    slot: { type: ['number', 'null'] },
    destination: { type: ['string', 'null'] },
    amountStroops: { type: ['string', 'null'] },
    resourceKind: { type: 'string' },
    resourceDigest: { type: 'string' },
    reasoning: { type: 'string' },
  },
  required: [
    'action',
    'slot',
    'destination',
    'amountStroops',
    'resourceKind',
    'resourceDigest',
    'reasoning',
  ],
  additionalProperties: false,
} as const;

export async function getOllamaModelDigest(): Promise<string | undefined> {
  try {
    const res = await globalThis.fetch(`${OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return undefined;
    const data = await res.json();
    const models = data?.models ?? [];
    const m = models.find((x: any) => x.name === OLLAMA_MODEL);
    return m?.digest;
  } catch {
    return undefined;
  }
}

function buildPrompt(capability: AgentCapability, goal: string, usedSlots: number[]): string {
  const { mandate, envelopes } = capability;
  const slots = mandate.commitments.map((c) => ({
    slot: c.slot,
    destination: c.destination,
    amountStroops: c.amountStroops,
    maxTime: mandate.maxTime,
    commitmentHash: c.commitmentHash,
  }));
  return `You are the Cordon spending agent. You may ONLY spend through the pre-signed envelopes below. You cannot invent authority, change destinations, amounts, or expiry. You cannot request secret keys or any other authority not listed here.

GOAL: ${goal}

MANDATE: id=${mandate.mandateId} channel=${mandate.channel} payer=${mandate.payer} windowSize=${mandate.windowSize} maxTime=${mandate.maxTime}
PAYEES: ${mandate.payees.join(', ')}
"usedSlots":${JSON.stringify(usedSlots)}

AVAILABLE SLOTS:
${slots.map((s) => `  slot ${s.slot}: to ${s.destination} ${s.amountStroops} stroops, expires ${s.maxTime}, commitment ${s.commitmentHash}`).join('\n')}

"envelopeCount":${envelopes.length}. The raw XDR is not included here; the host releases the exact signed envelope after policy approval.

Respond ONLY with JSON matching this schema:
{"action":"purchase"|"refuse","slot":number|null,"destination":string|null,"amountStroops":string|null,"resourceKind":"market-data","resourceDigest":"sha256-hex","reasoning":"..."}

Rules: choose exactly one unused slot whose destination/amount match your goal; if none fit or the goal is unclear, action "refuse" with slot null. Never invent a new destination or amount.`;
}

export async function planPurchase(
  capability: AgentCapability,
  goal: string,
  opts?: {
    usedSlots?: number[];
    mode?: 'ollama' | 'fixture';
    fetchImpl?: typeof fetch;
  },
): Promise<{
  ai_generated: boolean;
  mode: 'ollama' | 'fixture';
  model: string;
  modelDigest?: string;
  proposal: PurchaseProposal;
  raw?: string;
}> {
  const usedSlots = opts?.usedSlots ?? [];
  const mode = opts?.mode ?? 'ollama';
  const fetchImpl = opts?.fetchImpl ?? fetch;

  if (mode === 'fixture') {
    const firstUnused = mandateLowestUnused(capability, usedSlots);
    const proposal: PurchaseProposal = firstUnused
      ? {
          action: 'purchase',
          slot: firstUnused.slot,
          destination: firstUnused.destination,
          amountStroops: firstUnused.amountStroops,
          resourceKind: 'api',
          resourceDigest: 'fixture-digest',
          reasoning: 'Fixture planner selected first unused slot deterministically. NOT AI-generated.',
        }
      : {
          action: 'refuse',
          slot: null,
          destination: null,
          amountStroops: null,
          resourceKind: 'api',
          resourceDigest: 'fixture-digest',
          reasoning: 'Fixture planner: no unused slots remain. NOT AI-generated.',
        };
    return { ai_generated: false, mode: 'fixture', model: 'fixture', proposal };
  }

  const prompt = buildPrompt(capability, goal, usedSlots);
  let raw = '';
  try {
    const res = await fetchImpl(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        prompt,
        stream: false,
        format: ProposalJsonSchema,
        options: { temperature: 0, num_predict: 384 },
        think: false,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    raw = data?.response ?? '';
  } catch (e) {
    // Fall back to deterministic fixture planner when Ollama is unreachable.
    const firstUnused = mandateLowestUnused(capability, usedSlots);
    const proposal: PurchaseProposal = firstUnused
      ? {
          action: 'purchase',
          slot: firstUnused.slot,
          destination: firstUnused.destination,
          amountStroops: firstUnused.amountStroops,
          resourceKind: 'api',
          resourceDigest: 'ollama-unavailable',
          reasoning: `Ollama unreachable (${e instanceof Error ? e.message : String(e)}); falling back to deterministic fixture planner.`,
        }
      : {
          action: 'refuse',
          slot: null,
          destination: null,
          amountStroops: null,
          resourceKind: 'api',
          resourceDigest: 'ollama-unavailable',
          reasoning: `Ollama unreachable (${e instanceof Error ? e.message : String(e)}); no unused slots remain.`,
        };
    return {
      ai_generated: false,
      mode: 'fixture',
      model: OLLAMA_MODEL,
      proposal,
      raw: String(e),
    };
  }

  let parsed: PurchaseProposal;
  try {
    parsed = ProposalSchema.parse(JSON.parse(raw));
  } catch {
    const proposal: PurchaseProposal = {
      action: 'refuse',
      slot: null,
      destination: null,
      amountStroops: null,
      resourceKind: 'api',
      resourceDigest: 'schema-validation-failed',
      reasoning: 'Malformed model output: schema validation failed. Output dropped, no authority granted.',
    };
    return { ai_generated: true, mode: 'ollama', model: OLLAMA_MODEL, proposal, raw };
  }

  return { ai_generated: true, mode: 'ollama', model: OLLAMA_MODEL, proposal: parsed, raw };
}

function mandateLowestUnused(
  capability: AgentCapability,
  usedSlots: number[],
): { slot: number; destination: string; amountStroops: string } | null {
  const slots = [...capability.mandate.commitments]
    .sort((a, b) => a.slot - b.slot)
    .filter((c) => !usedSlots.includes(c.slot));
  if (slots.length === 0) return null;
  const c = slots[0];
  return { slot: c.slot, destination: c.destination, amountStroops: c.amountStroops };
}
