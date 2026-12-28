import type {
  Mandate,
  LedgerAdapter,
  ReconciliationReport,
  ReconciliationEntry,
  ReconciliationState,
  LedgerTxFact,
} from './protocol.ts';

export async function reconcileMandate(
  mandate: Mandate,
  ledger: LedgerAdapter,
  now?: number,
): Promise<ReconciliationReport> {
  const t0 = now ?? Date.now();
  const channelSequence = await ledger.loadAccountSequence(mandate.channel);
  const txs = await ledger.getTransactionsForAccount(mandate.channel, 200);

  const bySeq = new Map<string, LedgerTxFact>();
  for (const tx of txs) bySeq.set(tx.seqNum, tx);

  const entries: ReconciliationEntry[] = [];
  const totals: Record<ReconciliationState, number> = {
    SETTLED: 0,
    FENCED: 0,
    EXPIRED: 0,
    PENDING: 0,
    ANOMALY: 0,
  };
  let settledStroops = 0n;

  for (const commitment of mandate.commitments) {
    const seq = commitment.seq;
    const tx = bySeq.get(seq);
    let state: ReconciliationState;
    let detail: string;

    if (tx) {
      const paymentOps = tx.operations.filter((o) => o.type === 'payment');
      const matchesMemo = tx.memoHex === commitment.commitmentHash;
      const matchesPayment =
        paymentOps.length === 1 &&
        paymentOps.some(
          (o) =>
            o.destination === commitment.destination &&
            o.amount === commitment.amountStroops &&
            o.assetType === 'native',
        );
      if (tx.successful === true && matchesMemo && matchesPayment) {
        state = 'SETTLED';
        detail = `Settled in ledger ${tx.ledger} as ${tx.hash}`;
        settledStroops += BigInt(commitment.amountStroops);
      } else {
        state = 'ANOMALY';
        detail = `Tx at seq ${seq} exists but does not match commitment (successful=${tx.successful}, memoMatch=${matchesMemo}, paymentMatch=${matchesPayment})`;
      }
    } else if (BigInt(channelSequence) > BigInt(seq)) {
      state = 'FENCED';
      detail = `Channel sequence ${channelSequence} advanced past slot seq ${seq} — revoked`;
    } else if (t0 > mandate.maxTime * 1000) {
      state = 'EXPIRED';
      detail = `Window expired at ${mandate.expiresAt}`;
    } else {
      state = 'PENDING';
      detail = 'Awaiting settlement';
    }

    entries.push({ slot: commitment.slot, seq, commitmentHash: commitment.commitmentHash, state, txHash: state === 'SETTLED' ? tx?.hash : undefined, detail });
    totals[state] += 1;
  }

  const remainingStroops = (BigInt(mandate.totalBudgetStroops) - settledStroops).toString();

  return {
    mandateId: mandate.mandateId,
    channel: mandate.channel,
    channelSequence,
    now: t0,
    settledStroops: settledStroops.toString(),
    remainingStroops,
    entries,
    totals,
  };
}
