import * as ed from '@noble/ed25519';
import {
  Account,
  Asset,
  FeeBumpTransaction,
  Keypair,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { NETWORK_PASSPHRASE } from '../src/config.js';
import { canonicalJson, sha256Hex } from '../src/hash.js';
import {
  computeCommitmentHash,
  issueMandate,
  parseEnvelope,
  revokeMandate,
  revokeTree,
  toAgentCapability,
  verifyMandateSignature,
} from '../src/mandate.js';
import {
  MandateBundleSchema,
  MandateRequestSchema,
  MandateSchema,
  xlmToStroops,
  type LedgerAdapter,
  type LedgerTxFact,
  type MandateRequest,
} from '../src/protocol.js';

class InMemoryLedger implements LedgerAdapter {
  readonly network: 'stellar-testnet' | 'fixture';
  readonly sequences = new Map<string, bigint>();
  readonly submitted: Array<{ xdr: string; tx: Transaction; hash: string; ledger: number; fact: LedgerTxFact }> = [];
  private nextLedger = 1000;

  constructor(network: 'stellar-testnet' | 'fixture' = 'fixture') {
    this.network = network;
  }

  async loadAccountSequence(account: string): Promise<string> {
    return (this.sequences.get(account) ?? 1000n).toString();
  }

  async submitEnvelope(xdr: string): Promise<{ hash: string; ledger: number }> {
    const parsed = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    if (parsed instanceof FeeBumpTransaction) throw new Error('fee bump not supported in fixture');
    const hash = Buffer.from(parsed.hash()).toString('hex');
    const ledger = this.nextLedger++;
    const fact: LedgerTxFact = {
      hash,
      ledger,
      successful: true,
      createdAt: new Date(0).toISOString(),
      sourceAccount: parsed.source,
      seqNum: parsed.sequence,
      feeCharged: parsed.fee,
      memoType: parsed.memo.type,
      memoHex:
        parsed.memo.type === 'hash'
          ? Buffer.from(parsed.memo.value as Uint8Array).toString('hex')
          : undefined,
      maxTime: parsed.timeBounds?.maxTime ? Number(parsed.timeBounds.maxTime) : undefined,
      minTime: parsed.timeBounds?.minTime ? Number(parsed.timeBounds.minTime) : undefined,
      operations: parsed.operations.map((op) => {
        const base: LedgerTxFact['operations'][number] = { type: op.type };
        if ('source' in op && op.source) base.source = op.source;
        if (op.type === 'payment') {
          base.destination = op.destination;
          base.assetType = op.asset.isNative() ? 'native' : op.asset.code;
          base.amount = op.amount;
        }
        if (op.type === 'bumpSequence') base.bumpTo = op.bumpTo;
        return base;
      }),
    };
    this.submitted.push({ xdr, tx: parsed, hash, ledger, fact });
    return { hash, ledger };
  }

  async submitEnvelopeRaw(xdr: string) {
    return { ok: true, ...(await this.submitEnvelope(xdr)) };
  }

  async getTransaction(hash: string): Promise<LedgerTxFact | null> {
    return this.submitted.find((s) => s.hash === hash)?.fact ?? null;
  }

  async getTransactionsForAccount(account: string, limit?: number): Promise<LedgerTxFact[]> {
    const matching = this.submitted
      .filter((s) => s.fact.sourceAccount === account || s.fact.operations.some((o) => o.source === account))
      .map((s) => s.fact);
    return limit === undefined ? matching : matching.slice(0, limit);
  }
}

function deterministicKeypair(seedByte: number): Keypair {
  return Keypair.fromRawEd25519Seed(Buffer.alloc(32, seedByte));
}

const CHANNEL = deterministicKeypair(1);
const PAYER = deterministicKeypair(2);
const PAYEE_A = deterministicKeypair(3).publicKey();
const PAYEE_B = deterministicKeypair(4).publicKey();
const OWNER_SECRET = '22'.repeat(32);
const OWNER_PUBLIC = Buffer.from(ed.getPublicKey(Buffer.from(OWNER_SECRET, 'hex'))).toString('hex');
const NOW_MS = Date.parse('2026-06-01T00:00:00.000Z');
const EXPIRES_AT = new Date(NOW_MS + 3600_000).toISOString();

function makeRequest(overrides: Partial<MandateRequest> = {}): MandateRequest {
  return {
    label: 'test mandate',
    payer: PAYER.publicKey(),
    payees: [PAYEE_A, PAYEE_B],
    asset: 'XLM',
    amountsStroops: ['10000000'],
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

function makeSecrets(overrides: Partial<{ channelSecret: string; payerSecret: string; ownerSecret: string }> = {}) {
  return {
    channelSecret: CHANNEL.secret(),
    payerSecret: PAYER.secret(),
    ownerSecret: OWNER_SECRET,
    ...overrides,
  };
}

async function issueValid(
  reqOverrides: Partial<MandateRequest> = {},
  ledger = new InMemoryLedger(),
  now = NOW_MS,
) {
  return issueMandate(makeRequest(reqOverrides), makeSecrets(), ledger, { now });
}

describe('computeCommitmentHash', () => {
  const base = {
    mandateId: 'a'.repeat(64),
    policyHash: 'b'.repeat(64),
    slot: 1,
    seq: '1001',
    payer: PAYER.publicKey(),
    destination: PAYEE_A,
    amountStroops: '10000000',
    maxTime: 1780279200,
  };

  it('is sha256 of canonicalJson of the input', () => {
    expect(computeCommitmentHash(base)).toBe(sha256Hex(canonicalJson(base)));
    expect(computeCommitmentHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is independent of object key insertion order', () => {
    const shuffled = {
      maxTime: base.maxTime,
      destination: base.destination,
      seq: base.seq,
      amountStroops: base.amountStroops,
      slot: base.slot,
      payer: base.payer,
      policyHash: base.policyHash,
      mandateId: base.mandateId,
    };
    expect(computeCommitmentHash(shuffled)).toBe(computeCommitmentHash(base));
  });

  it('changes when any binding field changes', () => {
    const original = computeCommitmentHash(base);
    const mutations = [
      { mandateId: 'c'.repeat(64) },
      { policyHash: 'd'.repeat(64) },
      { slot: 2 },
      { seq: '1002' },
      { payer: PAYEE_B },
      { destination: PAYEE_B },
      { amountStroops: '10000001' },
      { maxTime: base.maxTime + 1 },
    ];
    for (const mutation of mutations) {
      expect(computeCommitmentHash({ ...base, ...mutation })).not.toBe(original);
    }
  });
});

describe('issueMandate', () => {
  it('issues a single-slot mandate returning secrets in the bundle', async () => {
    const ledger = new InMemoryLedger();
    const bundle = await issueValid({}, ledger);
    expect(bundle.mode).toBe('fixture');
    expect(bundle.mandate.windowSize).toBe(1);
    expect(bundle.envelopes).toHaveLength(1);
    expect(bundle.channelSecret).toBe(CHANNEL.secret());
    expect(bundle.payerSecret).toBe(PAYER.secret());
    expect(bundle.ownerSecret).toBe(OWNER_SECRET);
    expect(MandateBundleSchema.parse(bundle)).toEqual(bundle);
    expect(MandateSchema.parse(bundle.mandate)).toEqual(bundle.mandate);
  });

  it('issues a five-slot mandate with five distinct envelopes and commitments', async () => {
    const bundle = await issueValid({
      amountsStroops: ['10000000', '20000000', '30000000', '40000000', '50000000'],
    });
    expect(bundle.mandate.windowSize).toBe(5);
    expect(bundle.envelopes).toHaveLength(5);
    expect(bundle.mandate.commitments.map((c) => c.slot)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(bundle.envelopes).size).toBe(5);
    expect(new Set(bundle.mandate.commitments.map((c) => c.commitmentHash)).size).toBe(5);
    expect(bundle.mandate.commitments.map((c) => c.seq)).toEqual(['1001', '1002', '1003', '1004', '1005']);
  });

  it('is deterministic for identical inputs', async () => {
    const a = await issueValid({ amountsStroops: ['10000000', '25000000'] });
    const b = await issueValid({ amountsStroops: ['10000000', '25000000'] });
    expect(a.mandate).toEqual(b.mandate);
    expect(a.envelopes).toEqual(b.envelopes);
  });

  it('derives channel and owner public keys from the distinct secret formats', async () => {
    const bundle = await issueValid();
    expect(bundle.mandate.channel).toBe(CHANNEL.publicKey());
    expect(bundle.mandate.payer).toBe(PAYER.publicKey());
    expect(bundle.mandate.ownerPublicKey).toBe(OWNER_PUBLIC);
    expect(OWNER_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(CHANNEL.secret()).toMatch(/^S[A-Z2-7]{55}$/);
  });

  it('binds every commitment hash to computeCommitmentHash', async () => {
    const bundle = await issueValid({ amountsStroops: ['10000000', '1234567', '9999999'] });
    const { mandate } = bundle;
    for (const c of mandate.commitments) {
      expect(c.commitmentHash).toBe(
        computeCommitmentHash({
          mandateId: mandate.mandateId,
          policyHash: mandate.policyHash,
          slot: c.slot,
          seq: c.seq,
          payer: mandate.payer,
          destination: c.destination,
          amountStroops: c.amountStroops,
          maxTime: mandate.maxTime,
        }),
      );
    }
  });

  it('assigns payees round-robin across slots', async () => {
    const bundle = await issueValid({ amountsStroops: ['1', '2', '3', '4', '5'] });
    expect(bundle.mandate.commitments.map((c) => c.destination)).toEqual([
      PAYEE_A, PAYEE_B, PAYEE_A, PAYEE_B, PAYEE_A,
    ]);
  });

  it('uses the channel sequence from the ledger as baseSeq', async () => {
    const ledger = new InMemoryLedger();
    ledger.sequences.set(CHANNEL.publicKey(), 777n);
    const bundle = await issueValid({}, ledger);
    expect(bundle.mandate.baseSeq).toBe('777');
    expect(bundle.mandate.commitments[0].seq).toBe('778');
  });

  it('computes totalBudgetStroops and maxPerPaymentStroops', async () => {
    const bundle = await issueValid({ amountsStroops: ['10000000', '25000000', '1234567'] });
    expect(bundle.mandate.totalBudgetStroops).toBe('36234567');
    expect(bundle.mandate.maxPerPaymentStroops).toBe('25000000');
  });

  it('sets maxTime to the expiry unix seconds', async () => {
    const bundle = await issueValid();
    expect(bundle.mandate.maxTime).toBe(Math.floor(Date.parse(EXPIRES_AT) / 1000));
    expect(bundle.mandate.createdAt).toBe(new Date(NOW_MS).toISOString());
  });

  it('includes parentMandateId in the mandate and hashes', async () => {
    const parentMandateId = 'f'.repeat(64);
    const bundle = await issueValid({ parentMandateId });
    expect(bundle.mandate.parentMandateId).toBe(parentMandateId);
    expect(bundle.mandate.mandateId).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.mandate.policyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('produces envelopes with valid channel and payer signatures', async () => {
    const bundle = await issueValid({ amountsStroops: ['10000000', '20000000'] });
    for (const xdr of bundle.envelopes) {
      const parsed = parseEnvelope(xdr, bundle.mandate.channel, bundle.mandate.payer);
      expect(parsed.signaturesValid).toBe(true);
      expect(parsed.source).toBe(CHANNEL.publicKey());
    }
  });

  it('embeds the commitment hash in Memo.hash and expiry in timeBounds', async () => {
    const bundle = await issueValid({ amountsStroops: ['10000000', '20000000'] });
    bundle.mandate.commitments.forEach((c, i) => {
      const parsed = parseEnvelope(bundle.envelopes[i], bundle.mandate.channel, bundle.mandate.payer);
      expect(parsed.memoHex).toBe(c.commitmentHash);
      expect(parsed.seq).toBe(c.seq);
      expect(parsed.maxTime).toBe(bundle.mandate.maxTime);
    });
  });

  it('builds payment ops sourced from payer with exact stroop amounts and native asset', async () => {
    const bundle = await issueValid({ amountsStroops: ['1', '10000000', '1234567'] });
    bundle.mandate.commitments.forEach((c, i) => {
      const parsed = parseEnvelope(bundle.envelopes[i], bundle.mandate.channel, bundle.mandate.payer);
      expect(parsed.payment).toEqual({
        source: PAYER.publicKey(),
        destination: c.destination,
        amountStroops: c.amountStroops,
        asset: 'XLM',
      });
      const tx = TransactionBuilder.fromXDR(bundle.envelopes[i], NETWORK_PASSPHRASE) as Transaction;
      const op = tx.operations[0];
      expect(op.type).toBe('payment');
      if (op.type === 'payment') {
        expect(op.asset.isNative()).toBe(true);
        expect(xlmToStroops(op.amount)).toBe(c.amountStroops);
      }
    });
  });

  it('signs the canonical mandate with the owner Ed25519 seed', async () => {
    const bundle = await issueValid();
    expect(bundle.mandate.ownerSignature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyMandateSignature(bundle.mandate)).toBe(true);
  });

  it('detects tampering of mandate fields and owner signature', async () => {
    const bundle = await issueValid();
    const tampered = [
      { ...bundle.mandate, label: 'different label' },
      { ...bundle.mandate, totalBudgetStroops: '999999999' },
      { ...bundle.mandate, ownerPublicKey: 'ab'.repeat(32) },
      { ...bundle.mandate, ownerSignature: '00'.repeat(64) },
      {
        ...bundle.mandate,
        commitments: bundle.mandate.commitments.map((c, i) =>
          i === 0 ? { ...c, amountStroops: '99999999' } : c,
        ),
      },
    ];
    for (const mandate of tampered) expect(verifyMandateSignature(mandate)).toBe(false);
  });

  it('supports an explicit policySigner keypair instead of ownerSecret', async () => {
    const policySignerSeed = Buffer.alloc(32, 5);
    const policySignerKp = Keypair.fromRawEd25519Seed(policySignerSeed);
    const expectedPublicKeyHex = Buffer.from(ed.getPublicKey(policySignerSeed)).toString('hex');
    const policySigner = {
      publicKey: policySignerKp.publicKey(),
      secretKey: policySignerSeed.toString('hex'),
    };
    const bundle = await issueMandate(makeRequest(), makeSecrets({ ownerSecret: OWNER_SECRET }), new InMemoryLedger(), {
      now: NOW_MS,
      policySigner,
    });
    expect(bundle.mandate.ownerPublicKey).toBe(expectedPublicKeyHex);
    expect(verifyMandateSignature(bundle.mandate)).toBe(true);
    expect(verifyMandateSignature({ ...bundle.mandate, ownerPublicKey: OWNER_PUBLIC })).toBe(false);
  });

  it('rejects an ownerSecret that is a Stellar strkey instead of a hex seed', async () => {
    await expect(
      issueMandate(makeRequest(), makeSecrets({ ownerSecret: CHANNEL.secret() }), new InMemoryLedger(), {
        now: NOW_MS,
      }),
    ).rejects.toThrow(/32-byte Ed25519 seed/i);
  });

  it('rejects expiry within 60 seconds of now', async () => {
    await expect(issueValid({ expiresAt: new Date(NOW_MS + 60_000).toISOString() })).rejects.toThrow(/60s/i);
    await expect(issueValid({ expiresAt: new Date(NOW_MS).toISOString() })).rejects.toThrow(/60s/i);
  });

  it('rejects expiry beyond 30 days', async () => {
    const tooFar = new Date(NOW_MS + 30 * 86400_000 + 1000).toISOString();
    await expect(issueValid({ expiresAt: tooFar })).rejects.toThrow(/30 days/i);
  });

  it('accepts expiry just above 60 seconds and at the 30-day boundary', async () => {
    const justOver = new Date(NOW_MS + 60_001).toISOString();
    const exactly30Days = new Date(NOW_MS + 30 * 86400_000).toISOString();
    await expect(issueValid({ expiresAt: justOver })).resolves.toBeDefined();
    await expect(issueValid({ expiresAt: exactly30Days })).resolves.toBeDefined();
  });

  it('validates MandateRequestSchema before any ledger access', async () => {
    const ledger = new InMemoryLedger();
    let sequenceReads = 0;
    const trackingLedger = {
      ...ledger,
      loadAccountSequence: async (a: string) => {
        sequenceReads++;
        return ledger.loadAccountSequence(a);
      },
    } as unknown as LedgerAdapter;
    const badRequests = [
      { label: '' },
      { payer: 'GINVALID' },
      { payees: [] },
      { payees: ['GINVALID'] },
      { amountsStroops: ['0'] },
      { amountsStroops: ['-5'] },
      { amountsStroops: ['1.5'] },
      { expiresAt: 'not-a-date' },
    ] as Array<Partial<MandateRequest>>;
    for (const bad of badRequests) {
      await expect(
        issueMandate(makeRequest(bad), makeSecrets(), trackingLedger, { now: NOW_MS }),
      ).rejects.toThrow();
    }
    expect(MandateRequestSchema.safeParse(makeRequest()).success).toBe(true);
    expect(sequenceReads).toBe(0);
  });

  it('sets mode to stellar-testnet when the ledger network is stellar-testnet', async () => {
    const bundle = await issueValid({}, new InMemoryLedger('stellar-testnet'));
    expect(bundle.mode).toBe('stellar-testnet');
    expect(toAgentCapability(bundle).mode).toBe('stellar-testnet');
  });
});

describe('toAgentCapability / parseEnvelope', () => {
  it('strips all key material from the agent capability', async () => {
    const bundle = await issueValid();
    const capability = toAgentCapability(bundle);
    expect(Object.keys(capability).sort()).toEqual(['envelopes', 'mandate', 'mode']);
    const serialized = JSON.stringify(capability);
    expect(serialized).not.toContain(CHANNEL.secret());
    expect(serialized).not.toContain(PAYER.secret());
    expect(serialized).not.toContain(OWNER_SECRET);
    expect(serialized).not.toMatch(/S[A-Z2-7]{55}/);
    expect(capability.mandate).toEqual(bundle.mandate);
    expect(capability.envelopes).toEqual(bundle.envelopes);
    expect(capability.envelopes).not.toBe(bundle.envelopes);
  });

  it('returns signaturesValid=false on unparseable XDR', () => {
    const parsed = parseEnvelope('not-valid-xdr', CHANNEL.publicKey(), PAYER.publicKey());
    expect(parsed.signaturesValid).toBe(false);
    expect(parsed.seq).toBe('');
  });

  it('returns signaturesValid=false when expected channel or payer is wrong', async () => {
    const bundle = await issueValid();
    expect(parseEnvelope(bundle.envelopes[0], PAYEE_A, PAYER.publicKey()).signaturesValid).toBe(false);
    expect(parseEnvelope(bundle.envelopes[0], CHANNEL.publicKey(), PAYEE_B).signaturesValid).toBe(false);
  });

  it('returns signaturesValid=false when a signature is stripped or corrupted', async () => {
    const bundle = await issueValid();
    const tx = TransactionBuilder.fromXDR(bundle.envelopes[0], NETWORK_PASSPHRASE) as Transaction;
    const unsignedXdr = new TransactionBuilder(new Account(tx.source, (BigInt(tx.sequence) - 1n).toString()), {
      fee: tx.fee,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .setTimebounds(0, bundle.mandate.maxTime)
      .addOperation(Operation.payment({
        source: PAYER.publicKey(),
        destination: PAYEE_A,
        asset: Asset.native(),
        amount: '10',
      }))
      .addMemo(Memo.hash(bundle.mandate.commitments[0].commitmentHash))
      .build()
      .toXDR();
    expect(parseEnvelope(unsignedXdr, CHANNEL.publicKey(), PAYER.publicKey()).signaturesValid).toBe(false);

    tx.signatures[0].signature.value[0] ^= 1;
    expect(parseEnvelope(tx.toXDR(), CHANNEL.publicKey(), PAYER.publicKey()).signaturesValid).toBe(false);
  });
});

describe('revokeMandate / revokeTree', () => {
  it('submits a single BumpSequence op with the exact bumpTo and channel source', async () => {
    const ledger = new InMemoryLedger();
    const bumpTo = '2000';
    const result = await revokeMandate(CHANNEL.publicKey(), CHANNEL.secret(), bumpTo, ledger);
    expect(result.ledger).toBe(1000);
    expect(ledger.submitted).toHaveLength(1);
    const tx = ledger.submitted[0].tx;
    expect(tx.source).toBe(CHANNEL.publicKey());
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0]).toMatchObject({ type: 'bumpSequence', source: CHANNEL.publicKey(), bumpTo });
    expect(tx.signatures.some((s) => CHANNEL.verify(tx.hash(), s.signature))).toBe(true);
    expect(await ledger.getTransaction(result.hash)).toMatchObject({ hash: result.hash, ledger: 1000 });
  });

  it('signs by both channel and external tx source when txSourceSecret is supplied', async () => {
    const ledger = new InMemoryLedger();
    const treasury = deterministicKeypair(9);
    ledger.sequences.set(treasury.publicKey(), 5000n);
    await revokeMandate(CHANNEL.publicKey(), CHANNEL.secret(), '2000', ledger, treasury.secret());
    const tx = ledger.submitted[0].tx;
    expect(tx.source).toBe(treasury.publicKey());
    expect(tx.sequence).toBe('5001');
    expect(tx.operations[0]).toMatchObject({ type: 'bumpSequence', source: CHANNEL.publicKey(), bumpTo: '2000' });
    expect(tx.signatures.some((s) => CHANNEL.verify(tx.hash(), s.signature))).toBe(true);
    expect(tx.signatures.some((s) => treasury.verify(tx.hash(), s.signature))).toBe(true);
  });

  it('fences a 5-slot mandate with bumpTo = baseSeq + windowSize', async () => {
    const ledger = new InMemoryLedger();
    const bundle = await issueValid({ amountsStroops: ['1', '2', '3', '4', '5'] }, ledger);
    const bumpTo = (BigInt(bundle.mandate.baseSeq) + BigInt(bundle.mandate.windowSize)).toString();
    await revokeMandate(bundle.mandate.channel, bundle.channelSecret!, bumpTo, ledger);
    expect(ledger.submitted[0].fact.operations[0].bumpTo).toBe('1005');
  });

  it('revokes multiple channels in ONE transaction with correct bumpTo values', async () => {
    const ledger = new InMemoryLedger();
    const c1 = deterministicKeypair(11);
    const c2 = deterministicKeypair(12);
    const c3 = deterministicKeypair(13);
    ledger.sequences.set(c1.publicKey(), 10n);
    ledger.sequences.set(c2.publicKey(), 20n);
    ledger.sequences.set(c3.publicKey(), 30n);
    const result = await revokeTree(
      [
        { channel: c1.publicKey(), channelSecret: c1.secret(), bumpTo: '1010' },
        { channel: c2.publicKey(), channelSecret: c2.secret(), bumpTo: '2020' },
        { channel: c3.publicKey(), channelSecret: c3.secret(), bumpTo: '3030' },
      ],
      ledger,
    );
    expect(ledger.submitted).toHaveLength(1);
    expect(result.ledger).toBe(1000);
    const tx = ledger.submitted[0].tx;
    expect(tx.operations).toHaveLength(3);
    expect(tx.operations.map((o) => o.type)).toEqual(['bumpSequence', 'bumpSequence', 'bumpSequence']);
    expect(tx.operations.map((o) => [o.source, (o as { bumpTo: string }).bumpTo])).toEqual([
      [c1.publicKey(), '1010'],
      [c2.publicKey(), '2020'],
      [c3.publicKey(), '3030'],
    ]);
    for (const kp of [c1, c2, c3]) {
      expect(tx.signatures.some((s) => kp.verify(tx.hash(), s.signature))).toBe(true);
    }
  });

  it('revokeTree with one entry is equivalent to revokeMandate', async () => {
    const ledgerA = new InMemoryLedger();
    const ledgerB = new InMemoryLedger();
    const a = await revokeMandate(CHANNEL.publicKey(), CHANNEL.secret(), '2000', ledgerA);
    const b = await revokeTree(
      [{ channel: CHANNEL.publicKey(), channelSecret: CHANNEL.secret(), bumpTo: '2000' }],
      ledgerB,
    );
    expect(a).toEqual(b);
    expect(ledgerA.submitted[0].xdr).toBe(ledgerB.submitted[0].xdr);
  });

  it('revokeTree deduplicates signatures when the same channel appears twice', async () => {
    const ledger = new InMemoryLedger();
    await revokeTree(
      [
        { channel: CHANNEL.publicKey(), channelSecret: CHANNEL.secret(), bumpTo: '1001' },
        { channel: CHANNEL.publicKey(), channelSecret: CHANNEL.secret(), bumpTo: '1002' },
      ],
      ledger,
    );
    const tx = ledger.submitted[0].tx;
    expect(tx.operations).toHaveLength(2);
    expect(tx.signatures).toHaveLength(1);
  });

  it('rejects empty revokeTree entries', async () => {
    await expect(revokeTree([], new InMemoryLedger())).rejects.toThrow(/at least one/i);
  });

  it('API-shaped child issuance keeps parent payer so delegation validates', async () => {
    const channelA = deterministicKeypair(1);
    const payerA = deterministicKeypair(2);
    const channelB = deterministicKeypair(5);
    const ledger = new InMemoryLedger();
    ledger.sequences.set(channelA.publicKey(), 1000n);
    ledger.sequences.set(channelB.publicKey(), 2000n);

    const parent = await issueMandate(
      makeRequest({ amountsStroops: ['1000000', '1000000', '1000000'] }),
      { channelSecret: channelA.secret(), payerSecret: payerA.secret(), ownerSecret: OWNER_SECRET },
      ledger,
      { now: NOW_MS, policySigner: { publicKey: OWNER_PUBLIC, secretKey: OWNER_SECRET } },
    );

    // Mirrors server.ts child issuance: new channel, but SAME payer as parent.
    const child = await issueMandate(
      makeRequest({
        amountsStroops: ['1000000'],
        parentMandateId: parent.mandate.mandateId,
        payer: parent.mandate.payer,
        payees: [parent.mandate.payees[0]],
        expiresAt: new Date(NOW_MS + 1800_000).toISOString(),
      }),
      { channelSecret: channelB.secret(), payerSecret: payerA.secret(), ownerSecret: OWNER_SECRET },
      ledger,
      { now: NOW_MS, policySigner: { publicKey: OWNER_PUBLIC, secretKey: OWNER_SECRET } },
    );

    const byId = new Map([[parent.mandate.mandateId, parent.mandate], [child.mandate.mandateId, child.mandate]]);
    const { ancestorChain, validateDelegation } = await import('../src/mandate.js');
    const chain = ancestorChain(child.mandate, byId);
    expect(chain.ok).toBe(true);
    const del = await validateDelegation(child.mandate, chain.ancestors, [parent, child], ledger, { now: NOW_MS });
    expect(del.ok).toBe(true);
  });
});
