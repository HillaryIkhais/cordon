import type {
  Mandate,
  LedgerAdapter,
  ReconciliationReport,
  ReconciliationEntry,
  ReconciliationState,
  LedgerTxFact,
} from './protocol.ts';
import { xlmToStroops } from './protocol.ts';

function matchesCommitment(tx: LedgerTxFact, mandate: Mandate, commitment: {
  seq: string;
  destination: string;
  amountStroops: string;
  commitmentHash: string;
}): { ok: boolean; detail: string; opSource?: string; destination?: string; amountStroops?: string } {
  const paymentOps = tx.operations.filter((o) => o.type === 'payment');
  const matchesSource = tx.sourceAccount === mandate.channel && tx.seqNum === commitment.seq;
  const matchesMemo = tx.memoType === 'hash' && tx.memoHex === commitment.commitmentHash;
  const timeOk = tx.maxTime !== undefined && tx.maxTime <= mandate.maxTime;
  let opSource: string | undefined;
  let destination: string | undefined;
  let amountStroops: string | undefined;
  let matchesPayment = false;
  for (const o of paymentOps) {
    try {
      amountStroops = xlmToStroops(String(o.amount));
      opSource = o.source ?? tx.sourceAccount;
      destination = o.destination;
      if (
        o.source === mandate.payer &&
        o.destination === commitment.destination &&
        o.assetType === 'native' &&
        !o.assetCode &&
        amountStroops === commitment.amountStroops
      ) {
        matchesPayment = true;
        break;
      }
    } catch {
      // ignore malformed amount
    }
  }
  const ok =
    tx.successful === true &&
    matchesSource &&
    matchesMemo &&
    timeOk &&
    paymentOps.length === 1 &&
    matchesPayment;
  const detail = ok
    ? `Settled in ledger ${tx.ledger} as ${tx.hash}`
    : `Tx at seq ${commitment.seq} does not match commitment (successful=${tx.successful}, source=${matchesSource}, memo=${matchesMemo}, time=${timeOk}, payment=${matchesPayment})`;
  return { ok, detail, opSource, destination, amountStroops };
}

/** Find the highest confirmed BumpSequence target on this channel after baseSeq. */
export function confirmedBump(
  txs: LedgerTxFact[],
  channel: string,
  baseSeq: string,
): { bumpTo?: string; txHash?: string } {
  let best = 0n;
  let txHash: string | undefined;
  for (const tx of txs) {
    if (!tx.successful || tx.sourceAccount !== channel) continue;
    if (BigInt(tx.seqNum) <= BigInt(baseSeq)) continue;
    for (const op of tx.operations) {
      if (op.type !== 'bumpSequence' || !op.bumpTo) continue;
      if ((op.source ?? tx.sourceAccount) !== channel) continue;
      const target = BigInt(op.bumpTo);
      if (target > best) {
        best = target;
        txHash = tx.hash;
      }
    }
  }
  return best > 0n ? { bumpTo: best.toString(), txHash } : {};
}

export async function reconcileMandate(
  mandate: Mandate,
  ledger: LedgerAdapter,
  now?: number,
  opts?: { revocationTxHashes?: string[] },
): Promise<ReconciliationReport> {
  const t0 = now ?? Date.now();
  const channelSequence = await ledger.loadAccountSequence(mandate.channel);
  const lastSeq = mandate.commitments.reduce(
    (max, c) => (BigInt(c.seq) > BigInt(max) ? c.seq : max),
    mandate.baseSeq,
  );
  const seqRange = {
    min: (BigInt(mandate.baseSeq) + 1n).toString(),
    max: (BigInt(lastSeq) + 2n).toString(),
  };
  const txs = await ledger.getTransactionsForAccount(mandate.channel, 100, seqRange);

  const bySeq = new Map<string, LedgerTxFact>();
  for (const tx of txs) {
    if (tx.sourceAccount === mandate.channel) bySeq.set(tx.seqNum, tx);
  }
  const bump = confirmedBump(txs, mandate.channel, mandate.baseSeq);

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
    let evidence: ReconciliationEntry['evidence'];

    const match = tx ? matchesCommitment(tx, mandate, commitment) : undefined;
    if (match?.ok && tx) {
      // A settled payment is final: later BumpSequence revocation cannot unsettle it.
      state = 'SETTLED';
      detail = match.detail;
      settledStroops += BigInt(commitment.amountStroops);
      evidence = {
        sourceAccount: tx.sourceAccount,
        opSource: match.opSource,
        destination: match.destination,
        amountStroops: match.amountStroops,
        memoHex: tx.memoHex,
        ledger: tx.ledger,
        successful: tx.successful,
      };
    } else if (bump.bumpTo && BigInt(bump.bumpTo) >= BigInt(seq)) {
      // BumpSequence sets the sequence to bumpTo; a slot with seq <= bumpTo is
      // permanently invalid because Stellar requires seq == current + 1.
      state = 'FENCED';
      detail = `Confirmed BumpSequence ${bump.txHash ?? ''} target ${bump.bumpTo} invalidated slot seq ${seq}`;
      evidence = { bumpTo: bump.bumpTo, bumpTxHash: bump.txHash };
    } else if (tx && match) {
      state = 'ANOMALY';
      detail = match.detail;
      evidence = {
        sourceAccount: tx.sourceAccount,
        opSource: match.opSource,
        destination: match.destination,
        amountStroops: match.amountStroops,
        memoHex: tx.memoHex,
        ledger: tx.ledger,
        successful: tx.successful,
      };
    } else if (BigInt(channelSequence) >= BigInt(seq)) {
      state = 'ANOMALY';
      detail = `Channel sequence ${channelSequence} passed slot seq ${seq} without matching payment or confirmed BumpSequence`;
    } else if (t0 > mandate.maxTime * 1000) {
      state = 'EXPIRED';
      detail = `Window expired at ${mandate.expiresAt}`;
    } else {
      state = 'PENDING';
      detail = 'Awaiting settlement';
    }

    entries.push({
      slot: commitment.slot,
      seq,
      commitmentHash: commitment.commitmentHash,
      state,
      txHash: state === 'SETTLED' ? tx?.hash : undefined,
      detail,
      evidence,
    });
    totals[state] += 1;
  }

  const remainingStroops = (BigInt(mandate.totalBudgetStroops) - settledStroops).toString();

  return {
    mandateId: mandate.mandateId,
    channel: mandate.channel,
    channelSequence,
    confirmedBumpTo: bump.bumpTo,
    revocationTxHash: bump.txHash,
    now: t0,
    settledStroops: settledStroops.toString(),
    remainingStroops,
    entries,
    totals,
  };
}
