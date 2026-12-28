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
} from './protocol.ts';
import { MandateRequestSchema, stroopsToXlm, xlmToStroops } from './protocol.ts';
import { NETWORK_PASSPHRASE } from './config.ts';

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
    mandate: bundle.mandate,
    envelopes: bundle.envelopes,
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
