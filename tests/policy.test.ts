import * as ed from '@noble/ed25519';
import {
  Account,
  Asset,
  BASE_FEE,
  FeeBumpTransaction,
  Keypair,
  Memo,
  Operation,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { NETWORK_PASSPHRASE } from '../src/config.js';
import { issueMandate, parseEnvelope, toAgentCapability, verifyMandateSignature } from '../src/mandate.js';
import { evaluateRequest, POLICY_ORDER, type PolicyContext } from '../src/policy.js';
import { stroopsToXlm, type AgentCapability, type ErrorCode, type LedgerAdapter, type LedgerTxFact, type MandateRequest } from '../src/protocol.js';

class InMemoryLedger implements LedgerAdapter {
  readonly network = 'fixture' as const;
  readonly sequences = new Map<string, bigint>();
  readonly submitted: string[] = [];
  private nextLedger = 500;

  constructor() {}

  async loadAccountSequence(account: string): Promise<string> {
    return (this.sequences.get(account) ?? 1000n).toString();
  }

  async submitEnvelope(xdr: string): Promise<{ hash: string; ledger: number }> {
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    if (tx instanceof FeeBumpTransaction) throw new Error('fee bump unsupported');
    this.submitted.push(xdr);
    return { hash: Buffer.from(tx.hash()).toString('hex'), ledger: this.nextLedger++ };
  }

  async submitEnvelopeRaw(xdr: string) {
    return { ok: true, ...(await this.submitEnvelope(xdr)) };
  }

  async getTransaction(_hash: string): Promise<LedgerTxFact | null> {
    return null;
  }

  async getTransactionsForAccount(_account: string, _limit?: number): Promise<LedgerTxFact[]> {
    return [];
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
const NOW_MS = Date.parse('2026-06-01T00:00:00.000Z');
const EXPIRES_AT = new Date(NOW_MS + 3600_000).toISOString();
const NOW_SECONDS = Math.floor(NOW_MS / 1000);
const MAX_TIME = Math.floor(Date.parse(EXPIRES_AT) / 1000);

async function issueCapability(
  amountsStroops: string[] = ['10000000', '20000000', '30000000'],
  payees: string[] = [PAYEE_A, PAYEE_B],
): Promise<AgentCapability> {
  const req: MandateRequest = {
    label: 'policy fixture',
    payer: PAYER.publicKey(),
    payees,
    asset: 'XLM',
    amountsStroops,
    expiresAt: EXPIRES_AT,
  };
  const bundle = await issueMandate(
    req,
    { channelSecret: CHANNEL.secret(), payerSecret: PAYER.secret(), ownerSecret: OWNER_SECRET },
    new InMemoryLedger(),
    { now: NOW_MS },
  );
  return toAgentCapability(bundle);
}

function makeContext(capability: AgentCapability, overrides: Partial<PolicyContext> = {}): PolicyContext {
  return {
    capability,
    slot: 1,
    nowSeconds: NOW_SECONDS,
    channelSequence: (BigInt(capability.mandate.baseSeq)).toString(),
    ...overrides,
  };
}

/** Build a validly signed envelope whose contents intentionally deviate from its slot commitment. */
function craftSignedEnvelope(
  capability: AgentCapability,
  opts: {
    seq?: string;
    memoHex?: string;
    destination?: string;
    amountStroops?: string;
    maxTime?: number;
  } = {},
): string {
  const { mandate } = capability;
  const commitment = mandate.commitments[0];
  const tx = new TransactionBuilder(
    new Account(mandate.channel, (BigInt(opts.seq ?? commitment.seq) - 1n).toString()),
    { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE },
  )
    .setTimebounds(0, opts.maxTime ?? mandate.maxTime)
    .addOperation(
      Operation.payment({
        source: mandate.payer,
        destination: opts.destination ?? commitment.destination,
        asset: Asset.native(),
        amount: stroopsToXlm(opts.amountStroops ?? commitment.amountStroops),
      }),
    )
    .addMemo(Memo.hash(opts.memoHex ?? commitment.commitmentHash))
    .build();
  tx.sign(Keypair.fromSecret(CHANNEL.secret()), Keypair.fromSecret(PAYER.secret()));
  return tx.toXDR();
}

function expectRejection(decision: ReturnType<typeof evaluateRequest>, code: ErrorCode) {
  expect(decision.ok).toBe(false);
  if (!decision.ok) {
    expect(decision.code).toBe(code);
    expect(decision.retryable).toBe(false);
    expect(decision.message.length).toBeGreaterThan(0);
    expect(decision.nextAction.length).toBeGreaterThan(0);
  }
}

describe('policy evaluation', () => {
  it('exports the exact ordered policy check list', () => {
    expect(POLICY_ORDER).toEqual([
      'MANDATE_SIGNATURE',
      'EXPIRY',
      'CHANNEL_FENCE',
      'SLOT_RANGE',
      'SLOT_UNUSED',
      'PAYEE_ALLOWED',
      'AMOUNT_MATCH',
      'ENVELOPE_INTEGRITY',
      'COMMITMENT_BIND',
      'PARENT_ACTIVE',
      'RATE_LIMIT',
    ]);
  });

  it('returns the exact pre-signed envelope on a valid request', async () => {
    const capability = await issueCapability();
    const decision = evaluateRequest(makeContext(capability, { slot: 1 }));
    expect(decision).toEqual({
      ok: true,
      slot: 1,
      envelopeXdr: capability.envelopes[0],
      commitmentHash: capability.mandate.commitments[0].commitmentHash,
      destination: capability.mandate.commitments[0].destination,
      amountStroops: capability.mandate.commitments[0].amountStroops,
    });
  });

  it('returns the correct envelope for later slots', async () => {
    const capability = await issueCapability();
    for (const slot of [1, 2, 3]) {
      const decision = evaluateRequest(makeContext(capability, { slot }));
      expect(decision.ok).toBe(true);
      if (decision.ok) {
        expect(decision.envelopeXdr).toBe(capability.envelopes[slot - 1]);
        expect(decision.commitmentHash).toBe(capability.mandate.commitments[slot - 1].commitmentHash);
        expect(decision.destination).toBe(capability.mandate.commitments[slot - 1].destination);
        expect(decision.amountStroops).toBe(capability.mandate.commitments[slot - 1].amountStroops);
        expect(parseEnvelope(decision.envelopeXdr, capability.mandate.channel, capability.mandate.payer).signaturesValid).toBe(true);
      }
    }
  });

  it('is pure and deterministic across repeated calls', async () => {
    const capability = await issueCapability();
    const ctx = makeContext(capability, { slot: 2, usedSlots: [1], recentRequests: 3 });
    const snapshot = JSON.stringify(capability);
    const first = evaluateRequest(ctx);
    const second = evaluateRequest(ctx);
    expect(first).toEqual(second);
    expect(JSON.stringify(capability)).toBe(snapshot);
  });

  it('never constructs or signs a new transaction: output XDR is byte-identical', async () => {
    const capability = await issueCapability();
    const decision = evaluateRequest(makeContext(capability));
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.envelopeXdr).toBe(capability.envelopes[0]);
      expect(decision.envelopeXdr).not.toContain(OWNER_SECRET);
      expect(decision.envelopeXdr).not.toMatch(/S[A-Z2-7]{55}/);
    }
  });

  it('accepts explicit requestedDestination and requestedAmountStroops that match', async () => {
    const capability = await issueCapability();
    const c = capability.mandate.commitments[1];
    const decision = evaluateRequest(
      makeContext(capability, { slot: 2, requestedDestination: c.destination, requestedAmountStroops: c.amountStroops }),
    );
    expect(decision.ok).toBe(true);
  });

  describe('every rejection code', () => {
    it('MANDATE_SIGNATURE_INVALID when owner signature is forged', async () => {
      const capability = await issueCapability();
      const tampered: AgentCapability = {
        ...capability,
        mandate: { ...capability.mandate, ownerSignature: '00'.repeat(64) },
      };
      expect(verifyMandateSignature(tampered.mandate)).toBe(false);
      expectRejection(evaluateRequest(makeContext(tampered)), 'MANDATE_SIGNATURE_INVALID');
    });

    it('MANDATE_SIGNATURE_INVALID when a mandate field is mutated without re-signing', async () => {
      const capability = await issueCapability();
      const tampered: AgentCapability = {
        ...capability,
        mandate: {
          ...capability.mandate,
          commitments: capability.mandate.commitments.map((c, i) =>
            i === 0 ? { ...c, amountStroops: '999999999' } : c,
          ),
        },
      };
      expectRejection(evaluateRequest(makeContext(tampered)), 'MANDATE_SIGNATURE_INVALID');
    });

    it('MANDATE_EXPIRED when nowSeconds > maxTime, but not before or at maxTime', async () => {
      const capability = await issueCapability();
      expect(evaluateRequest(makeContext(capability, { nowSeconds: MAX_TIME - 1 })).ok).toBe(true);
      expect(evaluateRequest(makeContext(capability, { nowSeconds: MAX_TIME })).ok).toBe(true);
      expectRejection(evaluateRequest(makeContext(capability, { nowSeconds: MAX_TIME + 1 })), 'MANDATE_EXPIRED');
      expect(evaluateRequest(makeContext(capability)).ok).toBe(true);
    });

    it('rejects millisecond timestamps instead of interpreting them as Unix seconds', async () => {
      const capability = await issueCapability();
      const ms = MAX_TIME * 1000;
      expectRejection(evaluateRequest(makeContext(capability, { nowSeconds: ms })), 'TIMESTAMP_UNIT_INVALID');
      expectRejection(evaluateRequest(makeContext(capability, { clock: () => ms })), 'TIMESTAMP_UNIT_INVALID');
      expectRejection(evaluateRequest(makeContext(capability, { nowSeconds: NaN })), 'TIMESTAMP_UNIT_INVALID');
    });

    it('uses an injectable Unix-seconds clock and prefers it over nowSeconds', async () => {
      const capability = await issueCapability();
      expect(evaluateRequest(makeContext(capability, { clock: () => MAX_TIME - 1, nowSeconds: MAX_TIME + 10 })).ok).toBe(true);
      expect(evaluateRequest(makeContext(capability, { clock: () => MAX_TIME })).ok).toBe(true);
      expectRejection(evaluateRequest(makeContext(capability, { clock: () => MAX_TIME + 1 })), 'MANDATE_EXPIRED');
    });

    it('CHANNEL_FENCED when channelSequence >= commitment.seq, but not one below', async () => {
      const capability = await issueCapability();
      const seq = capability.mandate.commitments[0].seq;
      expect(
        evaluateRequest(makeContext(capability, { channelSequence: (BigInt(seq) - 1n).toString() })).ok,
      ).toBe(true);
      expectRejection(
        evaluateRequest(makeContext(capability, { channelSequence: (BigInt(seq) + 1n).toString() })),
        'CHANNEL_FENCED',
      );
      expectRejection(
        evaluateRequest(makeContext(capability, { channelSequence: (BigInt(seq) + 5n).toString() })),
        'CHANNEL_FENCED',
      );
    });

    it('SLOT_OUT_OF_RANGE for 0, negative, non-integer, and above windowSize', async () => {
      const capability = await issueCapability();
      for (const slot of [0, -1, 4, 99, 1.5, Number.NaN]) {
        expectRejection(evaluateRequest(makeContext(capability, { slot })), 'SLOT_OUT_OF_RANGE');
      }
    });

    it('SLOT_ALREADY_USED only for the requested slot', async () => {
      const capability = await issueCapability();
      expect(evaluateRequest(makeContext(capability, { slot: 2, usedSlots: [1, 3] })).ok).toBe(true);
      expectRejection(
        evaluateRequest(makeContext(capability, { slot: 2, usedSlots: [1, 2] })),
        'SLOT_ALREADY_USED',
      );
    });

    it('PAYEE_NOT_ALLOWED for a destination outside payees', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(makeContext(capability, { requestedDestination: deterministicKeypair(77).publicKey() })),
        'PAYEE_NOT_ALLOWED',
      );
    });

    it('PAYEE_NOT_ALLOWED for an allowed payee that is not the slot commitment destination', async () => {
      const capability = await issueCapability();
      const otherAllowedPayee = capability.mandate.payees.find(
        (p) => p !== capability.mandate.commitments[0].destination,
      )!;
      expect(otherAllowedPayee).toBeDefined();
      expectRejection(
        evaluateRequest(makeContext(capability, { requestedDestination: otherAllowedPayee })),
        'PAYEE_NOT_ALLOWED',
      );
    });

    it('AMOUNT_EXCEEDS_SLOT when requestedAmountStroops differs from commitment', async () => {
      const capability = await issueCapability();
      const committed = BigInt(capability.mandate.commitments[0].amountStroops);
      expectRejection(
        evaluateRequest(makeContext(capability, { requestedAmountStroops: (committed + 1n).toString() })),
        'AMOUNT_EXCEEDS_SLOT',
      );
      expectRejection(
        evaluateRequest(makeContext(capability, { requestedAmountStroops: (committed - 1n).toString() })),
        'AMOUNT_EXCEEDS_SLOT',
      );
    });

    it('ENVELOPE_TAMPERED for malformed XDR, missing envelope, or stripped signatures', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: ['garbage'] })),
        'ENVELOPE_TAMPERED',
      );
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: [] })),
        'ENVELOPE_TAMPERED',
      );
      // Build an unsigned envelope to simulate stripped signatures.
      const unsignedTx = new TransactionBuilder(
        new Account(capability.mandate.channel, (BigInt(capability.mandate.commitments[0].seq) - 1n).toString()),
        { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE },
      )
        .setTimebounds(0, capability.mandate.maxTime)
        .addOperation(
          Operation.payment({
            source: capability.mandate.payer,
            destination: capability.mandate.commitments[0].destination,
            asset: Asset.native(),
            amount: capability.mandate.commitments[0].amountStroops,
          }),
        )
        .addMemo(Memo.hash(capability.mandate.commitments[0].commitmentHash))
        .build()
        .toXDR();
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: [unsignedTx, ...capability.envelopes.slice(1)] })),
        'ENVELOPE_TAMPERED',
      );
    });

    it('ENVELOPE_TAMPERED when signature bytes are corrupted', async () => {
      const capability = await issueCapability();
      const tx = TransactionBuilder.fromXDR(capability.envelopes[0], NETWORK_PASSPHRASE) as Transaction;
      tx.signatures[0].signature.value[10] ^= 0xff;
      expect(
        parseEnvelope(tx.toXDR(), capability.mandate.channel, capability.mandate.payer).signaturesValid,
      ).toBe(false);
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: [tx.toXDR(), ...capability.envelopes.slice(1)] })),
        'ENVELOPE_TAMPERED',
      );
    });

    it('COMMITMENT_MISMATCH when a validly signed envelope has the wrong memo', async () => {
      const capability = await issueCapability();
      const xdr = craftSignedEnvelope(capability, { memoHex: 'ab'.repeat(32) });
      expect(parseEnvelope(xdr, capability.mandate.channel, capability.mandate.payer).signaturesValid).toBe(true);
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: [xdr, ...capability.envelopes.slice(1)] })),
        'COMMITMENT_MISMATCH',
      );
    });

    it('COMMITMENT_MISMATCH when a validly signed envelope has the wrong seq', async () => {
      const capability = await issueCapability();
      const xdr = craftSignedEnvelope(capability, { seq: '9999' });
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: [xdr, ...capability.envelopes.slice(1)] })),
        'COMMITMENT_MISMATCH',
      );
    });

    it('COMMITMENT_MISMATCH when a validly signed envelope has the wrong destination or amount', async () => {
      const capability = await issueCapability();
      const wrongDest = craftSignedEnvelope(capability, { destination: PAYEE_B });
      const wrongAmount = craftSignedEnvelope(capability, { amountStroops: '1' });
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: [wrongDest, ...capability.envelopes.slice(1)] })),
        'COMMITMENT_MISMATCH',
      );
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: [wrongAmount, ...capability.envelopes.slice(1)] })),
        'COMMITMENT_MISMATCH',
      );
    });

    it('COMMITMENT_MISMATCH when valid envelopes are swapped between slots', async () => {
      const capability = await issueCapability();
      const swapped = [capability.envelopes[1], capability.envelopes[0], capability.envelopes[2]];
      expectRejection(
        evaluateRequest(makeContext({ ...capability, envelopes: swapped }, { slot: 1 })),
        'COMMITMENT_MISMATCH',
      );
    });

    it('PARENT_REVOKED when parentRevoked is true', async () => {
      const capability = await issueCapability();
      expect(evaluateRequest(makeContext(capability, { parentRevoked: false })).ok).toBe(true);
      expectRejection(evaluateRequest(makeContext(capability, { parentRevoked: true })), 'PARENT_REVOKED');
    });

    it('RATE_LIMIT_EXCEEDED only when recentRequests > 8', async () => {
      const capability = await issueCapability();
      expect(evaluateRequest(makeContext(capability, { recentRequests: 8 })).ok).toBe(true);
      expectRejection(evaluateRequest(makeContext(capability, { recentRequests: 9 })), 'RATE_LIMIT_EXCEEDED');
      expectRejection(evaluateRequest(makeContext(capability, { recentRequests: 100 })), 'RATE_LIMIT_EXCEEDED');
    });
  });

  describe('ordered first-failure semantics', () => {
    async function allFailuresContext(): Promise<PolicyContext> {
      const capability = await issueCapability();
      const tampered = {
        ...capability,
        mandate: { ...capability.mandate, ownerSignature: '00'.repeat(64) },
        envelopes: ['garbage', 'garbage', 'garbage'],
      };
      return makeContext(tampered, {
        slot: 1,
        nowSeconds: MAX_TIME + 100,
        channelSequence: (BigInt(capability.mandate.baseSeq) + 100n).toString(),
        usedSlots: [1],
        requestedDestination: deterministicKeypair(88).publicKey(),
        requestedAmountStroops: '1',
        parentRevoked: true,
        recentRequests: 50,
      });
    }

    it('1 MANDATE_SIGNATURE wins over all later failures', async () => {
      expectRejection(evaluateRequest(await allFailuresContext()), 'MANDATE_SIGNATURE_INVALID');
    });

    it('2 EXPIRY wins over CHANNEL_FENCE and everything after it', async () => {
      const ctx = await allFailuresContext();
      const capability = await issueCapability();
      ctx.capability = { ...capability, envelopes: ['garbage', 'garbage', 'garbage'] };
      expectRejection(evaluateRequest(ctx), 'MANDATE_EXPIRED');
    });

    it('3 CHANNEL_FENCE wins over SLOT_RANGE and everything after it', async () => {
      const capability = await issueCapability();
      const fenceSeq = (BigInt(capability.mandate.commitments[0].seq) + 1n).toString();
      expectRejection(
        evaluateRequest(
          makeContext(
            { ...capability, envelopes: ['garbage', 'garbage', 'garbage'] },
            {
              slot: 1,
              nowSeconds: NOW_SECONDS,
              channelSequence: fenceSeq,
              usedSlots: [],
              parentRevoked: true,
              recentRequests: 50,
            },
          ),
        ),
        'CHANNEL_FENCED',
      );
    });

    it('4 SLOT_RANGE wins over SLOT_UNUSED, PAYEE, AMOUNT, ENVELOPE, PARENT, RATE', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(
          makeContext(capability, {
            slot: 99,
            usedSlots: [99],
            requestedDestination: deterministicKeypair(88).publicKey(),
            requestedAmountStroops: '1',
            parentRevoked: true,
            recentRequests: 50,
          }),
        ),
        'SLOT_OUT_OF_RANGE',
      );
    });

    it('5 SLOT_UNUSED wins over PAYEE, AMOUNT, ENVELOPE, COMMITMENT, PARENT, RATE', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(
          makeContext({ ...capability, envelopes: ['garbage', 'garbage', 'garbage'] }, {
            slot: 1,
            usedSlots: [1],
            requestedDestination: deterministicKeypair(88).publicKey(),
            requestedAmountStroops: '1',
            parentRevoked: true,
            recentRequests: 50,
          }),
        ),
        'SLOT_ALREADY_USED',
      );
    });

    it('6 PAYEE_ALLOWED wins over AMOUNT, ENVELOPE, COMMITMENT, PARENT, RATE', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(
          makeContext({ ...capability, envelopes: ['garbage', 'garbage', 'garbage'] }, {
            requestedDestination: deterministicKeypair(88).publicKey(),
            requestedAmountStroops: '1',
            parentRevoked: true,
            recentRequests: 50,
          }),
        ),
        'PAYEE_NOT_ALLOWED',
      );
    });

    it('7 AMOUNT_MATCH wins over ENVELOPE_INTEGRITY, COMMITMENT_BIND, PARENT, RATE', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(
          makeContext({ ...capability, envelopes: ['garbage', 'garbage', 'garbage'] }, {
            requestedAmountStroops: '1',
            parentRevoked: true,
            recentRequests: 50,
          }),
        ),
        'AMOUNT_EXCEEDS_SLOT',
      );
    });

    it('8 ENVELOPE_INTEGRITY wins over COMMITMENT_BIND, PARENT, RATE', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(
          makeContext({ ...capability, envelopes: ['garbage', 'garbage', 'garbage'] }, {
            parentRevoked: true,
            recentRequests: 50,
          }),
        ),
        'ENVELOPE_TAMPERED',
      );
    });

    it('9 COMMITMENT_BIND wins over PARENT_ACTIVE and RATE_LIMIT', async () => {
      const capability = await issueCapability();
      const xdr = craftSignedEnvelope(capability, { memoHex: 'cd'.repeat(32) });
      expectRejection(
        evaluateRequest(
          makeContext({ ...capability, envelopes: [xdr, ...capability.envelopes.slice(1)] }, {
            parentRevoked: true,
            recentRequests: 50,
          }),
        ),
        'COMMITMENT_MISMATCH',
      );
    });

    it('10 PARENT_ACTIVE wins over RATE_LIMIT', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(makeContext(capability, { parentRevoked: true, recentRequests: 50 })),
        'PARENT_REVOKED',
      );
    });

    it('11 RATE_LIMIT is the final check', async () => {
      const capability = await issueCapability();
      expectRejection(
        evaluateRequest(makeContext(capability, { recentRequests: 50 })),
        'RATE_LIMIT_EXCEEDED',
      );
    });

    it('raises each successive check when earlier checks are fixed in order', async () => {
      const ctx = await allFailuresContext();
      const capability = await issueCapability();
      const healthy = makeContext(capability);
      // Apply stages cumulatively starting from an all-failures context.
      Object.assign(ctx, healthy);
      ctx.nowSeconds = MAX_TIME + 100;
      expectRejection(evaluateRequest(ctx), 'MANDATE_EXPIRED');
      ctx.nowSeconds = NOW_SECONDS;
      ctx.channelSequence = (BigInt(capability.mandate.baseSeq) + 100n).toString();
      expectRejection(evaluateRequest(ctx), 'CHANNEL_FENCED');
      ctx.channelSequence = makeContext(capability).channelSequence;
      ctx.slot = 99;
      expectRejection(evaluateRequest(ctx), 'SLOT_OUT_OF_RANGE');
      ctx.slot = 1;
      ctx.usedSlots = [1];
      expectRejection(evaluateRequest(ctx), 'SLOT_ALREADY_USED');
      ctx.usedSlots = [];
      ctx.requestedDestination = deterministicKeypair(88).publicKey();
      expectRejection(evaluateRequest(ctx), 'PAYEE_NOT_ALLOWED');
      ctx.requestedDestination = undefined;
      ctx.requestedAmountStroops = '1';
      expectRejection(evaluateRequest(ctx), 'AMOUNT_EXCEEDS_SLOT');
      ctx.requestedAmountStroops = undefined;
      ctx.parentRevoked = true;
      ctx.recentRequests = 50;
      expectRejection(evaluateRequest(ctx), 'PARENT_REVOKED');
      ctx.parentRevoked = false;
      expectRejection(evaluateRequest(ctx), 'RATE_LIMIT_EXCEEDED');
      ctx.recentRequests = 8;
      expect(evaluateRequest(ctx).ok).toBe(true);
    });
  });
});
