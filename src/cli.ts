import { readFile } from 'node:fs/promises';
import { StellarTestnetAdapter, FixtureLedgerAdapter } from './ledger.ts';
import { verifyReceipt } from './verifier.ts';
import { reconcileMandate } from './reconcile.ts';
import type { SettlementReceipt, Mandate } from './protocol.ts';

async function loadJSON<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function verifyCmd(receiptPath: string, mandatePath?: string, fixture = false): Promise<number> {
  const receipt = await loadJSON<SettlementReceipt>(receiptPath);
  const ledger = fixture ? new FixtureLedgerAdapter() : new StellarTestnetAdapter();
  let mandate: Mandate;
  if (mandatePath) {
    mandate = await loadJSON<Mandate>(mandatePath);
  } else {
    mandate = receipt as unknown as Mandate; // best effort: caller should pass --mandate
  }
  const result = await verifyReceipt(receipt, mandate, ledger);
  console.log(`Verifying receipt ${result.receiptId}`);
  for (const c of result.checks) {
    console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
  }
  if (result.ledgerFact) {
    console.log('  ledger facts:');
    console.log(`    hash=${result.ledgerFact.hash} ledger=${result.ledgerFact.ledger} successful=${result.ledgerFact.successful}`);
    console.log(`    source=${result.ledgerFact.sourceAccount} seq=${result.ledgerFact.seqNum} memo=${result.ledgerFact.memoHex}`);
  }
  if (result.errors.length) {
    console.log(`  ERRORS: ${result.errors.join(', ')}`);
    process.exitCode = 1;
  }
  return result.ok ? 0 : 1;
}

export async function reconcileCmd(mandatePath: string, fixture = false): Promise<number> {
  const mandate = await loadJSON<Mandate>(mandatePath);
  const ledger = fixture ? new FixtureLedgerAdapter() : new StellarTestnetAdapter();
  const report = await reconcileMandate(mandate, ledger);
  console.log(`Reconciliation for mandate ${report.mandateId}`);
  console.log(`  channel=${report.channel} channelSequence=${report.channelSequence} now=${report.now}`);
  console.log(`  settledStroops=${report.settledStroops} remainingStroops=${report.remainingStroops}`);
  console.log(`  totals=${JSON.stringify(report.totals)}`);
  for (const e of report.entries) {
    console.log(`  slot ${e.slot} seq ${e.seq}: ${e.state} — ${e.detail}`);
  }
  return 0;
}

export async function helpCmd(): Promise<number> {
  console.log('Usage: cordon <command> [args]');
  console.log('');
  console.log('Commands:');
  console.log('  verify <receipt.json> [--mandate <mandate.json>] [--fixture]  Verify a canonical receipt against the ledger');
  console.log('  reconcile <mandate.json> [--fixture]                          Reconcile a mandate against the ledger');
  console.log('  help                                                          Show this help');
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const cmd = argv[0];
  if (cmd === 'verify') {
    const receiptPath = argv[1];
    if (!receiptPath) return helpCmd();
    const mandatePath = argv.includes('--mandate') ? argv[argv.indexOf('--mandate') + 1] : undefined;
    const fixture = argv.includes('--fixture');
    return verifyCmd(receiptPath, mandatePath, fixture);
  }
  if (cmd === 'reconcile') {
    const mandatePath = argv[1];
    if (!mandatePath) return helpCmd();
    const fixture = argv.includes('--fixture');
    return reconcileCmd(mandatePath, fixture);
  }
  return helpCmd();
}
