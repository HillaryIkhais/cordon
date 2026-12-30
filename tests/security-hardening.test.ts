import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  issueMandate,
  planCascadeRevocations,
  validateDelegation,
  toAgentCapability,
} from '../src/mandate.js';
import {
  buildReceipt,
  computeReceiptId,
  receiptCore,
} from '../src/receipts.js';
import { signObject } from '../src/keys.js';
import { verifyReceipt } from '../src/verifier.js';
import { runAttackSuite } from '../src/attacks.js';
import { verifyCmd } from '../src/cli.js';
import type {
  LedgerAdapter,
  LedgerTxFact,
  MandateBundle,
  SettlementReceipt,
} from '../src/protocol.js';
import { stroopsToXlm } from '../src/protocol.js';

const seed = () => randomBytes(32).toString('hex');
const NOW = Date.now();

// A fully controlled ledger: records fabricated transaction facts by hash and
// returns them from getTransaction. No sequence enforcement — the live
// StellarTestnetAdapter delegates to Horizon for real sequence semantics.
class FabricatedLedger implements LedgerAdapter {
  readonly network: 'fixture' = 'fixture';
  private facts = new Map<string, LedgerTxFact>();
  async loadAccountSequence(_account: string): Promise<string> {
    return '100';
  }
  async submitEnvelope(_xdr: string): Promise<{ hash: string; ledger: number }> {
    throw new Error('not used in these tests');
  }
  async submitEnvelopeRaw(_xdr: string): Promise<{ ok: boolean; hash?: string; ledger?: number; code?: string; message?: string }> {
    throw new Error('not used in these tests');
  }
  async getTransaction(hash: string): Promise<LedgerTxFact | null> {
    return this.facts.get(hash) ?? null;
  }
  async getTransactionsForAccount(_account: string, _limit?: number, _seqRange?: { min: string; max: string }): Promise<LedgerTxFact[]> {
    return [];
  }
  addFact(hash: string, fact: LedgerTxFact): void {
    this.facts.set(hash, fact);
  }
}

function paymentFact(
  hash: string,
  ledger: number,
  channel: string,
  seq: string,
  payer: string,
  destination: string,
  amountStroops: string,
  commitmentHash: string,
  maxTime: number,
): LedgerTxFact {
  return {
    hash,
    ledger,
    successful: true,
    createdAt: new Date(NOW).toISOString(),
    sourceAccount: channel,
    seqNum: seq,
    feeCharged: '100',
    memoType: 'hash',
    memoHex: commitmentHash,
    maxTime,
    minTime: undefined,
    operations: [
      {
        type: 'payment',
        source: payer,
        destination,
        assetType: 'native',
        assetCode: undefined,
        amount: stroopsToXlm(amountStroops),
        bumpTo: undefined,
      },
    ],
  };
}

async function makeFixture(opts?: { windowSize?: number; amount?: string }) {
  const ledger = new FabricatedLedger();
  const secrets = {
    channelSecret: seed(),
    payerSecret: seed(),
    ownerSecret: seed(),
  };
  const auditorSecret = seed();
  const payee = Keypair.random().publicKey();
  const windowSize = opts?.windowSize ?? 3;
  const amount = opts?.amount ?? '1000000';
  const payer = Keypair.fromRawEd25519Seed(Buffer.from(secrets.payerSecret, 'hex')).publicKey();
  const channel = Keypair.fromRawEd25519Seed(Buffer.from(secrets.channelSecret, 'hex')).publicKey();
  ledger.addFact('dummy', paymentFact('dummy', 1, channel, '100', payer, payee, '1000000', 'a'.repeat(64), NOW));
  const bundle = await issueMandate(
    {
      label: 'hardening-test',
      payer,
      asset: 'XLM',
      amountsStroops: Array(windowSize).fill(amount),
      payees: [payee],
      expiresAt: new Date(NOW + 3600_000).toISOString(),
    },
    secrets,
    ledger,
    { now: NOW },
  );
  return { ledger, secrets, auditorSecret, bundle, payee, amount };
}

async function settleFabricated(
  ledger: FabricatedLedger,
  bundle: MandateBundle,
  auditorSecret: string,
  slot: number,
  ledgerNumber: number,
  txHash: string,
) {
  const commitment = bundle.mandate.commitments.find((c) => c.slot === slot)!;
  const fact = paymentFact(
    txHash,
    ledgerNumber,
    bundle.mandate.channel,
    commitment.seq,
    bundle.mandate.payer,
    commitment.destination,
    commitment.amountStroops,
    commitment.commitmentHash,
    bundle.mandate.maxTime,
  );
  ledger.addFact(txHash, fact);
  return buildReceipt({
    mandate: bundle.mandate,
    slot,
    txHash,
    ledger: ledgerNumber,
    resource: { kind: 'api', digest: 'sha256:test' },
    auditorSecret,
    settlementMode: 'fixture',
  });
}

describe('security hardening regressions', () => {
  it('validateDelegation fails closed when ancestor reconciliation throws', async () => {
    const { ledger, secrets, bundle } = await makeFixture({ windowSize: 3, amount: '20000' });

    const brokenLedger: LedgerAdapter = {
      network: 'fixture',
      loadAccountSequence: (a) => ledger.loadAccountSequence(a),
      submitEnvelope: (x) => ledger.submitEnvelope(x),
      submitEnvelopeRaw: (x) => ledger.submitEnvelopeRaw(x),
      getTransaction: (h) => ledger.getTransaction(h),
      getTransactionsForAccount: () => { throw new Error('Horizon unavailable'); },
    };

    const childBundle = await issueMandate(
      {
        label: 'hardening-child',
        payer: bundle.mandate.payer,
        asset: 'XLM',
        amountsStroops: ['20000'],
        payees: [bundle.mandate.payees[0]],
        expiresAt: bundle.mandate.expiresAt,
        parentMandateId: bundle.mandate.mandateId,
      },
      { ...secrets, channelSecret: seed() },
      ledger,
      { now: NOW },
    );
    const result = await validateDelegation(
      childBundle.mandate,
      [bundle.mandate],
      [bundle, childBundle],
      brokenLedger,
      { now: NOW },
    );
    // Child per-payment (20000) equals the parent's, so the per-payment check
    // passes; only the budget math remains. If reconciliation failure were
    // treated as spent=0, remaining would be 60000 and the child allowed. Since
    // reconciliation throws, we fail closed instead.
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('BUDGET_EXCEEDED');
  });

  it('delegation attenuation compares budgets numerically, not lexicographically', async () => {
    // Parent max per payment '20000' (3 slots = 60000 total), child '5000' (1 slot).
    // Lexicographic comparison rejects '5000' > '20000'; numeric comparison allows it.
    const { ledger, secrets, bundle } = await makeFixture({ windowSize: 3, amount: '20000' });
    const child = await issueMandate(
      {
        label: 'attenuated-child',
        payer: bundle.mandate.payer,
        asset: 'XLM',
        amountsStroops: ['5000'],
        payees: [bundle.mandate.payees[0]],
        expiresAt: bundle.mandate.expiresAt,
        parentMandateId: bundle.mandate.mandateId,
      },
      { ...secrets, channelSecret: seed() },
      ledger,
      { now: NOW },
    );
    const ok = await validateDelegation(child.mandate, [bundle.mandate], [bundle, child], ledger, { now: NOW });
    expect(ok).toEqual({ ok: true });

    // Widening payee set, per-payment budget or expiry fails closed.
    const widenedPayee = await issueMandate(
      {
        label: 'widened-payee',
        payer: bundle.mandate.payer,
        asset: 'XLM',
        amountsStroops: ['5000'],
        payees: [bundle.mandate.payees[0], Keypair.random().publicKey()],
        expiresAt: bundle.mandate.expiresAt,
        parentMandateId: bundle.mandate.mandateId,
      },
      { ...secrets, channelSecret: seed() },
      ledger,
      { now: NOW },
    );
    const badPayee = await validateDelegation(widenedPayee.mandate, [bundle.mandate], [bundle, widenedPayee], ledger, { now: NOW });
    expect(badPayee.ok).toBe(false);
    if (!badPayee.ok) expect(badPayee.code).toBe('DELEGATION_WIDENING');

    const widenedAmount = await issueMandate(
      {
        label: 'widened-amount',
        payer: bundle.mandate.payer,
        asset: 'XLM',
        amountsStroops: ['30000'],
        payees: [bundle.mandate.payees[0]],
        expiresAt: bundle.mandate.expiresAt,
        parentMandateId: bundle.mandate.mandateId,
      },
      { ...secrets, channelSecret: seed() },
      ledger,
      { now: NOW },
    );
    const badAmount = await validateDelegation(widenedAmount.mandate, [bundle.mandate], [bundle, widenedAmount], ledger, { now: NOW });
    expect(badAmount.ok).toBe(false);
    if (!badAmount.ok) expect(badAmount.code).toBe('DELEGATION_WIDENING');

    const widenedExpiry = await issueMandate(
      {
        label: 'widened-expiry',
        payer: bundle.mandate.payer,
        asset: 'XLM',
        amountsStroops: ['5000'],
        payees: [bundle.mandate.payees[0]],
        expiresAt: new Date(Date.parse(bundle.mandate.expiresAt) + 3600_000).toISOString(),
        parentMandateId: bundle.mandate.mandateId,
      },
      { ...secrets, channelSecret: seed() },
      ledger,
      { now: NOW },
    );
    const badExpiry = await validateDelegation(widenedExpiry.mandate, [bundle.mandate], [bundle, widenedExpiry], ledger, { now: NOW });
    expect(badExpiry.ok).toBe(false);
    if (!badExpiry.ok) expect(badExpiry.code).toBe('DELEGATION_WIDENING');

    const differentOwner = await issueMandate(
      {
        label: 'other-owner',
        payer: bundle.mandate.payer,
        asset: 'XLM',
        amountsStroops: ['5000'],
        payees: [bundle.mandate.payees[0]],
        expiresAt: bundle.mandate.expiresAt,
        parentMandateId: bundle.mandate.mandateId,
      },
      { ...secrets, channelSecret: seed(), ownerSecret: seed() },
      ledger,
      { now: NOW },
    );
    const badOwner = await validateDelegation(differentOwner.mandate, [bundle.mandate], [bundle, differentOwner], ledger, { now: NOW });
    expect(badOwner.ok).toBe(false);
    if (!badOwner.ok) expect(badOwner.code).toBe('DELEGATION_WIDENING');
  });

  it('planCascadeRevocations rejects trees requiring more than 20 distinct signatures', () => {
    const bundles: MandateBundle[] = [];
    for (let i = 0; i < 21; i++) {
      const channel = `G${'A'.repeat(55)}${i}`;
      bundles.push({
        sessionId: 's',
        mode: 'stellar-testnet',
        channelSecret: seed(),
        payerSecret: seed(),
        ownerSecret: seed(),
        mandate: {
          version: 1,
          mandateId: String(i).padStart(64, '0'),
          label: `m-${i}`,
          channel,
          payer: 'G'.padEnd(56, 'P'),
          payees: [],
          asset: 'XLM',
          maxPerPaymentStroops: '1',
          totalBudgetStroops: '1',
          windowSize: 1,
          baseSeq: '1',
          maxTime: 9999999999,
          expiresAt: new Date(NOW + 3600_000).toISOString(),
          policyHash: 'a'.repeat(64),
          createdAt: new Date(NOW).toISOString(),
          parentMandateId: i === 0 ? undefined : String(i - 1).padStart(64, '0'),
          ownerPublicKey: 'b'.repeat(64),
          ownerSignature: 'c'.repeat(128),
          commitments: [],
        },
        envelopes: [],
      });
    }
    const plan = planCascadeRevocations(bundles[0].mandate.mandateId, bundles);
    expect(plan.entries.length).toBe(21);
    expect(plan.tooLarge).toBe(true);
  });

  it('verifyReceipt fails fast on tampered fields without any Horizon calls', async () => {
    const { ledger, auditorSecret, bundle } = await makeFixture();
    const receipt = buildReceipt({
      mandate: bundle.mandate,
      slot: 1,
      txHash: '0'.repeat(64),
      ledger: 1,
      resource: { kind: 'api', digest: 'sha256:test' },
      auditorSecret,
      settlementMode: 'fixture',
    });
    const tampered = { ...receipt, amountStroops: (BigInt(receipt.amountStroops) * 2n).toString() };

    let calls = 0;
    const spyLedger: LedgerAdapter = {
      network: 'fixture',
      loadAccountSequence: (a) => ledger.loadAccountSequence(a),
      submitEnvelope: (x) => ledger.submitEnvelope(x),
      submitEnvelopeRaw: (x) => ledger.submitEnvelopeRaw(x),
      getTransaction: async (h) => { calls++; return ledger.getTransaction(h); },
      getTransactionsForAccount: (a, l, r) => ledger.getTransactionsForAccount(a, l, r),
    };
    const result = await verifyReceipt(tampered, bundle.mandate, spyLedger, { retries: 0 });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(['RECEIPT_TAMPERED']);
    expect(calls).toBe(0);
  });

  it('verifyReceipt requires exact ledger number and maxTime equality', async () => {
    const { ledger, auditorSecret, bundle } = await makeFixture();
    const txHash = 'b'.repeat(64);
    const receipt = await settleFabricated(ledger, bundle, auditorSecret, 1, 5000, txHash);

    const ok = await verifyReceipt(receipt, bundle.mandate, ledger, { retries: 0 });
    expect(ok.ok).toBe(true);
    expect(ok.checks.map((c) => c.name)).toContain('ledgerNumber');
    expect(ok.checks.map((c) => c.name)).toContain('timeBounds');

    // Tamper only the ledger number and re-sign: receiptId (which covers ledger)
    // is recomputed so cheap checks pass, but the ledger-number comparison fails.
    const wrongLedger = { ...receipt, ledger: receipt.ledger + 1 };
    wrongLedger.receiptId = computeReceiptId(wrongLedger);
    wrongLedger.auditorSignature = signObject(receiptCore(wrongLedger), auditorSecret);
    const bad = await verifyReceipt(wrongLedger, bundle.mandate, ledger, { retries: 0 });
    expect(bad.ok).toBe(false);
    expect(bad.errors).toEqual(['LEDGER_MISMATCH']);
    expect(bad.checks.find((c) => c.name === 'ledgerNumber')?.ok).toBe(false);
  });

  it('attack suite asserts exact single error codes and never queries Horizon for cheap failures', async () => {
    const { ledger, secrets, bundle } = await makeFixture();
    const report = await runAttackSuite({
      capability: toAgentCapability(bundle),
      bundle,
      ledger,
      receipts: [],
      now: Math.floor(NOW / 1000),
    });
    expect(report.failedCount).toBe(0);
    expect(report.errorCount).toBe(0);
    expect(report.skippedCount).toBe(1);
    expect(report.executedCount).toBe(report.total - 1);
    for (const a of report.attacks) {
      if (a.status === 'SKIPPED') continue;
      expect(a.status, `${a.id}: ${a.actualCode}`).toBe('EXECUTED_AND_BLOCKED');
      expect(a.actualCode, a.id).toBe(a.expectedCode);
    }
    const expiry = report.attacks.find((a) => a.id === 'expired-window')!;
    expect((expiry.evidence as any).nowSeconds).toBe(bundle.mandate.maxTime + 100);
  });

  it('independent CLI verifier rejects receipts without pinned trusted identities', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const code = await verifyCmd('nonexistent-receipt.json');
      expect(code).toBe(1);
      expect(spy.mock.calls.join(' ')).toMatch(/FAIL CLOSED/);
    } finally {
      spy.mockRestore();
    }
  });

  it('direct CLI entrypoint executes and fails closed (never a silent no-op)', () => {
    const res = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', 'verify', 'nonexistent-receipt.json'],
      { encoding: 'utf8', cwd: process.cwd() },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/FAIL CLOSED/);
  });
});
