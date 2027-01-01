import { z } from 'zod';

export const G_ADDRESS = /^G[A-Z2-7]{55}$/;
export const HEX64 = /^[0-9a-f]{64}$/;
export const HEX128 = /^[0-9a-f]{128}$/;
export const STROOPS = /^[1-9][0-9]*$/;

export const MandateRequestSchema = z.object({
  label: z.string().min(1).max(80),
  payer: z.string().regex(G_ADDRESS),
  payees: z.array(z.string().regex(G_ADDRESS)).min(1).max(8),
  asset: z.literal('XLM'),
  amountsStroops: z.array(z.string().regex(STROOPS)).min(1).max(16),
  expiresAt: z.string().datetime(),
  parentMandateId: z.string().regex(HEX64).optional(),
});

export type MandateRequest = z.infer<typeof MandateRequestSchema>;

export const SlotCommitmentSchema = z.object({
  slot: z.number().int().min(1),
  seq: z.string().regex(/^[1-9][0-9]*$/),
  destination: z.string().regex(G_ADDRESS),
  amountStroops: z.string().regex(STROOPS),
  commitmentHash: z.string().regex(HEX64),
});

export type SlotCommitment = z.infer<typeof SlotCommitmentSchema>;

export const MandateSchema = z.object({
  version: z.literal(1),
  mandateId: z.string().regex(HEX64),
  channel: z.string().regex(G_ADDRESS),
  payer: z.string().regex(G_ADDRESS),
  payees: z.array(z.string().regex(G_ADDRESS)),
  asset: z.literal('XLM'),
  maxPerPaymentStroops: z.string().regex(STROOPS),
  totalBudgetStroops: z.string().regex(STROOPS),
  windowSize: z.number().int().min(1).max(16),
  baseSeq: z.string().regex(/^[1-9][0-9]*$/),
  maxTime: z.number().int().positive(),
  expiresAt: z.string().datetime(),
  policyHash: z.string().regex(HEX64),
  commitments: z.array(SlotCommitmentSchema).min(1).max(16),
  ownerPublicKey: z.string().regex(HEX64),
  ownerSignature: z.string().regex(HEX128),
  parentMandateId: z.string().regex(HEX64).optional(),
  label: z.string(),
  createdAt: z.string().datetime(),
});

export type Mandate = z.infer<typeof MandateSchema>;

export const MandateBundleSchema = z.object({
  mode: z.enum(['stellar-testnet', 'fixture']),
  mandate: MandateSchema,
  envelopes: z.array(z.string().min(1)),
  channelSecret: z.string().optional(),
  payerSecret: z.string().optional(),
  ownerSecret: z.string().optional(),
  sessionId: z.string().min(1).optional(),
});

export type MandateBundle = z.infer<typeof MandateBundleSchema>;

/** Public bundle handed to an agent: signed XDR envelopes only, never any private key. */
export interface AgentCapability {
  mode: 'stellar-testnet' | 'fixture';
  mandate: Mandate;
  envelopes: string[];
}

export const SettlementReceiptSchema = z.object({
  version: z.literal(1),
  receiptId: z.string().regex(HEX64),
  mandateId: z.string().regex(HEX64),
  policyHash: z.string().regex(HEX64),
  slot: z.number().int().min(1),
  seq: z.string().regex(/^[1-9][0-9]*$/),
  channel: z.string().regex(G_ADDRESS),
  payer: z.string().regex(G_ADDRESS),
  destination: z.string().regex(G_ADDRESS),
  amountStroops: z.string().regex(STROOPS),
  maxTime: z.number().int().positive(),
  commitmentHash: z.string().regex(HEX64),
  txHash: z.string().regex(HEX64),
  ledger: z.number().int().positive(),
  settlementMode: z.enum(['stellar-testnet', 'fixture']),
  createdAt: z.string().datetime(),
  resource: z.object({
    kind: z.string().min(1),
    digest: z.string().min(1),
    endpoint: z.string().optional(),
  }),
  auditorPublicKey: z.string().regex(HEX64).optional(),
  auditorSignature: z.string().regex(HEX128).optional(),
});

export type SettlementReceipt = z.infer<typeof SettlementReceiptSchema>;

export const DeliveryReceiptSchema = z.object({
  version: z.literal(1),
  deliveryId: z.string().regex(HEX64),
  offerId: z.string().min(1),
  resourceId: z.string().min(1),
  txHash: z.string().regex(HEX64),
  mandateId: z.string().regex(HEX64),
  channel: z.string().regex(G_ADDRESS),
  seq: z.string().regex(/^[1-9][0-9]*$/),
  digest: z.string().regex(HEX64),
  contentType: z.string().min(1),
  deliveredAt: z.string().datetime(),
  providerPublicKey: z.string().regex(HEX64),
  providerSignature: z.string().regex(HEX128),
});

export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;

export const ProviderOfferSchema = z.object({
  providerId: z.string().min(1).optional(),
  offerId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  resourceKind: z.string().min(1),
  endpoint: z.string().url(),
  providerAddress: z.string().regex(G_ADDRESS),
  asset: z.literal('XLM'),
  amountStroops: z.string().regex(STROOPS),
  expiresAt: z.string().datetime(),
  sourceAttribution: z.string().min(1),
});

export type ProviderOffer = z.infer<typeof ProviderOfferSchema>;

export interface DeliveredResource {
  offerId: string;
  resourceId: string;
  contentType: string;
  payload: unknown;
  canonicalBytesHash: string;
  receipt: DeliveryReceipt;
  sourceAttribution: string;
}

export const ErrorCodeSchema = z.enum([
  'MANDATE_SIGNATURE_INVALID',
  'SLOT_OUT_OF_RANGE',
  'SLOT_ALREADY_USED',
  'PAYEE_NOT_ALLOWED',
  'AMOUNT_EXCEEDS_SLOT',
  'BUDGET_EXCEEDED',
  'CHANNEL_FENCED',
  'MANDATE_EXPIRED',
  'ENVELOPE_TAMPERED',
  'COMMITMENT_MISMATCH',
  'PARENT_REVOKED',
  'DELEGATION_WIDENING',
  'RECEIPT_TAMPERED',
  'LEDGER_MISMATCH',
  'RATE_LIMIT_EXCEEDED',
  'CONCURRENT_SUBMISSION',
  'NETWORK_ERROR',
  'IN_FLIGHT',
  'TREE_TOO_LARGE',
  'IDEMPOTENCY_CONFLICT',
  'TIMESTAMP_UNIT_INVALID',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export interface Rejection {
  ok: false;
  code: ErrorCode;
  message: string;
  retryable: boolean;
  nextAction: string;
  detail?: Record<string, unknown>;
}

export interface PolicyDecisionSuccess {
  ok: true;
  // type discriminant ensures exhaustive narrowing against Rejection
  slot: number;
  envelopeXdr: string;
  commitmentHash: string;
  destination: string;
  amountStroops: string;
}

export type PolicyDecision = PolicyDecisionSuccess | Rejection;

export interface CheckRecord {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface VerificationResult {
  ok: boolean;
  receiptId: string;
  checks: CheckRecord[];
  errors: ErrorCode[];
  ledgerFact?: Record<string, unknown>;
}

export type ReconciliationState = 'SETTLED' | 'FENCED' | 'EXPIRED' | 'PENDING' | 'ANOMALY';

export interface ReconciliationEntry {
  slot: number;
  seq: string;
  commitmentHash: string;
  state: ReconciliationState;
  txHash?: string;
  detail: string;
  evidence?: {
    sourceAccount?: string;
    opSource?: string;
    destination?: string;
    amountStroops?: string;
    memoHex?: string;
    bumpTo?: string;
    bumpTxHash?: string;
    ledger?: number;
    successful?: boolean;
  };
}

export interface ReconciliationReport {
  mandateId: string;
  channel: string;
  channelSequence: string;
  confirmedBumpTo?: string;
  revocationTxHash?: string;
  now: number;
  settledStroops: string;
  remainingStroops: string;
  entries: ReconciliationEntry[];
  totals: Record<ReconciliationState, number>;
}

export interface LedgerTxFact {
  hash: string;
  ledger: number;
  successful: boolean;
  createdAt: string;
  sourceAccount: string;
  seqNum: string;
  feeCharged: string;
  memoType: string;
  memoHex?: string;
  maxTime?: number;
  minTime?: number;
  operations: Array<{
    type: string;
    source?: string;
    destination?: string;
    assetType?: string;
    assetCode?: string;
    amount?: string;
    bumpTo?: string;
  }>;
}

export interface SubmitResult {
  ok: boolean;
  hash?: string;
  ledger?: number;
  code?: string; // exact Horizon result code e.g. tx_bad_seq
  status?: number;
  message?: string;
  reconciled?: boolean; // true when outcome was recovered after ambiguous network failure
}

export interface LedgerAdapter {
  readonly network: 'stellar-testnet' | 'fixture';
  loadAccountSequence(account: string): Promise<string>;
  submitEnvelope(xdr: string): Promise<{ hash: string; ledger: number }>;
  submitEnvelopeRaw(xdr: string): Promise<SubmitResult>;
  getTransaction(hash: string): Promise<LedgerTxFact | null>;
  getTransactionsForAccount(account: string, limit?: number, seqRange?: { min: string; max: string }): Promise<LedgerTxFact[]>;
}

export interface PolicyContext {
  capability: AgentCapability;
  slot: number;
  requestedAmountStroops?: string;
  requestedDestination?: string;
  /** Unix seconds (never milliseconds). Mandate maxTime is Unix seconds. */
  nowSeconds?: number;
  /** Injectable clock returning Unix seconds; takes precedence over nowSeconds. */
  clock?: () => number;
  channelSequence: string;
  usedSlots?: number[];
  parentRevoked?: boolean;
  recentRequests?: number;
  delegation?: DelegationCheckResult;
}

export interface DelegationCheckResult {
  ok: boolean;
  code?: ErrorCode;
  message?: string;
}

export interface RevocationEntry {
  mandateId: string;
  txHash: string;
  ledger: number;
  createdAt: string;
  bumpTo?: string;
  channel?: string;
}

export type AttackStatus =
  | 'EXECUTED_AND_BLOCKED'
  | 'EXECUTED_AND_NOT_BLOCKED'
  | 'SKIPPED'
  | 'ERROR';

export interface AttackResult {
  id: string;
  name: string;
  category: string;
  expectedCode: ErrorCode | 'tx_bad_seq';
  status: AttackStatus;
  blocked: boolean;
  actualCode: string;
  evidence: Record<string, unknown>;
  onChainProof?: string;
}

export interface AttackSuiteResult {
  attacks: AttackResult[];
  total: number;
  executedCount: number;
  blockedCount: number;
  failedCount: number;
  skippedCount: number;
  errorCount: number;
  liveReplayEvidence?: {
    status: string;
    txHash?: string;
    horizonCode?: string;
    note: string;
  };
}

export type AgentStopStatus =
  | 'AGENT_PROPOSAL'
  | 'AGENT_PROVIDER_UNAVAILABLE'
  | 'AGENT_TIMEOUT'
  | 'AGENT_INVALID_OUTPUT'
  | 'AGENT_REFUSED'
  | 'POLICY_REJECTED';

export interface ToolCallRecord {
  traceId: string;
  requestId: string;
  timestamp: string;
  actor: string;
  tool: string;
  input: unknown;
  result: unknown;
  latencyMs: number;
  policyDecision?: string;
}

export interface AgentTrace {
  traceId: string;
  sessionId: string;
  mandateId: string;
  requestId: string;
  intent: string;
  startedAt: string;
  status: AgentStopStatus;
  aiGenerated: boolean;
  model?: string;
  modelDigest?: string;
  toolCalls: ToolCallRecord[];
  stages: Array<{ name: string; state: 'ok' | 'rejected' | 'skipped'; detail: string }>;
  proposal?: {
    offerId: string;
    slot: number;
    destination: string;
    amountStroops: string;
    reasoning: string;
  };
  outcome?: Record<string, unknown>;
}

export function stroopsToXlm(stroops: string): string {
  const n = BigInt(stroops);
  const whole = n / 10000000n;
  const frac = (n % 10000000n).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function xlmToStroops(xlm: string): string {
  const m = /^([0-9]+)(?:\.([0-9]{1,7}))?$/.exec(xlm.trim());
  if (!m) throw new Error('Invalid XLM amount');
  const n = BigInt(m[1]) * 10000000n + BigInt((m[2] ?? '').padEnd(7, '0'));
  if (n <= 0n) throw new Error('Amount must be positive');
  return n.toString();
}
