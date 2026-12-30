import {
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import { hashCanonical } from './hash.ts';
import { generateKeyPair, signObject, verifyObject } from './keys.ts';

ed.etc.sha512Sync = (...messages: Uint8Array[]) =>
  sha512(ed.etc.concatBytes(...messages));
import type {
  Mandate,
  MandateBundle,
  MandateRequest,
  AgentCapability,
  LedgerAdapter,
  ErrorCode,
  RevocationEntry,
  DelegationCheckResult,
} from './protocol.ts';
import { MandateRequestSchema, stroopsToXlm, xlmToStroops } from './protocol.ts';
import { MAX_ATOMIC_REVOKE_OPS, NETWORK_PASSPHRASE } from './config.ts';
import { reconcileMandate } from './reconcile.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toStellarKeypair(secretOrSeed: string): Keypair {
  if (secretOrSeed.startsWith('S')) return Keypair.fromSecret(secretOrSeed);
  const bytes = Buffer.from(secretOrSeed, 'hex');
  return Keypair.fromRawEd25519Seed(bytes);
}

function publicKeyFrom(secretOrSeed: string): string {
  return toStellarKeypair(secretOrSeed).publicKey();
}

export function computeCommitmentHash(input: {
  mandateId: string;
  policyHash: string;
  slot: number;
  seq: string;
  payer: string;
  destination: string;
  amountStroops: string;
  maxTime: number;
}): string {
  return hashCanonical(input);
}

// ---------------------------------------------------------------------------
// Issue
// ---------------------------------------------------------------------------

export async function issueMandate(
  req: MandateRequest,
  secrets: {
    channelSecret: string;
    payerSecret: string;
    ownerSecret: string;
  },
  ledger: LedgerAdapter,
  opts?: {
    now?: number;
    policySigner?: { publicKey: string; secretKey: string };
  },
): Promise<MandateBundle> {
  const validated = MandateRequestSchema.parse(req);

  const ownerSecretHex = secrets.ownerSecret;
  if (!/^[0-9a-f]{64}$/.test(ownerSecretHex)) {
    throw new Error('ownerSecret must be a 32-byte Ed25519 seed (64 hex chars)');
  }

  const now = opts?.now ?? Date.now();
  const expiresMs = Date.parse(validated.expiresAt);
  if (!Number.isFinite(expiresMs)) throw new Error('Invalid expiresAt');
  if (expiresMs <= now + 60_000)
    throw new Error('expiresAt must be more than 60s in the future');
  if (expiresMs > now + 30 * 24 * 60 * 60 * 1000)
    throw new Error('expiresAt must be within 30 days');

  const channelPublic = publicKeyFrom(secrets.channelSecret);
  const payerPublic = publicKeyFrom(secrets.payerSecret);

  let baseSeq: bigint;
  try {
    baseSeq = BigInt(await ledger.loadAccountSequence(channelPublic));
  } catch (e) {
    throw new Error(`Cannot load channel sequence: ${e instanceof Error ? e.message : String(e)}`);
  }

  const nowIso = new Date(now).toISOString();
  const noncePayload = {
    version: 1,
    channel: channelPublic,
    payer: payerPublic,
    payees: validated.payees,
    amountsStroops: validated.amountsStroops,
    expiresAt: validated.expiresAt,
    parentMandateId: validated.parentMandateId,
    baseSeq: baseSeq.toString(),
    now: nowIso,
  };
  const mandateId = hashCanonical(noncePayload);

  const maxTime = Math.floor(expiresMs / 1000);
  const policyHash = hashCanonical({
    mandateId,
    channel: channelPublic,
    payer: payerPublic,
    payees: validated.payees,
    asset: 'XLM',
    amountsStroops: validated.amountsStroops,
    maxTime,
    parentMandateId: validated.parentMandateId,
  });

  const totalBudgetStroops = validated.amountsStroops.reduce(
    (a, b) => BigInt(a) + BigInt(b),
    0n,
  ).toString();
  const maxPerPaymentStroops = validated.amountsStroops.reduce(
    (m, a) => (BigInt(a) > m ? BigInt(a) : m),
    0n,
  ).toString();
  const windowSize = validated.amountsStroops.length;

  const ownerPublicKey = Buffer.from(
    ed.getPublicKey(Buffer.from(ownerSecretHex, 'hex')),
  ).toString('hex');

  // Default: ownerSecret signs the mandate. An explicit policySigner overrides.
  const policySigner = opts?.policySigner;
  const signerSecretHex = policySigner?.secretKey ?? ownerSecretHex;
  // Derive the public key from the signing secret so verification always matches.
  const effectivePublicKey = Buffer.from(
    ed.getPublicKey(Buffer.from(signerSecretHex, 'hex')),
  ).toString('hex');

  const commitments: Array<{
    slot: number;
    seq: string;
    destination: string;
    amountStroops: string;
    commitmentHash: string;
  }> = [];
  const envelopes: string[] = [];

  let idx = 0;
  for (const amountStroops of validated.amountsStroops) {
    idx += 1;
    const slot = idx;
    const commitmentSeq = (baseSeq + BigInt(slot)).toString();
    // TransactionBuilder stores source.sequenceNumber() + 1 as the tx sequence,
    // so we pass baseSeq + slot - 1 to land on baseSeq + slot.
    const accountSeq = (baseSeq + BigInt(slot - 1)).toString();
    const destination = validated.payees[(slot - 1) % validated.payees.length];
    const commitmentHash = computeCommitmentHash({
      mandateId,
      policyHash,
      slot,
      seq: commitmentSeq,
      payer: payerPublic,
      destination,
      amountStroops,
      maxTime,
    });

    const account = new SourceAccount(channelPublic, accountSeq);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE.toString(),
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 0, maxTime },
    })
      .addOperation(
        Operation.payment({
          source: payerPublic,
          destination,
          asset: Asset.native(),
          amount: stroopsToXlm(amountStroops),
        }),
      )
      .addMemo(Memo.hash(Buffer.from(commitmentHash, 'hex')))
      .build();

    tx.sign(toStellarKeypair(secrets.channelSecret));
    tx.sign(toStellarKeypair(secrets.payerSecret));
    envelopes.push(tx.toXDR());

    commitments.push({ slot, seq: commitmentSeq, destination, amountStroops, commitmentHash });
  }

  const ownerPayload: Record<string, unknown> = {
    version: 1,
    mandateId,
    channel: channelPublic,
    payer: payerPublic,
    payees: validated.payees,
    asset: 'XLM',
    maxPerPaymentStroops,
    totalBudgetStroops,
    windowSize,
    baseSeq: baseSeq.toString(),
    maxTime,
    expiresAt: validated.expiresAt,
    policyHash,
    commitments: commitments.map(({ slot, seq, destination, amountStroops, commitmentHash }) => ({
      slot,
      seq,
      destination,
      amountStroops,
      commitmentHash,
    })),
    ownerPublicKey: effectivePublicKey,
    label: validated.label,
    createdAt: nowIso,
    parentMandateId: validated.parentMandateId,
  };

  const ownerSignature = signObject(ownerPayload, signerSecretHex);

  const mandate: Mandate = {
    version: 1,
    mandateId,
    channel: channelPublic,
    payer: payerPublic,
    payees: validated.payees,
    asset: 'XLM',
    maxPerPaymentStroops,
    totalBudgetStroops,
    windowSize,
    baseSeq: baseSeq.toString(),
    maxTime,
    expiresAt: validated.expiresAt,
    policyHash,
    commitments,
    ownerPublicKey: effectivePublicKey,
    ownerSignature,
    parentMandateId: validated.parentMandateId,
    label: validated.label,
    createdAt: nowIso,
  };

  return {
    mode: ledger.network === 'stellar-testnet' ? 'stellar-testnet' : 'fixture',
    mandate,
    envelopes,
    channelSecret: secrets.channelSecret,
    payerSecret: secrets.payerSecret,
    ownerSecret: ownerSecretHex,
  };
}

class SourceAccount {
  accountId: () => string;
  sequenceNumber: () => string;
  constructor(accountId: string, sequenceNumber: string) {
    this.accountId = () => accountId;
    this.sequenceNumber = () => sequenceNumber;
  }
  incrementSequenceNumber() {}
}

export function toAgentCapability(bundle: MandateBundle): AgentCapability {
  return {
    mode: bundle.mode,
    mandate: structuredClone(bundle.mandate),
    envelopes: [...bundle.envelopes],
  };
}

export function verifyMandateSignature(mandate: Mandate): boolean {
  const { ownerSignature, ...rest } = mandate; // rest includes ownerPublicKey, matching what was signed
  return verifyObject(rest, ownerSignature, mandate.ownerPublicKey);
}

// ---------------------------------------------------------------------------
// Envelope parsing
// ---------------------------------------------------------------------------

export function parseEnvelope(
  xdr: string,
  expectedChannel: string,
  expectedPayer: string,
): {
  seq: string;
  source: string;
  memoHex?: string;
  maxTime?: number;
  payment?: {
    source: string;
    destination: string;
    amountStroops: string;
    asset: string;
  };
  signaturesValid: boolean;
} {
  try {
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE) as any;
    const txHash = tx.hash();
    const signatures: any[] = tx.signatures ?? [];

    const channelKp = Keypair.fromPublicKey(expectedChannel);
    const payerKp = Keypair.fromPublicKey(expectedPayer);

    let channelSigOk = false;
    let payerSigOk = false;
    for (const sig of signatures) {
      const sigBytes: Uint8Array = (sig as any).signature?.value ?? sig;
      if (channelKp.verify(txHash, sigBytes)) channelSigOk = true;
      if (payerKp.verify(txHash, sigBytes)) payerSigOk = true;
    }

    const source: string = tx.source ?? '';
    const seq: string = tx.sequence ? tx.sequence.toString() : '';
    const maxTime = tx.timeBounds ? Number(tx.timeBounds.maxTime) : undefined;

    let memoHex: string | undefined;
    const memo = tx.memo;
    if (memo && memo.type === 'hash') {
      memoHex = Buffer.from(memo.value, 'base64').toString('hex');
    }

    let payment: {
      source: string;
      destination: string;
      amountStroops: string;
      asset: string;
    } | undefined;
    const ops: any[] = tx.operations ?? [];
    for (const op of ops) {
      if (op.type === 'payment') {
        const opSource = op.source ?? source;
        const dest = op.destination;
        const amount = xlmToStroops(String(op.amount));
        payment = { source: opSource, destination: dest, amountStroops: amount, asset: 'XLM' };
        break;
      }
    }

    return {
      seq,
      source,
      memoHex,
      maxTime,
      payment,
      signaturesValid: channelSigOk && payerSigOk,
    };
  } catch {
    return {
      seq: '',
      source: '',
      memoHex: undefined,
      maxTime: undefined,
      payment: undefined,
      signaturesValid: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------

export async function revokeMandate(
  channel: string,
  channelSecret: string,
  bumpTo: string,
  ledger: LedgerAdapter,
  txSourceSecret?: string,
): Promise<{ hash: string; ledger: number }> {
  const source = txSourceSecret
    ? toStellarKeypair(txSourceSecret).publicKey()
    : channel;

  const account = new SourceAccount(source, (await ledger.loadAccountSequence(source)).toString());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE.toString(),
    networkPassphrase: Networks.TESTNET,
  })
    .setTimeout(0)
    .addOperation(Operation.bumpSequence({ bumpTo, source: channel }))
    .build();

  const signers: Keypair[] = [toStellarKeypair(channelSecret)];
  if (txSourceSecret && txSourceSecret !== channelSecret) {
    signers.push(toStellarKeypair(txSourceSecret));
  }
  for (const s of signers) tx.sign(s);

  const res = await ledger.submitEnvelope(tx.toXDR());
  return res;
}

export async function revokeTree(
  entries: Array<{ channel: string; channelSecret: string; bumpTo: string }>,
  ledger: LedgerAdapter,
): Promise<{ hash: string; ledger: number }> {
  if (entries.length === 0) throw new Error('revokeTree requires at least one entry');

  const firstChannel = entries[0].channel;
  const seqStr = await ledger.loadAccountSequence(firstChannel);

  const account = new SourceAccount(firstChannel, seqStr);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE.toString(),
    networkPassphrase: Networks.TESTNET,
  })
    .setTimeout(0);

  // One operation per entry (even if channels repeat)
  for (const e of entries) {
    (tx as any).addOperation(Operation.bumpSequence({ bumpTo: e.bumpTo, source: e.channel }));
  }

  const built = tx.build();
  // Sign once per unique channel
  const signedChannels = new Set<string>();
  for (const e of entries) {
    if (!signedChannels.has(e.channel)) {
      built.sign(toStellarKeypair(e.channelSecret));
      signedChannels.add(e.channel);
    }
  }

  const res = await ledger.submitEnvelope(built.toXDR());
  return res;
}

// ---------------------------------------------------------------------------
// Recursive delegation & atomic cascade revocation
// ---------------------------------------------------------------------------

export interface AncestorChainResult {
  ok: boolean;
  code?: ErrorCode;
  message?: string;
  ancestors: Mandate[]; // immediate parent first, root last
  cycleDetected: boolean;
}

/** Walk parent links to the root with cycle and depth protection. */
export function ancestorChain(
  mandate: Mandate,
  byId: Map<string, Mandate>,
): AncestorChainResult {
  const ancestors: Mandate[] = [];
  const visited = new Set<string>([mandate.mandateId]);
  let current = mandate;
  while (current.parentMandateId) {
    if (visited.has(current.parentMandateId)) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Delegation cycle detected', ancestors, cycleDetected: true };
    }
    if (ancestors.length >= 4) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Delegation depth exceeds 4', ancestors, cycleDetected: false };
    }
    const parent = byId.get(current.parentMandateId);
    if (!parent) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: `Parent mandate ${current.parentMandateId} not found`, ancestors, cycleDetected: false };
    }
    visited.add(parent.mandateId);
    ancestors.push(parent);
    current = parent;
  }
  return { ok: true, ancestors, cycleDetected: false };
}

/** Validate that a child mandate stays strictly within every ancestor's authority. */
export async function validateDelegation(
  child: Mandate,
  ancestors: Mandate[],
  bundles: MandateBundle[],
  ledger: LedgerAdapter,
  opts?: { now?: number; excludeSelf?: boolean },
): Promise<DelegationCheckResult> {
  if (!child.parentMandateId) return { ok: true };
  if (ancestors.length === 0) {
    return { ok: false, code: 'DELEGATION_WIDENING', message: 'Parent mandate not found' };
  }
  const now = opts?.now ?? Date.now();
  const all = bundles.filter((b) => (!opts?.excludeSelf || b.mandate.mandateId !== child.mandateId));

  for (const parent of ancestors) {
    if (!verifyMandateSignature(parent)) {
      return { ok: false, code: 'MANDATE_SIGNATURE_INVALID', message: `Ancestor ${parent.mandateId} signature invalid` };
    }
    if (parent.ownerPublicKey !== child.ownerPublicKey) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Child owner identity differs from ancestor' };
    }
    if (parent.payer !== child.payer) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Child payer differs from ancestor' };
    }
    if (parent.asset !== child.asset) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Child asset differs from ancestor' };
    }
    if (!child.payees.every((p) => parent.payees.includes(p))) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Child payees are not a subset of ancestor payees' };
    }
    if (BigInt(child.maxPerPaymentStroops) > BigInt(parent.maxPerPaymentStroops)) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Child per-payment budget exceeds ancestor' };
    }
    if (BigInt(child.maxTime) > BigInt(parent.maxTime)) {
      return { ok: false, code: 'DELEGATION_WIDENING', message: 'Child expiry exceeds ancestor expiry' };
    }
    if (now > parent.maxTime * 1000) {
      return { ok: false, code: 'MANDATE_EXPIRED', message: `Ancestor ${parent.mandateId} expired` };
    }
    const parentSeq = await ledger.loadAccountSequence(parent.channel);
    const highestParentSlot = parent.commitments[parent.commitments.length - 1];
    if (highestParentSlot && BigInt(parentSeq) >= BigInt(highestParentSlot.seq)) {
      return { ok: false, code: 'PARENT_REVOKED', message: `Ancestor ${parent.mandateId} channel fenced on-chain` };
    }

    // Budget attenuation: parent's remaining budget minus all sibling allocations.
    // Fail CLOSED if the ledger cannot be reconciled; never default spent to 0.
    let recon;
    try {
      recon = await reconcileMandate(parent, ledger, now);
    } catch (e) {
      return {
        ok: false,
        code: 'BUDGET_EXCEEDED',
        message: `Cannot verify ancestor ${parent.mandateId} settled budget: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    const spent = BigInt(recon.settledStroops);
    const siblingAllocated = all
      .filter((b) => b.mandate.parentMandateId === parent.mandateId && b.mandate.mandateId !== child.mandateId)
      .reduce((sum, b) => sum + BigInt(b.mandate.totalBudgetStroops), 0n);
    const remaining = BigInt(parent.totalBudgetStroops) - spent - siblingAllocated;
    if (remaining < 0n) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Ancestor budget already exhausted by settled payments and sibling delegations' };
    }
    if (BigInt(child.totalBudgetStroops) > remaining) {
      return {
        ok: false,
        code: 'DELEGATION_WIDENING',
        message: `Child total budget ${child.totalBudgetStroops} exceeds ancestor remaining budget ${remaining}`,
      };
    }
  }
  return { ok: true };
}

/** Verify at execution time that every ancestor is active and constraints still hold. */
export async function verifyAncestorsAtExecution(
  mandate: Mandate,
  bundles: MandateBundle[],
  ledger: LedgerAdapter,
  revocations: RevocationEntry[],
  opts?: { now?: number; parentRevoked?: boolean },
): Promise<{ ok: boolean; code?: ErrorCode; message?: string }> {
  if (!mandate.parentMandateId) return { ok: true };
  const byId = new Map(bundles.map((b) => [b.mandate.mandateId, b.mandate]));
  const chain = ancestorChain(mandate, byId);
  if (!chain.ok) return { ok: false, code: chain.code, message: chain.message };
  if (opts?.parentRevoked) {
    return { ok: false, code: 'PARENT_REVOKED', message: 'Parent mandate revoked' };
  }
  const revokedIds = new Set(revocations.map((r) => r.mandateId));
  for (const ancestor of chain.ancestors) {
    if (revokedIds.has(ancestor.mandateId)) {
      return { ok: false, code: 'PARENT_REVOKED', message: `Ancestor ${ancestor.mandateId} revoked` };
    }
  }
  return validateDelegation(mandate, chain.ancestors, bundles, ledger, opts);
}

export interface CascadeEntry {
  mandateId: string;
  channel: string;
  channelSecret: string;
  bumpTo: string;
}

/** Collect every descendant recursively, deduplicating channels and enforcing atomic op limits. */
export function planCascadeRevocations(
  rootId: string,
  bundles: MandateBundle[],
  maxOps = MAX_ATOMIC_REVOKE_OPS,
): { entries: CascadeEntry[]; cycleDetected: boolean; tooLarge: boolean } {
  const byId = new Map(bundles.map((b) => [b.mandate.mandateId, b]));
  const root = byId.get(rootId);
  if (!root) return { entries: [], cycleDetected: false, tooLarge: false };

  const seen = new Set<string>([rootId]);
  const queue: MandateBundle[] = [root];
  const entries: CascadeEntry[] = [];
  let cycleDetected = false;

  while (queue.length > 0) {
    const b = queue.shift()!;
    const bumpTo = (BigInt(b.mandate.baseSeq) + BigInt(b.mandate.windowSize)).toString();
    entries.push({ mandateId: b.mandate.mandateId, channel: b.mandate.channel, channelSecret: b.channelSecret!, bumpTo });
    for (const candidate of bundles) {
      if (candidate.mandate.parentMandateId !== b.mandate.mandateId) continue;
      if (seen.has(candidate.mandate.mandateId)) {
        cycleDetected = true;
        continue;
      }
      seen.add(candidate.mandate.mandateId);
      queue.push(candidate);
    }
  }

  // Deduplicate by channel (one BumpSequence per channel is sufficient), preserving first.
  const byChannel = new Map<string, CascadeEntry>();
  for (const e of entries) {
    const existing = byChannel.get(e.channel);
    if (!existing || BigInt(e.bumpTo) > BigInt(existing.bumpTo)) {
      byChannel.set(e.channel, e);
    }
  }
  const deduped = [...byChannel.values()];
  return {
    entries: deduped,
    cycleDetected,
    tooLarge: deduped.length > maxOps || entries.length > maxOps,
  };
}
