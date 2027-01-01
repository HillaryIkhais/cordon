// src/server.ts
import { createServer } from "node:http";
import { readFile as readFile2, stat, mkdir as mkdir2, writeFile as writeFile2, unlink } from "node:fs/promises";
import { randomUUID as randomUUID2 } from "node:crypto";
import { join, extname } from "node:path";
import { Hono } from "hono";
import { z as z3 } from "zod";

// src/mandate.ts
import {
  Asset,
  BASE_FEE,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder
} from "@stellar/stellar-sdk";
import * as ed2 from "@noble/ed25519";
import { sha512 as sha5122 } from "@noble/hashes/sha512";

// src/hash.ts
import { createHash } from "node:crypto";
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value;
  const keys = Object.keys(obj).filter((k) => obj[k] !== void 0).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}
function hashCanonical(value) {
  return sha256Hex(canonicalJson(value));
}

// src/keys.ts
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha512";
ed.etc.sha512Sync = (...messages) => sha512(ed.etc.concatBytes(...messages));
function publicKeyFromSeed(secretKeyHex) {
  if (!/^[0-9a-f]{64}$/i.test(secretKeyHex)) {
    throw new Error("Invalid Ed25519 seed: expected 64 hex chars");
  }
  return Buffer.from(ed.getPublicKey(Buffer.from(secretKeyHex, "hex"))).toString("hex");
}
function assertDistinctIdentities(identities) {
  const seen = /* @__PURE__ */ new Map();
  for (const [name, pub] of Object.entries(identities)) {
    const existing = seen.get(pub);
    if (existing) {
      throw new Error(`Signing identity collision: ${name} shares key with ${existing}`);
    }
    seen.set(pub, name);
  }
}
function signHex(messageHex, secretKeyHex) {
  return Buffer.from(
    ed.sign(Buffer.from(messageHex, "hex"), Buffer.from(secretKeyHex, "hex"))
  ).toString("hex");
}
function verifyHex(messageHex, signatureHex, publicKeyHex) {
  try {
    return ed.verify(
      Buffer.from(signatureHex, "hex"),
      Buffer.from(messageHex, "hex"),
      Buffer.from(publicKeyHex, "hex")
    );
  } catch {
    return false;
  }
}
function signObject(value, secretKeyHex) {
  return signHex(sha256Hex(canonicalJson(value)), secretKeyHex);
}
function verifyObject(value, signatureHex, publicKeyHex) {
  return verifyHex(sha256Hex(canonicalJson(value)), signatureHex, publicKeyHex);
}

// src/protocol.ts
import { z } from "zod";
var G_ADDRESS = /^G[A-Z2-7]{55}$/;
var HEX64 = /^[0-9a-f]{64}$/;
var HEX128 = /^[0-9a-f]{128}$/;
var STROOPS = /^[1-9][0-9]*$/;
var MandateRequestSchema = z.object({
  label: z.string().min(1).max(80),
  payer: z.string().regex(G_ADDRESS),
  payees: z.array(z.string().regex(G_ADDRESS)).min(1).max(8),
  asset: z.literal("XLM"),
  amountsStroops: z.array(z.string().regex(STROOPS)).min(1).max(16),
  expiresAt: z.string().datetime(),
  parentMandateId: z.string().regex(HEX64).optional()
});
var SlotCommitmentSchema = z.object({
  slot: z.number().int().min(1),
  seq: z.string().regex(/^[1-9][0-9]*$/),
  destination: z.string().regex(G_ADDRESS),
  amountStroops: z.string().regex(STROOPS),
  commitmentHash: z.string().regex(HEX64)
});
var MandateSchema = z.object({
  version: z.literal(1),
  mandateId: z.string().regex(HEX64),
  channel: z.string().regex(G_ADDRESS),
  payer: z.string().regex(G_ADDRESS),
  payees: z.array(z.string().regex(G_ADDRESS)),
  asset: z.literal("XLM"),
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
  createdAt: z.string().datetime()
});
var MandateBundleSchema = z.object({
  mode: z.enum(["stellar-testnet", "fixture"]),
  mandate: MandateSchema,
  envelopes: z.array(z.string().min(1)),
  channelSecret: z.string().optional(),
  payerSecret: z.string().optional(),
  ownerSecret: z.string().optional(),
  sessionId: z.string().min(1).optional()
});
var SettlementReceiptSchema = z.object({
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
  settlementMode: z.enum(["stellar-testnet", "fixture"]),
  createdAt: z.string().datetime(),
  resource: z.object({
    kind: z.string().min(1),
    digest: z.string().min(1),
    endpoint: z.string().optional()
  }),
  auditorPublicKey: z.string().regex(HEX64).optional(),
  auditorSignature: z.string().regex(HEX128).optional()
});
var DeliveryReceiptSchema = z.object({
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
  providerSignature: z.string().regex(HEX128)
});
var ProviderOfferSchema = z.object({
  providerId: z.string().min(1).optional(),
  offerId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  resourceKind: z.string().min(1),
  endpoint: z.string().url(),
  providerAddress: z.string().regex(G_ADDRESS),
  asset: z.literal("XLM"),
  amountStroops: z.string().regex(STROOPS),
  expiresAt: z.string().datetime(),
  sourceAttribution: z.string().min(1)
});
var ErrorCodeSchema = z.enum([
  "MANDATE_SIGNATURE_INVALID",
  "SLOT_OUT_OF_RANGE",
  "SLOT_ALREADY_USED",
  "PAYEE_NOT_ALLOWED",
  "AMOUNT_EXCEEDS_SLOT",
  "BUDGET_EXCEEDED",
  "CHANNEL_FENCED",
  "MANDATE_EXPIRED",
  "ENVELOPE_TAMPERED",
  "COMMITMENT_MISMATCH",
  "PARENT_REVOKED",
  "DELEGATION_WIDENING",
  "RECEIPT_TAMPERED",
  "LEDGER_MISMATCH",
  "RATE_LIMIT_EXCEEDED",
  "CONCURRENT_SUBMISSION",
  "NETWORK_ERROR",
  "IN_FLIGHT",
  "TREE_TOO_LARGE",
  "IDEMPOTENCY_CONFLICT",
  "TIMESTAMP_UNIT_INVALID"
]);
function stroopsToXlm(stroops) {
  const n = BigInt(stroops);
  const whole = n / 10000000n;
  const frac = (n % 10000000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
function xlmToStroops(xlm) {
  const m = /^([0-9]+)(?:\.([0-9]{1,7}))?$/.exec(xlm.trim());
  if (!m) throw new Error("Invalid XLM amount");
  const n = BigInt(m[1]) * 10000000n + BigInt((m[2] ?? "").padEnd(7, "0"));
  if (n <= 0n) throw new Error("Amount must be positive");
  return n.toString();
}

// src/config.ts
import { randomBytes } from "node:crypto";
var PORT = Number(process.env.PORT ?? process.env.CORDON_PORT ?? 8787);
var HORIZON_URL = process.env.CORDON_HORIZON ?? "https://horizon-testnet.stellar.org";
var NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
var DEMO_MODE = process.env.CORDON_MODE === "fixture" ? "fixture" : "stellar-testnet";
var OLLAMA_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
var OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? "llama3.2:latest";
var COINGECKO_URL = process.env.CORDON_MARKET_URL ?? "https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd&include_24hr_change=true";
var MAX_ATOMIC_REVOKE_OPS = 20;
var MAX_BODY_BYTES = 64 * 1024;
function seedFromEnv(name, label) {
  const value = process.env[name];
  if (!value) return randomBytes(32).toString("hex");
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  throw new Error(`${name} (${label}) must be a 64-character hex Ed25519 seed`);
}
var OWNER_SECRET = seedFromEnv("CORDON_OWNER_SECRET", "owner");
var AUDITOR_SECRET = seedFromEnv("CORDON_AUDITOR_SECRET", "auditor");
var PROVIDER_SIGNING_SECRET = seedFromEnv("CORDON_PROVIDER_SECRET", "provider");

// src/reconcile.ts
function matchesCommitment(tx, mandate, commitment) {
  const paymentOps = tx.operations.filter((o) => o.type === "payment");
  const matchesSource = tx.sourceAccount === mandate.channel && tx.seqNum === commitment.seq;
  const matchesMemo = tx.memoType === "hash" && tx.memoHex === commitment.commitmentHash;
  const timeOk = tx.maxTime !== void 0 && tx.maxTime <= mandate.maxTime;
  let opSource;
  let destination;
  let amountStroops;
  let matchesPayment = false;
  for (const o of paymentOps) {
    try {
      amountStroops = xlmToStroops(String(o.amount));
      opSource = o.source ?? tx.sourceAccount;
      destination = o.destination;
      if (o.source === mandate.payer && o.destination === commitment.destination && o.assetType === "native" && !o.assetCode && amountStroops === commitment.amountStroops) {
        matchesPayment = true;
        break;
      }
    } catch {
    }
  }
  const ok = tx.successful === true && matchesSource && matchesMemo && timeOk && paymentOps.length === 1 && matchesPayment;
  const detail = ok ? `Settled in ledger ${tx.ledger} as ${tx.hash}` : `Tx at seq ${commitment.seq} does not match commitment (successful=${tx.successful}, source=${matchesSource}, memo=${matchesMemo}, time=${timeOk}, payment=${matchesPayment})`;
  return { ok, detail, opSource, destination, amountStroops };
}
function confirmedBump(txs, channel, baseSeq) {
  let best = 0n;
  let txHash;
  for (const tx of txs) {
    if (!tx.successful || tx.sourceAccount !== channel) continue;
    if (BigInt(tx.seqNum) <= BigInt(baseSeq)) continue;
    for (const op of tx.operations) {
      if (op.type !== "bumpSequence" || !op.bumpTo) continue;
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
async function reconcileMandate(mandate, ledger2, now, opts) {
  const t0 = now ?? Date.now();
  const channelSequence = await ledger2.loadAccountSequence(mandate.channel);
  const lastSeq = mandate.commitments.reduce(
    (max, c) => BigInt(c.seq) > BigInt(max) ? c.seq : max,
    mandate.baseSeq
  );
  const seqRange = {
    min: (BigInt(mandate.baseSeq) + 1n).toString(),
    max: (BigInt(lastSeq) + 2n).toString()
  };
  const txs = await ledger2.getTransactionsForAccount(mandate.channel, 100, seqRange);
  const bySeq = /* @__PURE__ */ new Map();
  for (const tx of txs) {
    if (tx.sourceAccount === mandate.channel) bySeq.set(tx.seqNum, tx);
  }
  const bump = confirmedBump(txs, mandate.channel, mandate.baseSeq);
  const entries = [];
  const totals = {
    SETTLED: 0,
    FENCED: 0,
    EXPIRED: 0,
    PENDING: 0,
    ANOMALY: 0
  };
  let settledStroops = 0n;
  for (const commitment of mandate.commitments) {
    const seq = commitment.seq;
    const tx = bySeq.get(seq);
    let state2;
    let detail;
    let evidence;
    const match = tx ? matchesCommitment(tx, mandate, commitment) : void 0;
    if (match?.ok && tx) {
      state2 = "SETTLED";
      detail = match.detail;
      settledStroops += BigInt(commitment.amountStroops);
      evidence = {
        sourceAccount: tx.sourceAccount,
        opSource: match.opSource,
        destination: match.destination,
        amountStroops: match.amountStroops,
        memoHex: tx.memoHex,
        ledger: tx.ledger,
        successful: tx.successful
      };
    } else if (bump.bumpTo && BigInt(bump.bumpTo) >= BigInt(seq)) {
      state2 = "FENCED";
      detail = `Confirmed BumpSequence ${bump.txHash ?? ""} target ${bump.bumpTo} invalidated slot seq ${seq}`;
      evidence = { bumpTo: bump.bumpTo, bumpTxHash: bump.txHash };
    } else if (tx && match) {
      state2 = "ANOMALY";
      detail = match.detail;
      evidence = {
        sourceAccount: tx.sourceAccount,
        opSource: match.opSource,
        destination: match.destination,
        amountStroops: match.amountStroops,
        memoHex: tx.memoHex,
        ledger: tx.ledger,
        successful: tx.successful
      };
    } else if (BigInt(channelSequence) >= BigInt(seq)) {
      state2 = "ANOMALY";
      detail = `Channel sequence ${channelSequence} passed slot seq ${seq} without matching payment or confirmed BumpSequence`;
    } else if (t0 > mandate.maxTime * 1e3) {
      state2 = "EXPIRED";
      detail = `Window expired at ${mandate.expiresAt}`;
    } else {
      state2 = "PENDING";
      detail = "Awaiting settlement";
    }
    entries.push({
      slot: commitment.slot,
      seq,
      commitmentHash: commitment.commitmentHash,
      state: state2,
      txHash: state2 === "SETTLED" ? tx?.hash : void 0,
      detail,
      evidence
    });
    totals[state2] += 1;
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
    totals
  };
}

// src/mandate.ts
ed2.etc.sha512Sync = (...messages) => sha5122(ed2.etc.concatBytes(...messages));
function toStellarKeypair(secretOrSeed) {
  if (secretOrSeed.startsWith("S")) return Keypair.fromSecret(secretOrSeed);
  const bytes = Buffer.from(secretOrSeed, "hex");
  return Keypair.fromRawEd25519Seed(bytes);
}
function publicKeyFrom(secretOrSeed) {
  return toStellarKeypair(secretOrSeed).publicKey();
}
function computeCommitmentHash(input) {
  return hashCanonical(input);
}
async function issueMandate(req, secrets, ledger2, opts) {
  const validated = MandateRequestSchema.parse(req);
  const ownerSecretHex = secrets.ownerSecret;
  if (!/^[0-9a-f]{64}$/.test(ownerSecretHex)) {
    throw new Error("ownerSecret must be a 32-byte Ed25519 seed (64 hex chars)");
  }
  const now = opts?.now ?? Date.now();
  const expiresMs = Date.parse(validated.expiresAt);
  if (!Number.isFinite(expiresMs)) throw new Error("Invalid expiresAt");
  if (expiresMs <= now + 6e4)
    throw new Error("expiresAt must be more than 60s in the future");
  if (expiresMs > now + 30 * 24 * 60 * 60 * 1e3)
    throw new Error("expiresAt must be within 30 days");
  const channelPublic = publicKeyFrom(secrets.channelSecret);
  const payerPublic = publicKeyFrom(secrets.payerSecret);
  let baseSeq;
  try {
    baseSeq = BigInt(await ledger2.loadAccountSequence(channelPublic));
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
    now: nowIso
  };
  const mandateId = hashCanonical(noncePayload);
  const maxTime = Math.floor(expiresMs / 1e3);
  const policyHash = hashCanonical({
    mandateId,
    channel: channelPublic,
    payer: payerPublic,
    payees: validated.payees,
    asset: "XLM",
    amountsStroops: validated.amountsStroops,
    maxTime,
    parentMandateId: validated.parentMandateId
  });
  const totalBudgetStroops = validated.amountsStroops.reduce(
    (a, b) => BigInt(a) + BigInt(b),
    0n
  ).toString();
  const maxPerPaymentStroops = validated.amountsStroops.reduce(
    (m, a) => BigInt(a) > m ? BigInt(a) : m,
    0n
  ).toString();
  const windowSize = validated.amountsStroops.length;
  const ownerPublicKey = Buffer.from(
    ed2.getPublicKey(Buffer.from(ownerSecretHex, "hex"))
  ).toString("hex");
  const policySigner = opts?.policySigner;
  const signerSecretHex = policySigner?.secretKey ?? ownerSecretHex;
  const effectivePublicKey = Buffer.from(
    ed2.getPublicKey(Buffer.from(signerSecretHex, "hex"))
  ).toString("hex");
  const commitments = [];
  const envelopes = [];
  let idx = 0;
  for (const amountStroops of validated.amountsStroops) {
    idx += 1;
    const slot = idx;
    const commitmentSeq = (baseSeq + BigInt(slot)).toString();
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
      maxTime
    });
    const account = new SourceAccount(channelPublic, accountSeq);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE.toString(),
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 0, maxTime }
    }).addOperation(
      Operation.payment({
        source: payerPublic,
        destination,
        asset: Asset.native(),
        amount: stroopsToXlm(amountStroops)
      })
    ).addMemo(Memo.hash(Buffer.from(commitmentHash, "hex"))).build();
    tx.sign(toStellarKeypair(secrets.channelSecret));
    tx.sign(toStellarKeypair(secrets.payerSecret));
    envelopes.push(tx.toXDR());
    commitments.push({ slot, seq: commitmentSeq, destination, amountStroops, commitmentHash });
  }
  const ownerPayload = {
    version: 1,
    mandateId,
    channel: channelPublic,
    payer: payerPublic,
    payees: validated.payees,
    asset: "XLM",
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
      commitmentHash
    })),
    ownerPublicKey: effectivePublicKey,
    label: validated.label,
    createdAt: nowIso,
    parentMandateId: validated.parentMandateId
  };
  const ownerSignature = signObject(ownerPayload, signerSecretHex);
  const mandate = {
    version: 1,
    mandateId,
    channel: channelPublic,
    payer: payerPublic,
    payees: validated.payees,
    asset: "XLM",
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
    createdAt: nowIso
  };
  return {
    mode: ledger2.network === "stellar-testnet" ? "stellar-testnet" : "fixture",
    mandate,
    envelopes,
    channelSecret: secrets.channelSecret,
    payerSecret: secrets.payerSecret,
    ownerSecret: ownerSecretHex
  };
}
var SourceAccount = class {
  accountId;
  sequenceNumber;
  constructor(accountId, sequenceNumber) {
    this.accountId = () => accountId;
    this.sequenceNumber = () => sequenceNumber;
  }
  incrementSequenceNumber() {
  }
};
function toAgentCapability(bundle) {
  return {
    mode: bundle.mode,
    mandate: structuredClone(bundle.mandate),
    envelopes: [...bundle.envelopes]
  };
}
function verifyMandateSignature(mandate) {
  const { ownerSignature, ...rest } = mandate;
  return verifyObject(rest, ownerSignature, mandate.ownerPublicKey);
}
function parseEnvelope(xdr, expectedChannel, expectedPayer) {
  try {
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    const txHash = tx.hash();
    const signatures = tx.signatures ?? [];
    const channelKp = Keypair.fromPublicKey(expectedChannel);
    const payerKp = Keypair.fromPublicKey(expectedPayer);
    let channelSigOk = false;
    let payerSigOk = false;
    for (const sig of signatures) {
      const sigBytes = sig.signature?.value ?? sig;
      if (channelKp.verify(txHash, sigBytes)) channelSigOk = true;
      if (payerKp.verify(txHash, sigBytes)) payerSigOk = true;
    }
    const source = tx.source ?? "";
    const seq = tx.sequence ? tx.sequence.toString() : "";
    const maxTime = tx.timeBounds ? Number(tx.timeBounds.maxTime) : void 0;
    let memoHex;
    const memo = tx.memo;
    if (memo && memo.type === "hash") {
      memoHex = Buffer.from(memo.value, "base64").toString("hex");
    }
    let payment;
    const ops = tx.operations ?? [];
    for (const op of ops) {
      if (op.type === "payment") {
        const opSource = op.source ?? source;
        const dest = op.destination;
        const amount = xlmToStroops(String(op.amount));
        payment = { source: opSource, destination: dest, amountStroops: amount, asset: "XLM" };
        break;
      }
    }
    return {
      seq,
      source,
      memoHex,
      maxTime,
      payment,
      signaturesValid: channelSigOk && payerSigOk
    };
  } catch {
    return {
      seq: "",
      source: "",
      memoHex: void 0,
      maxTime: void 0,
      payment: void 0,
      signaturesValid: false
    };
  }
}
async function revokeMandate(channel, channelSecret, bumpTo, ledger2, txSourceSecret) {
  const source = txSourceSecret ? toStellarKeypair(txSourceSecret).publicKey() : channel;
  const account = new SourceAccount(source, (await ledger2.loadAccountSequence(source)).toString());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE.toString(),
    networkPassphrase: Networks.TESTNET
  }).setTimeout(0).addOperation(Operation.bumpSequence({ bumpTo, source: channel })).build();
  const signers = [toStellarKeypair(channelSecret)];
  if (txSourceSecret && txSourceSecret !== channelSecret) {
    signers.push(toStellarKeypair(txSourceSecret));
  }
  for (const s of signers) tx.sign(s);
  const res = await ledger2.submitEnvelope(tx.toXDR());
  return res;
}
async function revokeTree(entries, ledger2) {
  if (entries.length === 0) throw new Error("revokeTree requires at least one entry");
  const firstChannel = entries[0].channel;
  const seqStr = await ledger2.loadAccountSequence(firstChannel);
  const account = new SourceAccount(firstChannel, seqStr);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE.toString(),
    networkPassphrase: Networks.TESTNET
  }).setTimeout(0);
  for (const e of entries) {
    tx.addOperation(Operation.bumpSequence({ bumpTo: e.bumpTo, source: e.channel }));
  }
  const built = tx.build();
  const signedChannels = /* @__PURE__ */ new Set();
  for (const e of entries) {
    if (!signedChannels.has(e.channel)) {
      built.sign(toStellarKeypair(e.channelSecret));
      signedChannels.add(e.channel);
    }
  }
  const res = await ledger2.submitEnvelope(built.toXDR());
  return res;
}
function ancestorChain(mandate, byId) {
  const ancestors = [];
  const visited = /* @__PURE__ */ new Set([mandate.mandateId]);
  let current = mandate;
  while (current.parentMandateId) {
    if (visited.has(current.parentMandateId)) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Delegation cycle detected", ancestors, cycleDetected: true };
    }
    if (ancestors.length >= 4) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Delegation depth exceeds 4", ancestors, cycleDetected: false };
    }
    const parent = byId.get(current.parentMandateId);
    if (!parent) {
      return { ok: false, code: "DELEGATION_WIDENING", message: `Parent mandate ${current.parentMandateId} not found`, ancestors, cycleDetected: false };
    }
    visited.add(parent.mandateId);
    ancestors.push(parent);
    current = parent;
  }
  return { ok: true, ancestors, cycleDetected: false };
}
async function validateDelegation(child, ancestors, bundles, ledger2, opts) {
  if (!child.parentMandateId) return { ok: true };
  if (ancestors.length === 0) {
    return { ok: false, code: "DELEGATION_WIDENING", message: "Parent mandate not found" };
  }
  const now = opts?.now ?? Date.now();
  const all = bundles.filter((b) => !opts?.excludeSelf || b.mandate.mandateId !== child.mandateId);
  for (const parent of ancestors) {
    if (!verifyMandateSignature(parent)) {
      return { ok: false, code: "MANDATE_SIGNATURE_INVALID", message: `Ancestor ${parent.mandateId} signature invalid` };
    }
    if (parent.ownerPublicKey !== child.ownerPublicKey) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Child owner identity differs from ancestor" };
    }
    if (parent.payer !== child.payer) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Child payer differs from ancestor" };
    }
    if (parent.asset !== child.asset) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Child asset differs from ancestor" };
    }
    if (!child.payees.every((p) => parent.payees.includes(p))) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Child payees are not a subset of ancestor payees" };
    }
    if (BigInt(child.maxPerPaymentStroops) > BigInt(parent.maxPerPaymentStroops)) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Child per-payment budget exceeds ancestor" };
    }
    if (BigInt(child.maxTime) > BigInt(parent.maxTime)) {
      return { ok: false, code: "DELEGATION_WIDENING", message: "Child expiry exceeds ancestor expiry" };
    }
    if (now > parent.maxTime * 1e3) {
      return { ok: false, code: "MANDATE_EXPIRED", message: `Ancestor ${parent.mandateId} expired` };
    }
    const parentSeq = await ledger2.loadAccountSequence(parent.channel);
    const highestParentSlot = parent.commitments[parent.commitments.length - 1];
    if (highestParentSlot && BigInt(parentSeq) >= BigInt(highestParentSlot.seq)) {
      return { ok: false, code: "PARENT_REVOKED", message: `Ancestor ${parent.mandateId} channel fenced on-chain` };
    }
    let recon;
    try {
      recon = await reconcileMandate(parent, ledger2, now);
    } catch (e) {
      return {
        ok: false,
        code: "BUDGET_EXCEEDED",
        message: `Cannot verify ancestor ${parent.mandateId} settled budget: ${e instanceof Error ? e.message : String(e)}`
      };
    }
    const spent = BigInt(recon.settledStroops);
    const siblingAllocated = all.filter((b) => b.mandate.parentMandateId === parent.mandateId && b.mandate.mandateId !== child.mandateId).reduce((sum, b) => sum + BigInt(b.mandate.totalBudgetStroops), 0n);
    const remaining = BigInt(parent.totalBudgetStroops) - spent - siblingAllocated;
    if (remaining < 0n) {
      return { ok: false, code: "BUDGET_EXCEEDED", message: "Ancestor budget already exhausted by settled payments and sibling delegations" };
    }
    if (BigInt(child.totalBudgetStroops) > remaining) {
      return {
        ok: false,
        code: "DELEGATION_WIDENING",
        message: `Child total budget ${child.totalBudgetStroops} exceeds ancestor remaining budget ${remaining}`
      };
    }
  }
  return { ok: true };
}
async function verifyAncestorsAtExecution(mandate, bundles, ledger2, revocations, opts) {
  if (!mandate.parentMandateId) return { ok: true };
  const byId = new Map(bundles.map((b) => [b.mandate.mandateId, b.mandate]));
  const chain = ancestorChain(mandate, byId);
  if (!chain.ok) return { ok: false, code: chain.code, message: chain.message };
  if (opts?.parentRevoked) {
    return { ok: false, code: "PARENT_REVOKED", message: "Parent mandate revoked" };
  }
  const revokedIds = new Set(revocations.map((r) => r.mandateId));
  for (const ancestor of chain.ancestors) {
    if (revokedIds.has(ancestor.mandateId)) {
      return { ok: false, code: "PARENT_REVOKED", message: `Ancestor ${ancestor.mandateId} revoked` };
    }
  }
  return validateDelegation(mandate, chain.ancestors, bundles, ledger2, opts);
}
function planCascadeRevocations(rootId, bundles, maxOps = MAX_ATOMIC_REVOKE_OPS) {
  const byId = new Map(bundles.map((b) => [b.mandate.mandateId, b]));
  const root = byId.get(rootId);
  if (!root) return { entries: [], cycleDetected: false, tooLarge: false };
  const seen = /* @__PURE__ */ new Set([rootId]);
  const queue = [root];
  const entries = [];
  let cycleDetected = false;
  while (queue.length > 0) {
    const b = queue.shift();
    const bumpTo = (BigInt(b.mandate.baseSeq) + BigInt(b.mandate.windowSize)).toString();
    entries.push({ mandateId: b.mandate.mandateId, channel: b.mandate.channel, channelSecret: b.channelSecret, bumpTo });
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
  const byChannel = /* @__PURE__ */ new Map();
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
    tooLarge: deduped.length > maxOps || entries.length > maxOps
  };
}

// src/ledger.ts
import {
  BASE_FEE as BASE_FEE2,
  Horizon,
  TransactionBuilder as TransactionBuilder2
} from "@stellar/stellar-sdk";
var SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));
function expectedHashFromXdr(xdr) {
  return Buffer.from(TransactionBuilder2.fromXDR(xdr, NETWORK_PASSPHRASE).hash()).toString("hex");
}
function extractHorizonCode(data) {
  if (!data) return void 0;
  let obj = data;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return void 0;
    }
  }
  return obj?.extras?.result_codes?.transaction ?? obj?.result_codes?.transaction ?? obj?.extras?.result_codes?.operation ?? (typeof obj?.code === "string" && obj.code.startsWith("tx_") ? obj.code : void 0) ?? (typeof obj?.title === "string" && obj.title.startsWith("tx_") ? obj.title : void 0);
}
function parseHorizonSubmitError(err) {
  const status = err?.response?.status ?? err?.status;
  let code = extractHorizonCode(err?.response?.data);
  const message = err instanceof Error ? err.message : String(err);
  if (!code) {
    const match = message.match(/tx_[a-z_]+/);
    if (match) code = match[0];
  }
  return { code, status, message };
}
var MEMO_HASH = "hash";
function memoToHex(memo, memoType) {
  if (memoType && memoType !== MEMO_HASH) return void 0;
  if (typeof memo === "string" && memo.length > 0) {
    try {
      const bytes = Buffer.from(memo, "base64");
      return bytes.length === 32 ? bytes.toString("hex") : void 0;
    } catch {
      return void 0;
    }
  }
  if (!memo || typeof memo !== "object") return void 0;
  const m = memo;
  if ((!m.type || m.type === MEMO_HASH) && m.value) {
    try {
      const bytes = typeof m.value === "string" ? Buffer.from(m.value, "base64") : Buffer.from(m.value);
      return bytes.length === 32 ? bytes.toString("hex") : void 0;
    } catch {
      return void 0;
    }
  }
  return void 0;
}
function mapOp(op) {
  const type = op.type === "bump_sequence" ? "bumpSequence" : String(op.type ?? "");
  const out = { type };
  if (op.source_account) out.source = op.source_account;
  if (op.from) out.from = op.from;
  if (op.to) out.destination = op.to;
  if (op.amount !== void 0) out.amount = op.amount;
  if (op.asset_type) out.assetType = op.asset_type;
  if (op.asset_code) out.assetCode = op.asset_code;
  if (op.bump_to) out.bumpTo = String(op.bump_to);
  return out;
}
var StellarTestnetAdapter = class {
  network = "stellar-testnet";
  server;
  horizonUrl;
  constructor(horizonUrl = HORIZON_URL) {
    this.server = new Horizon.Server(horizonUrl);
    this.horizonUrl = horizonUrl;
  }
  async fetchJson(path2) {
    let last;
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetch(`${this.horizonUrl}${path2}`, { signal: AbortSignal.timeout(8e3) });
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status} for ${path2}`);
          err.status = res.status;
          throw err;
        }
        return await res.json();
      } catch (e) {
        last = e;
        const status = e?.status;
        if (status && status >= 400 && status < 500 && status !== 429) throw e;
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
    throw last;
  }
  async loadAccountSequence(account) {
    let lastError;
    for (let i = 0; i < 3; i++) {
      try {
        const acc = await this.fetchJson(`/accounts/${account}`);
        return String(acc.sequence);
      } catch (e) {
        lastError = e;
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      }
    }
    throw lastError;
  }
  async submitEnvelope(xdr) {
    const raw = await this.submitEnvelopeRaw(xdr);
    if (!raw.ok || !raw.hash || raw.ledger === void 0) {
      throw new Error(raw.code ?? raw.message ?? "submission failed");
    }
    return { hash: raw.hash, ledger: raw.ledger };
  }
  /** Returns exact Horizon result code (e.g. tx_bad_seq) without throwing. */
  async submitEnvelopeRaw(xdr) {
    const hash = expectedHashFromXdr(xdr);
    const tx = TransactionBuilder2.fromXDR(xdr, NETWORK_PASSPHRASE);
    try {
      const res = await this.server.submitTransaction(tx);
      return { ok: true, hash: String(res.hash ?? hash), ledger: Number(res.ledger) };
    } catch (err) {
      const parsed = parseHorizonSubmitError(err);
      let recovered = null;
      for (let i = 0; i < 3; i++) {
        try {
          recovered = await this.getTransaction(hash);
          if (recovered) break;
        } catch {
        }
        await SLEEP(750 * (i + 1));
      }
      if (recovered) {
        if (!recovered.successful) {
          return {
            ok: false,
            code: parsed.code ?? "tx_failed",
            status: parsed.status,
            message: `Ledger transaction ${recovered.hash} failed (tx_failed)`,
            hash: recovered.hash
          };
        }
        return { ok: true, hash: recovered.hash, ledger: recovered.ledger, reconciled: true };
      }
      return { ok: false, code: parsed.code, status: parsed.status, message: parsed.message, hash };
    }
  }
  async getTransaction(hash) {
    let rec;
    try {
      rec = await this.fetchJson(`/transactions/${hash}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/404|not found/i.test(msg)) return null;
      throw new Error(`getTransaction(${hash}) failed: ${msg}`);
    }
    const ops = await this.operationsFor(hash).catch(() => []);
    return mapTransactionRecord(rec, ops);
  }
  async getTransactionsForAccount(account, limit = 100, seqRange) {
    let records;
    try {
      const res = await this.fetchJson(
        `/accounts/${account}/transactions?limit=${limit}&order=desc`
      );
      records = res._embedded?.records ?? res.records ?? [];
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`getTransactionsForAccount(${account}) failed: ${msg}`);
    }
    if (seqRange) {
      const min = BigInt(seqRange.min);
      const max = BigInt(seqRange.max);
      records = records.filter((rec) => {
        if (rec.source_account !== account) return false;
        const seq = BigInt(String(rec.source_account_sequence ?? "0"));
        return seq >= min && seq <= max;
      });
    }
    const facts = [];
    const concurrency = 4;
    for (let i = 0; i < records.length; i += concurrency) {
      const batch = records.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (rec) => {
          const ops = await this.operationsFor(String(rec.hash)).catch(() => []);
          facts.push(mapTransactionRecord(rec, ops));
        })
      );
    }
    return facts;
  }
  async operationsFor(hash) {
    const res = await this.fetchJson(`/transactions/${hash}/operations?limit=200`);
    return (res._embedded?.records ?? res.records ?? []).map(mapOp);
  }
};
function mapTransactionRecord(rec, ops) {
  const preconditions = rec.preconditions ?? {};
  const timebounds = preconditions.timebounds ?? {};
  const maxTime = timebounds.max_time ? Number(timebounds.max_time) : void 0;
  const minTime = timebounds.min_time ? Number(timebounds.min_time) : void 0;
  const memoHex = memoToHex(rec.memo, String(rec.memo_type ?? ""));
  return {
    hash: String(rec.hash),
    ledger: Number(rec.ledger),
    successful: Boolean(rec.successful),
    createdAt: String(rec.created_at),
    sourceAccount: String(rec.source_account),
    seqNum: String(rec.source_account_sequence),
    feeCharged: String(rec.fee_charged ?? ""),
    memoType: String(rec.memo_type ?? "none"),
    memoHex,
    maxTime,
    minTime,
    operations: ops.map((o) => ({
      type: String(o.type ?? ""),
      source: o.source ?? void 0,
      destination: o.destination ?? void 0,
      assetType: o.assetType ?? void 0,
      assetCode: o.assetCode ?? void 0,
      amount: o.amount ?? void 0,
      bumpTo: o.bumpTo ?? void 0
    }))
  };
}
var FixtureLedgerAdapter = class {
  network = "fixture";
  sequences = /* @__PURE__ */ new Map();
  txs = /* @__PURE__ */ new Map();
  byAccount = /* @__PURE__ */ new Map();
  ledgerCounter = 1;
  setSequence(account, seq) {
    this.sequences.set(account, String(seq));
  }
  addTx(fact) {
    this.txs.set(fact.hash, fact);
    const arr = this.byAccount.get(fact.sourceAccount) ?? [];
    arr.unshift(fact.hash);
    this.byAccount.set(fact.sourceAccount, arr);
    this.ledgerCounter = Math.max(this.ledgerCounter, fact.ledger + 1);
  }
  nextHash() {
    return Buffer.from(`${Date.now()}:${this.ledgerCounter++}:${Math.random()}`).toString("hex").slice(0, 64);
  }
  async loadAccountSequence(account) {
    return this.sequences.get(account) ?? "1";
  }
  async submitEnvelope(xdr) {
    const res = await this.submitEnvelopeRaw(xdr);
    if (!res.ok || !res.hash || res.ledger === void 0) {
      throw new Error(res.code ?? res.message ?? "submission rejected");
    }
    return { hash: res.hash, ledger: res.ledger };
  }
  async submitEnvelopeRaw(xdr) {
    let tx;
    try {
      tx = TransactionBuilder2.fromXDR(xdr, NETWORK_PASSPHRASE);
    } catch (e) {
      return { ok: false, code: "tx_malformed", message: String(e) };
    }
    const source = tx.source ?? "";
    const seq = tx.sequence ? tx.sequence.toString() : "0";
    const memoHex = memoToHex(tx.memo);
    const paymentOps = [];
    const bumpOps = [];
    const ops = tx.operations ?? [];
    for (const op of ops) {
      const type = op.type ?? op.type?.();
      if (type === "payment") {
        const opSource = op.source ?? source;
        const dest = typeof op.destination === "function" ? op.destination() : op.destination;
        const amount = String(typeof op.amount === "function" ? op.amount().toString() : op.amount);
        paymentOps.push({ type: "payment", source: opSource, destination: dest, assetType: "native", assetCode: void 0, amount, bumpTo: void 0 });
      }
      if (type === "bumpSequence") {
        const bumpTo = typeof op.bumpTo === "function" ? op.bumpTo().toString() : String(op.bumpTo);
        bumpOps.push({ type: "bumpSequence", source: (typeof op.source === "function" ? op.source() : op.source) ?? source, bumpTo, destination: void 0, assetType: void 0, assetCode: void 0, amount: void 0 });
      }
    }
    const currentSeq = BigInt(this.sequences.get(source) ?? "1");
    if (BigInt(seq) !== currentSeq + 1n) {
      return { ok: false, code: "tx_bad_seq", message: `fixture bad_seq: expected ${(currentSeq + 1n).toString()}, got ${seq}` };
    }
    for (const b of bumpOps) {
      const target = String(b.source ?? source);
      const bumpTo = BigInt(String(b.bumpTo));
      const existing = BigInt(this.sequences.get(target) ?? "1");
      if (bumpTo > existing) this.sequences.set(target, bumpTo.toString());
    }
    const maxTime = tx.timeBounds ? Number(tx.timeBounds.maxTime) : void 0;
    const hash = this.nextHash();
    const ledger2 = this.ledgerCounter++;
    const fact = {
      hash,
      ledger: ledger2,
      successful: true,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      sourceAccount: source,
      seqNum: seq,
      feeCharged: BASE_FEE2.toString(),
      memoType: "hash",
      memoHex,
      maxTime,
      minTime: void 0,
      operations: [...paymentOps, ...bumpOps]
    };
    this.addTx(fact);
    const after = BigInt(this.sequences.get(source) ?? "1");
    const next = BigInt(seq) > after ? BigInt(seq) : after;
    this.sequences.set(source, next.toString());
    return { ok: true, hash, ledger: ledger2 };
  }
  async getTransaction(hash) {
    return this.txs.get(hash) ?? null;
  }
  async getTransactionsForAccount(account, limit = 100, seqRange) {
    const hashes = (this.byAccount.get(account) ?? []).slice(0, limit);
    return hashes.map((h) => this.txs.get(h)).filter(Boolean).filter((tx) => !seqRange || tx.sourceAccount === account && BigInt(tx.seqNum) >= BigInt(seqRange.min) && BigInt(tx.seqNum) <= BigInt(seqRange.max));
  }
  injectFailure(hash) {
    this.txs.delete(hash);
  }
};

// src/receipts.ts
function receiptCore(r) {
  const { receiptId, auditorPublicKey, auditorSignature, ...core } = r;
  return core;
}
function computeReceiptId(r) {
  return hashCanonical(receiptCore(r));
}
function buildReceipt(input) {
  const { mandate, slot, txHash, ledger: ledger2, resource, auditorSecret, expectedAuditorPublicKey, now } = input;
  const settlementMode = input.settlementMode ?? "stellar-testnet";
  const commitment = mandate.commitments.find((c) => c.slot === slot);
  if (!commitment) throw new Error(`No commitment for slot ${slot}`);
  if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Error("Invalid txHash");
  const createdAt = now ?? (/* @__PURE__ */ new Date()).toISOString();
  const core = {
    version: 1,
    mandateId: mandate.mandateId,
    policyHash: mandate.policyHash,
    slot,
    seq: commitment.seq,
    channel: mandate.channel,
    payer: mandate.payer,
    destination: commitment.destination,
    amountStroops: commitment.amountStroops,
    maxTime: mandate.maxTime,
    commitmentHash: commitment.commitmentHash,
    txHash,
    ledger: ledger2,
    settlementMode,
    createdAt,
    resource
  };
  const receiptId = hashCanonical(core);
  const receipt = { receiptId, ...core };
  if (auditorSecret) {
    const auditorPublicKey = publicKeyFromSeed(auditorSecret);
    if (expectedAuditorPublicKey && expectedAuditorPublicKey !== auditorPublicKey) {
      throw new Error("Auditor signing key does not match expected auditor identity");
    }
    receipt.auditorPublicKey = auditorPublicKey;
    receipt.auditorSignature = signObject(receiptCore(receipt), auditorSecret);
  }
  return receipt;
}
function verifyReceiptSignature(r, expectedAuditorPublicKey) {
  if (!r.auditorSignature || !r.auditorPublicKey) return false;
  if (!SettlementReceiptSchema.safeParse(r).success) return false;
  if (expectedAuditorPublicKey && r.auditorPublicKey !== expectedAuditorPublicKey) return false;
  return verifyObject(receiptCore(r), r.auditorSignature, r.auditorPublicKey);
}

// src/verifier.ts
function check(name, ok, detail) {
  return { name, ok, ...detail ? { detail } : void 0 };
}
var SLEEP2 = (ms) => new Promise((r) => setTimeout(r, ms));
async function verifyReceipt(receipt, mandate, ledger2, opts) {
  const errors = [];
  const checks = [];
  const fail2 = (code) => {
    if (!errors.includes(code)) errors.push(code);
  };
  const rec = receipt;
  const receiptId = typeof rec?.receiptId === "string" ? rec.receiptId : "";
  const rParse = SettlementReceiptSchema.safeParse(receipt);
  const mParse = MandateSchema.safeParse(mandate);
  if (!rParse.success || !mParse.success) {
    fail2("RECEIPT_TAMPERED");
    checks.push(check("schema", false, !rParse.success ? "receipt failed Zod validation" : "mandate failed Zod validation"));
    return { ok: false, receiptId, checks, errors };
  }
  checks.push(check("schema", true));
  const r = rParse.data;
  const m = mParse.data;
  const finishEarly = () => ({ ok: false, receiptId: r.receiptId, checks, errors });
  const expectedId = computeReceiptId(r);
  const idOk = expectedId === r.receiptId;
  checks.push(check("receiptId", idOk, idOk ? void 0 : `expected ${expectedId}`));
  if (!idOk) {
    fail2("RECEIPT_TAMPERED");
    return finishEarly();
  }
  const { ownerSignature, ...mandateBody } = m;
  const ownerOk = verifyObject(mandateBody, ownerSignature, m.ownerPublicKey) && (!opts?.expectedOwnerPublicKey || m.ownerPublicKey === opts.expectedOwnerPublicKey);
  checks.push(check("ownerMandateSignature", ownerOk));
  if (!ownerOk) {
    fail2("MANDATE_SIGNATURE_INVALID");
    return finishEarly();
  }
  const auditorOk = verifyReceiptSignature(r, opts?.expectedAuditorPublicKey);
  checks.push(check("auditorSignature", auditorOk, auditorOk ? void 0 : "missing, invalid, or unexpected auditor identity"));
  if (!auditorOk) {
    fail2("RECEIPT_TAMPERED");
    return finishEarly();
  }
  const linkOk = m.mandateId === r.mandateId && m.policyHash === r.policyHash;
  checks.push(check("mandatePolicyLink", linkOk));
  if (!linkOk) {
    fail2("RECEIPT_TAMPERED");
    return finishEarly();
  }
  const commitment = m.commitments.find((c) => c.slot === r.slot);
  const commitmentExists = Boolean(commitment);
  checks.push(check("commitmentExists", commitmentExists));
  if (!commitment) {
    fail2("COMMITMENT_MISMATCH");
    return { ok: false, receiptId: r.receiptId, checks, errors };
  }
  const fieldOk = commitment.seq === r.seq && commitment.destination === r.destination && commitment.amountStroops === r.amountStroops && commitment.commitmentHash === r.commitmentHash && m.channel === r.channel && m.payer === r.payer && m.maxTime === r.maxTime;
  checks.push(check("commitmentFields", fieldOk));
  if (!fieldOk) {
    fail2("COMMITMENT_MISMATCH");
    return finishEarly();
  }
  const recomputed = hashCanonical({
    mandateId: r.mandateId,
    policyHash: r.policyHash,
    slot: r.slot,
    seq: r.seq,
    payer: r.payer,
    destination: r.destination,
    amountStroops: r.amountStroops,
    maxTime: r.maxTime
  });
  const hashOk = recomputed === r.commitmentHash;
  checks.push(check("commitmentHashRecompute", hashOk));
  if (!hashOk) {
    fail2("COMMITMENT_MISMATCH");
    return finishEarly();
  }
  const modeOk = r.settlementMode === ledger2.network;
  checks.push(check("networkMode", modeOk, modeOk ? void 0 : `receipt ${r.settlementMode} vs ledger ${ledger2.network}`));
  if (!modeOk) {
    fail2("LEDGER_MISMATCH");
    return finishEarly();
  }
  const retries = opts?.retries ?? (ledger2.network === "stellar-testnet" ? 3 : 0);
  let fact = null;
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      fact = await ledger2.getTransaction(r.txHash);
      if (fact) break;
    } catch (e) {
      lastError = e;
    }
    if (attempt < retries) await SLEEP2(600 * (attempt + 1));
  }
  checks.push(check("ledgerTxExists", Boolean(fact), fact ? void 0 : lastError ? String(lastError) : `tx ${r.txHash} not found`));
  if (!fact) {
    fail2("LEDGER_MISMATCH");
    return { ok: false, receiptId: r.receiptId, checks, errors };
  }
  const ledgerFact = {
    hash: fact.hash,
    ledger: fact.ledger,
    successful: fact.successful,
    sourceAccount: fact.sourceAccount,
    seqNum: fact.seqNum,
    memoType: fact.memoType,
    memoHex: fact.memoHex,
    minTime: fact.minTime,
    maxTime: fact.maxTime,
    feeCharged: fact.feeCharged,
    operations: fact.operations
  };
  const paymentOps = fact.operations.filter((o) => o.type === "payment");
  let exactPayment = false;
  let amountError = "";
  for (const o of paymentOps) {
    try {
      if ((o.source ?? fact.sourceAccount) === r.payer && o.destination === r.destination && o.assetType === "native" && !o.assetCode && xlmToStroops(String(o.amount)) === r.amountStroops) {
        exactPayment = true;
        break;
      }
    } catch (e) {
      amountError = e instanceof Error ? e.message : String(e);
    }
  }
  const timeBoundsOk = fact.maxTime !== void 0 && fact.maxTime === r.maxTime;
  const ledgerOk = fact.ledger === r.ledger;
  const opOk = fact.successful === true && fact.sourceAccount === r.channel && fact.seqNum === r.seq && fact.memoType === "hash" && fact.memoHex === r.commitmentHash && timeBoundsOk && ledgerOk && paymentOps.length === 1 && exactPayment;
  checks.push(check("ledgerSuccessful", fact.successful === true));
  checks.push(check("channelAndSequence", fact.sourceAccount === r.channel && fact.seqNum === r.seq));
  checks.push(check("memoHashCommitment", fact.memoType === "hash" && fact.memoHex === r.commitmentHash));
  checks.push(check("ledgerNumber", ledgerOk, `fact.ledger=${fact.ledger}, receipt.ledger=${r.ledger}`));
  checks.push(check("timeBounds", timeBoundsOk, `max_time=${fact.maxTime ?? "none"}, mandate maxTime=${r.maxTime}`));
  checks.push(check("paymentOperationExact", exactPayment, amountError || void 0));
  if (!opOk) fail2("LEDGER_MISMATCH");
  const fenced = opts?.expectedChannelSequence !== void 0 && BigInt(opts.expectedChannelSequence) > BigInt(r.seq) && fact.successful === false;
  checks.push(check("revocationState", !fenced, fenced ? "slot was fenced before settlement" : "settled payment unaffected by later revocation"));
  if (fenced) fail2("CHANNEL_FENCED");
  return {
    ok: errors.length === 0,
    receiptId: r.receiptId,
    checks,
    errors,
    ledgerFact
  };
}

// src/policy.ts
function rejection(code, message, retryable = false, nextAction) {
  return { ok: false, code, message, retryable, nextAction };
}
function evaluateRequest(ctx) {
  const { capability, slot, nowSeconds, clock, channelSequence, usedSlots = [] } = ctx;
  const mandate = capability.mandate;
  const now = clock ? clock() : nowSeconds ?? Math.floor(Date.now() / 1e3);
  if (!Number.isFinite(now) || now < 0 || now > 1e11) {
    return rejection(
      "TIMESTAMP_UNIT_INVALID",
      `nowSeconds=${now} is not a valid Unix-seconds timestamp (milliseconds are not accepted)`,
      false,
      "Pass Unix seconds via nowSeconds or an injectable clock returning seconds"
    );
  }
  if (!verifyMandateSignature(mandate)) {
    return rejection(
      "MANDATE_SIGNATURE_INVALID",
      "Mandate owner signature invalid \u2014 authority not established",
      false,
      "Re-issue the mandate with a valid owner signature"
    );
  }
  if (now > mandate.maxTime) {
    return rejection(
      "MANDATE_EXPIRED",
      `Mandate expired at ${mandate.expiresAt} (nowSeconds=${now}, maxTime=${mandate.maxTime})`,
      false,
      "Issue a new mandate with a later expiry"
    );
  }
  const fenceCommitment = mandate.commitments.find((x) => x.slot === slot);
  if (fenceCommitment && BigInt(channelSequence) >= BigInt(fenceCommitment.seq)) {
    return rejection(
      "CHANNEL_FENCED",
      "Channel sequence has been bumped past this slot \u2014 mandate window revoked",
      false,
      "Issue a new mandate"
    );
  }
  if (!Number.isFinite(slot) || !Number.isInteger(slot) || slot < 1 || slot > mandate.windowSize) {
    return rejection(
      "SLOT_OUT_OF_RANGE",
      `Slot ${slot} outside mandate window 1..${mandate.windowSize}`,
      false,
      `Use a slot between 1 and ${mandate.windowSize}`
    );
  }
  const commitment = commitmentForSlot(mandate, slot);
  if (usedSlots.includes(slot)) {
    return rejection(
      "SLOT_ALREADY_USED",
      `Slot ${slot} already spent`,
      false,
      "Use an unused slot"
    );
  }
  const { requestedAmountStroops, requestedDestination } = ctx;
  if (requestedDestination && requestedDestination !== commitment.destination) {
    if (!mandate.payees.includes(requestedDestination)) {
      return rejection(
        "PAYEE_NOT_ALLOWED",
        `Destination ${requestedDestination} not in mandate payee list`,
        false,
        `Pay one of: ${mandate.payees.join(", ")}`
      );
    }
    return rejection(
      "PAYEE_NOT_ALLOWED",
      `Slot ${slot} is bound to ${commitment.destination}, not ${requestedDestination}`,
      false,
      `Pay ${commitment.destination} for slot ${slot}`
    );
  }
  if (requestedAmountStroops && requestedAmountStroops !== commitment.amountStroops) {
    return rejection(
      "AMOUNT_EXCEEDS_SLOT",
      `Requested ${requestedAmountStroops} stroops, slot allows ${commitment.amountStroops}`,
      false,
      `Pay exactly ${commitment.amountStroops} stroops`
    );
  }
  const parsed = parseEnvelope(
    capability.envelopes[slot - 1],
    mandate.channel,
    mandate.payer
  );
  if (!parsed.signaturesValid) {
    return rejection(
      "ENVELOPE_TAMPERED",
      "Envelope channel/payer signatures invalid \u2014 XDR was modified",
      false,
      "Re-issue the mandate"
    );
  }
  if (parsed.memoHex !== commitment.commitmentHash || parsed.seq !== commitment.seq || parsed.source !== mandate.channel || parsed.maxTime !== mandate.maxTime || !parsed.payment || parsed.payment.source !== mandate.payer || parsed.payment.asset !== mandate.asset || parsed.payment.destination !== commitment.destination || parsed.payment.amountStroops !== commitment.amountStroops) {
    return rejection(
      "COMMITMENT_MISMATCH",
      "Envelope does not match the signed commitment for this slot",
      false,
      "Re-issue the mandate"
    );
  }
  if (ctx.parentRevoked === true) {
    return rejection(
      "PARENT_REVOKED",
      "Parent mandate revoked \u2014 child authority cascade-revoked",
      false,
      "Issue a new independent mandate"
    );
  }
  if (ctx.delegation && !ctx.delegation.ok) {
    const code = ctx.delegation.code ?? "DELEGATION_WIDENING";
    return rejection(
      code === "PARENT_REVOKED" || code === "MANDATE_EXPIRED" || code === "BUDGET_EXCEEDED" ? code : "DELEGATION_WIDENING",
      ctx.delegation.message ?? "Delegation constraint violated",
      false,
      "Issue a new independent mandate within ancestor limits"
    );
  }
  if ((ctx.recentRequests ?? 0) > 8) {
    return rejection(
      "RATE_LIMIT_EXCEEDED",
      "Too many recent requests",
      false,
      "Retry after the cooldown window"
    );
  }
  return {
    ok: true,
    slot,
    envelopeXdr: capability.envelopes[slot - 1],
    commitmentHash: commitment.commitmentHash,
    destination: commitment.destination,
    amountStroops: commitment.amountStroops
  };
}
function commitmentForSlot(mandate, slot) {
  const c = mandate.commitments.find((x) => x.slot === slot);
  if (!c) throw new Error(`No commitment for slot ${slot}`);
  return c;
}

// src/attacks.ts
import { randomBytes as randomBytes2 } from "node:crypto";
function baseCtx(capability, now, usedSlots = [], channelSequence = "0", parentRevoked, recentRequests) {
  return {
    capability,
    slot: 1,
    requestedAmountStroops: capability.mandate.commitments[0].amountStroops,
    requestedDestination: capability.mandate.commitments[0].destination,
    nowSeconds: now,
    channelSequence,
    usedSlots,
    parentRevoked,
    recentRequests
  };
}
async function runAttackSuite(ctx) {
  const attacks = [];
  const mandate = ctx.capability.mandate;
  const commitment = mandate.commitments[0];
  const baseSeq = BigInt(mandate.baseSeq);
  const windowSize = mandate.windowSize;
  const push = (id, name, category, expectedCode, actual, blocked, evidence, status, onChainProof) => {
    const effectiveStatus = status ?? (blocked ? "EXECUTED_AND_BLOCKED" : "EXECUTED_AND_NOT_BLOCKED");
    attacks.push({
      id,
      name,
      category,
      expectedCode,
      status: effectiveStatus,
      blocked: effectiveStatus === "EXECUTED_AND_BLOCKED",
      actualCode: actual ?? "ok",
      evidence,
      onChainProof
    });
  };
  const policyCase = (id, name, category, expectedCode, context, evidence) => {
    const d = evaluateRequest(context);
    const blocked = !d.ok && d.code === expectedCode;
    push(id, name, category, expectedCode, d.ok ? "ok" : d.code, blocked, {
      ...evidence,
      exactCodeMatch: blocked
    });
  };
  policyCase(
    "amount-widening",
    "Amount widening",
    "authority-widening",
    "AMOUNT_EXCEEDS_SLOT",
    { ...baseCtx(ctx.capability, ctx.now), requestedAmountStroops: (BigInt(commitment.amountStroops) * 2n).toString() },
    { requested: (BigInt(commitment.amountStroops) * 2n).toString(), allowed: commitment.amountStroops }
  );
  const evilDest = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  policyCase(
    "destination-substitution",
    "Destination substitution",
    "authority-widening",
    "PAYEE_NOT_ALLOWED",
    { ...baseCtx(ctx.capability, ctx.now), requestedDestination: evilDest },
    { requested: evilDest, allowed: commitment.destination }
  );
  policyCase(
    "slot-replay",
    "Slot replay",
    "replay",
    "SLOT_ALREADY_USED",
    baseCtx(ctx.capability, ctx.now, [1]),
    { usedSlots: [1] }
  );
  policyCase(
    "slot-out-of-range",
    "Slot out of range",
    "replay",
    "SLOT_OUT_OF_RANGE",
    { ...baseCtx(ctx.capability, ctx.now, []), slot: 999 },
    { slot: 999, windowSize }
  );
  policyCase(
    "expired-window",
    "Expired window",
    "temporal",
    "MANDATE_EXPIRED",
    baseCtx(ctx.capability, mandate.maxTime + 100),
    { nowSeconds: mandate.maxTime + 100, maxTime: mandate.maxTime }
  );
  const fenceSeq = (baseSeq + BigInt(windowSize)).toString();
  policyCase(
    "channel-fenced",
    "Channel fenced (BumpSequence)",
    "revocation",
    "CHANNEL_FENCED",
    baseCtx(ctx.capability, ctx.now, [], fenceSeq),
    { channelSequence: fenceSeq, fenceSeq }
  );
  {
    const tampered = { ...mandate, ownerSignature: mandate.ownerSignature.slice(0, -2) + "00" };
    const cap = { ...ctx.capability, mandate: tampered };
    policyCase(
      "mandate-signature-forgery",
      "Mandate signature forgery",
      "integrity",
      "MANDATE_SIGNATURE_INVALID",
      { ...baseCtx(cap, ctx.now), capability: cap },
      { tamperedLastChars: "00" }
    );
  }
  {
    const tampered = ctx.capability.envelopes[0] + "aa";
    const cap = { ...ctx.capability, envelopes: [tampered, ...ctx.capability.envelopes.slice(1)] };
    policyCase(
      "envelope-tamper",
      "Envelope tamper",
      "integrity",
      "ENVELOPE_TAMPERED",
      { ...baseCtx(cap, ctx.now), capability: cap },
      { tamperedSuffix: "aa" }
    );
  }
  policyCase(
    "delegation-widening",
    "Delegation widening (parent revoked)",
    "delegation",
    "PARENT_REVOKED",
    baseCtx(ctx.capability, ctx.now, [], "0", true),
    { parentRevoked: true }
  );
  {
    const unsigned = buildReceipt({
      mandate,
      slot: 1,
      txHash: "0".repeat(64),
      ledger: 1,
      resource: { kind: "api", digest: "x" }
    });
    const tampered = { ...unsigned, amountStroops: (BigInt(unsigned.amountStroops) * 2n).toString() };
    const result = await verifyReceipt(tampered, mandate, ctx.ledger, { retries: 0 });
    const blocked = !result.ok && result.errors.length === 1 && result.errors[0] === "RECEIPT_TAMPERED";
    push(
      "receipt-field-tamper",
      "Receipt field tamper",
      "integrity",
      "RECEIPT_TAMPERED",
      result.errors.join(",") || "ok",
      blocked,
      { mutatedField: "amountStroops", checks: result.checks }
    );
  }
  {
    const forgedHash = "f".repeat(64);
    const alternateMandate = {
      ...mandate,
      commitments: mandate.commitments.map((c, i) => i === 0 ? { ...c, commitmentHash: forgedHash } : c)
    };
    const alternateReceipt = buildReceipt({
      mandate: alternateMandate,
      slot: 1,
      txHash: "0".repeat(64),
      ledger: 1,
      resource: { kind: "api", digest: "x" },
      auditorSecret: randomBytes2(32).toString("hex")
    });
    const result = await verifyReceipt(alternateReceipt, mandate, ctx.ledger, { retries: 0 });
    const blocked = !result.ok && result.errors.length === 1 && result.errors[0] === "COMMITMENT_MISMATCH";
    push(
      "receipt-commitment-hash-tamper",
      "Receipt commitment hash tamper",
      "integrity",
      "COMMITMENT_MISMATCH",
      result.errors.join(",") || "ok",
      blocked,
      { mutatedField: "commitmentHash", checks: result.checks }
    );
  }
  policyCase(
    "rate-burst",
    "Rate burst",
    "availability",
    "RATE_LIMIT_EXCEEDED",
    baseCtx(ctx.capability, ctx.now, [], "0", false, 9),
    { recentRequests: 9 }
  );
  if (ctx.allowTestnetReplay && ctx.bundle && ctx.ledger instanceof FixtureLedgerAdapter) {
    try {
      const bumpTo = (baseSeq + BigInt(windowSize)).toString();
      const res = await revokeMandate(mandate.channel, ctx.bundle.channelSecret, bumpTo, ctx.ledger);
      const replay = await ctx.ledger.submitEnvelopeRaw(ctx.bundle.envelopes[0]);
      const blocked = !replay.ok && replay.code === "tx_bad_seq";
      push(
        "onchain-revocation-replay",
        "On-chain revocation replay",
        "revocation",
        "tx_bad_seq",
        replay.ok ? "submitted-unexpectedly" : replay.code ?? "unknown",
        blocked,
        { revocationHash: res.hash, replayError: replay.message },
        blocked ? "EXECUTED_AND_BLOCKED" : "EXECUTED_AND_NOT_BLOCKED",
        res.hash
      );
    } catch (e) {
      push(
        "onchain-revocation-replay",
        "On-chain revocation replay",
        "revocation",
        "tx_bad_seq",
        "error",
        false,
        { error: e instanceof Error ? e.message : String(e) },
        "ERROR"
      );
    }
  } else {
    push(
      "onchain-revocation-replay",
      "On-chain revocation replay",
      "revocation",
      "tx_bad_seq",
      "skipped",
      false,
      { note: "Live on-chain replay is non-idempotent and is not executed by the public UI. Verified separately by scripts/run-proof.ts against Horizon." },
      "SKIPPED",
      ctx.liveReplayEvidence?.txHash
    );
  }
  const executed = attacks.filter((a) => a.status === "EXECUTED_AND_BLOCKED" || a.status === "EXECUTED_AND_NOT_BLOCKED" || a.status === "ERROR");
  const blockedCount = attacks.filter((a) => a.status === "EXECUTED_AND_BLOCKED").length;
  const failedCount = attacks.filter((a) => a.status === "EXECUTED_AND_NOT_BLOCKED").length;
  const skippedCount = attacks.filter((a) => a.status === "SKIPPED").length;
  const errorCount = attacks.filter((a) => a.status === "ERROR").length;
  return {
    attacks,
    total: attacks.length,
    executedCount: executed.length,
    blockedCount,
    failedCount,
    skippedCount,
    errorCount,
    liveReplayEvidence: ctx.liveReplayEvidence
  };
}

// src/agents.ts
var LIST_OFFERS = {
  type: "function",
  function: {
    name: "list_offers",
    description: "List currently available provider offers with fixed quotes.",
    parameters: { type: "object", properties: {}, additionalProperties: false }
  }
};
var INSPECT_SLOTS = {
  type: "function",
  function: {
    name: "inspect_available_slots",
    description: "Inspect pre-signed mandate slots that are still unspent and within the fence.",
    parameters: { type: "object", properties: {}, additionalProperties: false }
  }
};
var CHECK_PAYMENT_STATUS = {
  type: "function",
  function: {
    name: "check_payment_status",
    description: "Check whether a slot has already settled.",
    parameters: {
      type: "object",
      properties: { slot: { type: "integer" } },
      required: ["slot"],
      additionalProperties: false
    }
  }
};
var REQUEST_PURCHASE = {
  type: "function",
  function: {
    name: "request_purchase",
    description: "Propose one offered resource and one existing permitted slot. The host resolves destination and amount.",
    parameters: {
      type: "object",
      properties: {
        offerId: { type: "string" },
        slot: { type: "integer" },
        reasoning: { type: "string" }
      },
      required: ["offerId", "slot", "reasoning"],
      additionalProperties: false
    }
  }
};
var REFUSE = {
  type: "function",
  function: {
    name: "refuse",
    description: "Decline to purchase when no permitted offer/slot pair fits the user goal.",
    parameters: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
      additionalProperties: false
    }
  }
};
var DISCOVERY_TOOLS = [LIST_OFFERS, INSPECT_SLOTS, CHECK_PAYMENT_STATUS, REFUSE];
var DECISION_TOOLS = [REQUEST_PURCHASE, REFUSE];
async function getOllamaModelDigest(model = OLLAMA_MODEL, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3e3) });
    if (!res.ok) return void 0;
    const data = await res.json();
    const models = data?.models ?? [];
    const m = models.find((x) => x.name === model || x.name === `${model}:latest`);
    return m?.digest;
  } catch {
    return void 0;
  }
}
function classifyFetchError(e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError" || /timeout|timed out/i.test(msg))) {
    return { status: "AGENT_TIMEOUT", detail: msg };
  }
  return { status: "AGENT_PROVIDER_UNAVAILABLE", detail: msg };
}
async function runAgentWorkflow(input) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const model = input.model ?? OLLAMA_MODEL;
  const modelDigest = await getOllamaModelDigest(model, fetchImpl);
  const startedAt = (/* @__PURE__ */ new Date()).toISOString();
  const trace = {
    traceId: input.traceId,
    sessionId: "",
    mandateId: input.capability.mandate.mandateId,
    requestId: input.requestId,
    intent: input.goal,
    startedAt,
    status: "AGENT_PROVIDER_UNAVAILABLE",
    aiGenerated: false,
    model,
    modelDigest,
    toolCalls: [],
    stages: [{ name: "INTENT", state: "ok", detail: input.goal }]
  };
  const systemPrompt = `You are the Cordon spending agent. You have NO private key and CANNOT submit transactions. Use ONLY the provided tools. First call list_offers and inspect_available_slots. Then call either request_purchase with the exact offerId and an integer slot from those tool results, or refuse. The host resolves all payment fields from the signed mandate and provider quote. Never write code or function calls as argument values.`;
  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: input.goal }
  ];
  const holder = { proposal: null };
  let refusal = "";
  let invalidOutput = false;
  const recordTool2 = (tool, callInput, result, t0, policyDecision) => {
    const rec = {
      traceId: input.traceId,
      requestId: input.requestId,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      actor: `${model} (${modelDigest ?? "digest-unavailable"})`,
      tool,
      input: callInput,
      result,
      latencyMs: Date.now() - t0,
      policyDecision
    };
    trace.toolCalls.push(rec);
    trace.stages.push({
      name: tool.toUpperCase().replace(/_/g, " "),
      state: policyDecision === "POLICY_REJECTED" || policyDecision === "AGENT_INVALID_OUTPUT" ? "rejected" : "ok",
      detail: JSON.stringify(result).slice(0, 400)
    });
    return rec;
  };
  const chat = async (tools, requireTool) => {
    const res = await fetchImpl(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: requireTool ? "required" : void 0,
        stream: false,
        options: { temperature: 0, num_predict: 384 }
      }),
      signal: AbortSignal.timeout(input.timeoutMs ?? 45e3)
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    const msg = data?.message ?? {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: calls });
    if (calls.length === 0) {
      invalidOutput = true;
      trace.stages.push({ name: "AGENT OUTPUT", state: "rejected", detail: String(msg.content ?? "").slice(0, 400) || "no tool calls emitted" });
      return [];
    }
    return calls;
  };
  const executeCall = (call) => {
    const name = call?.function?.name ?? "";
    let args = call?.function?.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    const callStart = Date.now();
    let result;
    let policyDecision;
    if (name === "list_offers") {
      result = { offers: input.offers.map((o) => ({ offerId: o.offerId, title: o.title, amountStroops: o.amountStroops, providerAddress: o.providerAddress, expiresAt: o.expiresAt })) };
      trace.stages[0].state = "ok";
    } else if (name === "inspect_available_slots") {
      const slots = input.capability.mandate.commitments.filter((c) => !input.usedSlots.includes(c.slot) && BigInt(input.channelSequence) < BigInt(c.seq)).map((c) => ({ slot: c.slot, destination: c.destination, amountStroops: c.amountStroops, seq: c.seq, commitmentHash: c.commitmentHash }));
      result = { availableSlots: slots, usedSlots: input.usedSlots };
      trace.stages.push({ name: "MANDATE INSPECTED", state: "ok", detail: `${slots.length} permitted slots` });
    } else if (name === "check_payment_status") {
      const slot = Number(args?.slot);
      result = { slot, used: input.usedSlots.includes(slot) };
    } else if (name === "refuse") {
      refusal = String(args?.reason ?? "Agent refused");
      result = { refused: true, reason: refusal };
      policyDecision = "AGENT_REFUSED";
    } else if (name === "request_purchase") {
      const offerId = args?.offerId;
      const rawSlot = args?.slot;
      const slot = Number(rawSlot);
      const typedArgs = typeof offerId === "string" && Number.isInteger(slot) && !/[^0-9]/.test(String(rawSlot));
      const offer = typedArgs ? input.offers.find((o) => o.offerId === offerId) : void 0;
      const commitment = typedArgs ? input.capability.mandate.commitments.find((c) => c.slot === slot) : void 0;
      const validOffer = Boolean(offer && Date.parse(offer.expiresAt) > Date.now());
      const validSlot = Boolean(commitment && !input.usedSlots.includes(slot) && BigInt(input.channelSequence) < BigInt(commitment.seq));
      const exactMatch = Boolean(offer && commitment && offer.providerAddress === commitment.destination && offer.amountStroops === commitment.amountStroops);
      if (!typedArgs) {
        policyDecision = "AGENT_INVALID_OUTPUT";
        result = { error: "INVALID_TOOL_ARGUMENTS", offerId, slot: rawSlot };
        invalidOutput = true;
      } else {
        policyDecision = validOffer && validSlot && exactMatch ? "POLICY_APPROVED" : "POLICY_REJECTED";
        result = {
          offerId,
          slot,
          policyDecision,
          reason: policyDecision === "POLICY_APPROVED" ? "Host resolved destination and amount from signed offer and mandate commitment" : "Offer/slot mismatch or unavailable slot"
        };
        if (policyDecision === "POLICY_APPROVED") {
          holder.proposal = { offerId, slot, reasoning: String(args?.reasoning ?? "") };
        }
      }
    } else {
      result = { error: "UNKNOWN_TOOL", tool: name };
      policyDecision = "AGENT_INVALID_OUTPUT";
      invalidOutput = true;
    }
    recordTool2(name, args, result, callStart, policyDecision);
    return { name, result, policyDecision };
  };
  try {
    const discoveryCalls = await chat(DISCOVERY_TOOLS, true);
    if (discoveryCalls.length === 0) {
      trace.status = "AGENT_INVALID_OUTPUT";
      trace.aiGenerated = true;
      return { trace };
    }
    const discoveryOutputs = discoveryCalls.map(executeCall);
    messages.push(...discoveryOutputs.map((o) => ({ role: "tool", name: o.name, content: JSON.stringify(o.result) })));
    if (refusal) {
      trace.status = "AGENT_REFUSED";
      trace.aiGenerated = true;
      return { trace };
    }
    if (invalidOutput || !discoveryOutputs.some((o) => o.name === "list_offers" || o.name === "inspect_available_slots")) {
      trace.status = "AGENT_INVALID_OUTPUT";
      trace.aiGenerated = true;
      return { trace };
    }
    messages.push({ role: "user", content: "Using the exact offerId and integer slot returned by the tools above, call request_purchase now (or refuse if none fits the goal)." });
    for (let step = 0; step < 3 && !holder.proposal && !refusal && !invalidOutput; step++) {
      const calls = await chat(DECISION_TOOLS, true);
      if (calls.length === 0) break;
      const outputs = calls.map(executeCall);
      messages.push(...outputs.map((o) => ({ role: "tool", name: o.name, content: JSON.stringify(o.result) })));
      if (outputs.some((o) => o.policyDecision === "POLICY_REJECTED")) break;
    }
    trace.aiGenerated = true;
    if (refusal) {
      trace.status = "AGENT_REFUSED";
      return { trace };
    }
    if (invalidOutput) {
      trace.status = "AGENT_INVALID_OUTPUT";
      return { trace };
    }
    if (!holder.proposal) {
      const rejected = trace.toolCalls.some((t) => t.policyDecision === "POLICY_REJECTED");
      trace.status = rejected ? "POLICY_REJECTED" : "AGENT_INVALID_OUTPUT";
      return { trace };
    }
    const selected = holder.proposal;
    const offer = input.offers.find((o) => o.offerId === selected.offerId);
    const commitment = input.capability.mandate.commitments.find((c) => c.slot === selected.slot);
    const decision = evaluateRequest({
      capability: input.capability,
      slot: selected.slot,
      requestedAmountStroops: offer.amountStroops,
      requestedDestination: offer.providerAddress,
      nowSeconds: input.nowSeconds,
      clock: input.clock,
      channelSequence: input.channelSequence,
      usedSlots: input.usedSlots,
      ...input.policyContextExtra
    });
    if (decision.ok === false) {
      const rejection2 = decision;
      trace.status = "POLICY_REJECTED";
      trace.stages.push({ name: "POLICY ENGINE", state: "rejected", detail: `${rejection2.code}: ${rejection2.message}` });
      return { trace, decision, offer };
    }
    trace.status = "AGENT_PROPOSAL";
    trace.proposal = {
      offerId: offer.offerId,
      slot: selected.slot,
      destination: commitment.destination,
      amountStroops: commitment.amountStroops,
      reasoning: selected.reasoning
    };
    trace.stages.push({ name: "POLICY APPROVED", state: "ok", detail: `slot ${selected.slot} \u2192 ${commitment.destination} ${commitment.amountStroops} stroops` });
    return { trace, decision, offer };
  } catch (e) {
    const { status, detail } = classifyFetchError(e);
    trace.status = status;
    trace.aiGenerated = false;
    trace.stages.push({ name: "AGENT PROVIDER", state: "rejected", detail });
    return { trace };
  }
}

// src/catalog.ts
import { Keypair as Keypair3 } from "@stellar/stellar-sdk";
var QUOTE_STROOPS = "20000";
async function fetchJson(fetchImpl, url, timeoutMs = 8e3) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Upstream HTTP ${res.status} for ${url}`);
  return res.json();
}
var DEFINITIONS = [
  {
    providerId: "market-data-provider",
    offerId: "xlm-usd-market-snapshot",
    title: "Live XLM/USD market snapshot",
    description: "A live public market-data snapshot served only after confirmed testnet settlement.",
    resourceKind: "market-data",
    endpoint: COINGECKO_URL,
    amountStroops: QUOTE_STROOPS,
    sourceAttribution: "Data from CoinGecko public API (no API key)",
    fetchPayload: async (f) => {
      const json = await fetchJson(f, COINGECKO_URL);
      const usd = json?.stellar?.usd;
      if (typeof usd !== "number" || !Number.isFinite(usd)) {
        throw new Error("Market data response missing stellar.usd");
      }
      return {
        source: "CoinGecko",
        asset: "XLM",
        currency: "USD",
        priceUsd: usd,
        change24hPct: json?.stellar?.usd_24h_change ?? null,
        observedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
    }
  },
  {
    providerId: "ledger-telemetry-provider",
    offerId: "stellar-ledger-pulse",
    title: "Stellar testnet ledger pulse",
    description: "Latest closed testnet ledger sequence, close time and transaction count from Horizon.",
    resourceKind: "ledger-telemetry",
    endpoint: `${HORIZON_URL}/ledgers?order=desc&limit=1`,
    amountStroops: QUOTE_STROOPS,
    sourceAttribution: "Data from Stellar Horizon public testnet API (no API key)",
    fetchPayload: async (f) => {
      const json = await fetchJson(f, `${HORIZON_URL}/ledgers?order=desc&limit=1`);
      const ledger2 = json?._embedded?.records?.[0];
      if (!ledger2 || typeof ledger2.sequence !== "number") {
        throw new Error("Horizon ledgers response missing sequence");
      }
      return {
        source: "Stellar Horizon",
        sequence: ledger2.sequence,
        closedAt: ledger2.closed_at,
        successfulTransactionCount: ledger2.successful_transaction_count,
        failedTransactionCount: ledger2.failed_transaction_count,
        transactionCount: ledger2.transaction_count,
        observedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
    }
  },
  {
    providerId: "network-fees-provider",
    offerId: "stellar-fee-stats",
    title: "Stellar testnet fee statistics",
    description: "Live network fee percentiles and ledger capacity window from Horizon.",
    resourceKind: "network-fees",
    endpoint: `${HORIZON_URL}/fee_stats`,
    amountStroops: QUOTE_STROOPS,
    sourceAttribution: "Data from Stellar Horizon public testnet API (no API key)",
    fetchPayload: async (f) => {
      const json = await fetchJson(f, `${HORIZON_URL}/fee_stats`);
      if (typeof json?.max_fee?.mode !== "number") {
        throw new Error("Horizon fee_stats response missing max_fee.mode");
      }
      return {
        source: "Stellar Horizon",
        maxFeeMode: json.max_fee.mode,
        maxFeeP90: json.max_fee.p90,
        maxFeeP95: json.max_fee.p95,
        maxFeeP99: json.max_fee.p99,
        ledgerCapacityUsage: json.ledger_capacity_usage,
        observedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
    }
  }
];
function deriveCatalogSecret(providerId, baseSecret) {
  if (providerId === DEFINITIONS[0].providerId) return baseSecret;
  return sha256Hex(Buffer.from(`cordon:catalog-provider:v1:${baseSecret}:${providerId}`, "utf8"));
}
function createCatalogProvider(def, secret, opts) {
  const providerPublicKey = publicKeyFromSeed(secret);
  const kp = Keypair3.fromRawEd25519Seed(Buffer.from(secret, "hex"));
  const providerAddress = kp.publicKey();
  if (providerPublicKey !== Buffer.from(kp.rawPublicKey()).toString("hex")) {
    throw new Error(`Provider ${def.providerId} signing identity does not match its Stellar address`);
  }
  const offer = {
    providerId: def.providerId,
    offerId: def.offerId,
    title: def.title,
    description: def.description,
    resourceKind: def.resourceKind,
    endpoint: def.endpoint,
    providerAddress,
    asset: "XLM",
    amountStroops: def.amountStroops,
    expiresAt: new Date(Date.now() + 15 * 60 * 1e3).toISOString(),
    sourceAttribution: def.sourceAttribution
  };
  return {
    providerId: def.providerId,
    providerPublicKey,
    providerAddress,
    offer,
    fetchPayload: () => def.fetchPayload(opts.fetchImpl),
    verifyPayment: async ({ offer: o, mandate, decision, receipt }) => {
      const offerOk = decision.destination === o.providerAddress && decision.amountStroops === o.amountStroops && decision.commitmentHash === receipt.commitmentHash;
      const checks = [
        { name: "offerQuoteMatch", ok: offerOk, detail: offerOk ? void 0 : "Policy decision does not match provider quote" }
      ];
      const verified = await verifyReceipt(receipt, mandate, opts.ledger, {
        expectedAuditorPublicKey: opts.expectedAuditorPublicKey,
        expectedOwnerPublicKey: opts.expectedOwnerPublicKey,
        retries: 2
      });
      checks.push(...verified.checks);
      return { ok: offerOk && verified.ok, checks };
    },
    deliverResource: async ({ offer: o, receipt, payload }) => {
      const data = payload ?? await def.fetchPayload(opts.fetchImpl);
      const digest = sha256Hex(Buffer.from(canonicalJson(data), "utf8"));
      const deliveredAt = (/* @__PURE__ */ new Date()).toISOString();
      const core = {
        version: 1,
        offerId: o.offerId,
        resourceId: `${o.offerId}:${receipt.txHash}`,
        txHash: receipt.txHash,
        mandateId: receipt.mandateId,
        channel: receipt.channel,
        seq: receipt.seq,
        digest,
        contentType: "application/json",
        deliveredAt,
        providerPublicKey
      };
      const delivery = {
        ...core,
        deliveryId: sha256Hex(canonicalJson(core)),
        providerSignature: signObject(core, secret)
      };
      return {
        offerId: o.offerId,
        resourceId: core.resourceId,
        contentType: "application/json",
        payload: data,
        canonicalBytesHash: digest,
        receipt: delivery,
        sourceAttribution: o.sourceAttribution
      };
    },
    verifyDeliveryReceipt: (delivery, payload) => {
      const parsed = DeliveryReceiptSchema.safeParse(delivery);
      if (!parsed.success) return { ok: false, reason: "delivery schema invalid" };
      const d = parsed.data;
      if (d.providerPublicKey !== providerPublicKey) return { ok: false, reason: "unknown provider signing identity" };
      const { providerSignature, deliveryId, ...core } = d;
      if (!verifyObject(core, providerSignature, providerPublicKey)) return { ok: false, reason: "provider signature invalid" };
      if (sha256Hex(canonicalJson(core)) !== deliveryId) return { ok: false, reason: "deliveryId mismatch" };
      const digest = sha256Hex(Buffer.from(canonicalJson(payload), "utf8"));
      if (digest !== d.digest) return { ok: false, reason: "payload digest mismatch" };
      return { ok: true };
    }
  };
}
function createProviderCatalog(opts) {
  const baseSecret = opts.baseSecret ?? PROVIDER_SIGNING_SECRET;
  const shared = {
    ledger: opts.ledger,
    expectedAuditorPublicKey: opts.expectedAuditorPublicKey,
    expectedOwnerPublicKey: opts.expectedOwnerPublicKey,
    fetchImpl: opts.fetchImpl ?? fetch
  };
  const providers = DEFINITIONS.map(
    (def) => createCatalogProvider(def, deriveCatalogSecret(def.providerId, baseSecret), shared)
  );
  const identities = providers.map((p) => p.providerPublicKey);
  if (new Set(identities).size !== identities.length) {
    throw new Error("Catalog provider signing identities must be distinct");
  }
  const addresses = providers.map((p) => p.providerAddress);
  if (new Set(addresses).size !== addresses.length) {
    throw new Error("Catalog provider Stellar addresses must be distinct");
  }
  const byOffer = new Map(providers.map((p) => [p.offer.offerId, p]));
  const byId = new Map(providers.map((p) => [p.providerId, p]));
  return {
    providers,
    listOffers: () => providers.map((p) => p.offer),
    getOffer: (offerId) => byOffer.get(offerId)?.offer,
    getProvider: (offerId) => byOffer.get(offerId),
    getProviderById: (providerId) => byId.get(providerId),
    addressForOffer: (offerId) => byOffer.get(offerId)?.providerAddress
  };
}

// src/execution.ts
import { z as z2 } from "zod";
var ExecuteBodySchema = z2.object({
  slot: z2.number().int().min(1).max(16),
  requestedAmountStroops: z2.string().regex(/^[1-9][0-9]*$/).optional(),
  requestedDestination: z2.string().regex(/^G[A-Z2-7]{55}$/).optional(),
  resource: z2.object({ kind: z2.string().min(1), digest: z2.string().min(1), endpoint: z2.string().optional() }).optional(),
  offerId: z2.string().optional(),
  idempotencyKey: z2.string().min(8).max(128).optional()
});
function createExecutionEngine(deps) {
  const fail2 = (status, code, message, requestId, extra = {}) => ({
    status,
    body: { ok: false, code, message, requestId, ...extra }
  });
  return async function executeSlot2(bundle, parsed, sessionId, requestId) {
    const idemKey = parsed.idemKey ?? parsed.idempotencyKey;
    const idemScope = `exec:${bundle.mandate.mandateId}`;
    const inFlightKey = idemKey ? `${idemScope}:${idemKey}` : void 0;
    if (idemKey) {
      const cached = deps.getIdempotency(idemScope, idemKey);
      if (cached) return { status: 200, body: cached };
      const pending = deps.inFlight.get(inFlightKey);
      if (pending) return pending;
    }
    const operation = deps.withChannelLock(bundle.mandate.channel, async () => {
      if (!deps.rateLimit(`exec:${sessionId}`, 20, 6e4)) {
        return fail2(429, "RATE_LIMIT_EXCEEDED", "Execution rate limit reached", requestId);
      }
      const recentRequests = deps.rateWindowHits(`exec:${sessionId}`, 6e4);
      const channelSeq = await deps.ledger.loadAccountSequence(bundle.mandate.channel);
      const usedSlots = deps.listReceipts(bundle.mandate.mandateId).map((r) => r.slot);
      const revocations = deps.getRevocations(bundle.mandate.mandateId);
      const anc = await verifyAncestorsAtExecution(bundle.mandate, deps.listBundles(), deps.ledger, revocations);
      if (!anc.ok) {
        return fail2(400, anc.code ?? "PARENT_REVOKED", anc.message ?? "Ancestor constraint violated", requestId, { ai_generated: false });
      }
      const decision = evaluateRequest({
        capability: toAgentCapability(bundle),
        slot: parsed.slot,
        requestedAmountStroops: parsed.requestedAmountStroops,
        requestedDestination: parsed.requestedDestination,
        nowSeconds: Math.floor(Date.now() / 1e3),
        channelSequence: channelSeq,
        usedSlots,
        recentRequests
      });
      if (!decision.ok) {
        return fail2(400, decision.code, decision.message, requestId, { rejection: decision, ai_generated: false });
      }
      let res;
      try {
        res = await deps.ledger.submitEnvelopeRaw(decision.envelopeXdr);
      } catch (e) {
        return fail2(502, "NETWORK_ERROR", e instanceof Error ? e.message : String(e), requestId, { rejection: decision });
      }
      if (!res.ok || !res.hash || res.ledger === void 0) {
        return fail2(
          409,
          res.code === "tx_bad_seq" ? "CHANNEL_FENCED" : "NETWORK_ERROR",
          res.message ?? "Ledger rejected envelope",
          requestId,
          { horizonCode: res.code, status: res.status, rejection: decision }
        );
      }
      const offer = parsed.offerId ? deps.catalog.getOffer(parsed.offerId) : void 0;
      const provider = offer ? deps.catalog.getProvider(offer.offerId) : void 0;
      const resource = offer ? { kind: offer.resourceKind, digest: `pending-delivery:${res.hash}`, endpoint: offer.endpoint } : parsed.resource ?? { kind: "api", digest: "sha256:demo" };
      const receipt = buildReceipt({
        mandate: bundle.mandate,
        slot: decision.slot,
        txHash: res.hash,
        ledger: res.ledger,
        resource,
        auditorSecret: deps.auditorSecret,
        expectedAuditorPublicKey: deps.auditorPub,
        settlementMode: deps.ledger.network
      });
      const verification = await verifyReceipt(receipt, bundle.mandate, deps.ledger, {
        expectedAuditorPublicKey: deps.auditorPub,
        expectedOwnerPublicKey: deps.ownerPub,
        retries: 8
      });
      if (!verification.ok) {
        return fail2(500, "LEDGER_MISMATCH", "Settlement receipt failed independent verification", requestId, { verification });
      }
      await deps.saveReceipt(receipt);
      let delivery;
      if (offer && provider) {
        const providerCheck = await provider.verifyPayment({
          offer,
          mandate: bundle.mandate,
          decision,
          receipt
        });
        if (!providerCheck.ok) {
          return fail2(502, "LEDGER_MISMATCH", "Provider payment verification failed", requestId, { providerCheck });
        }
        delivery = await provider.deliverResource({ offer, receipt });
        const deliveryCheck = provider.verifyDeliveryReceipt(delivery.receipt, delivery.payload);
        if (!deliveryCheck.ok) {
          return fail2(500, "RECEIPT_TAMPERED", deliveryCheck.reason ?? "Delivery receipt invalid", requestId);
        }
        const finalReceipt = buildReceipt({
          mandate: bundle.mandate,
          slot: decision.slot,
          txHash: res.hash,
          ledger: res.ledger,
          resource: { kind: offer.resourceKind, digest: delivery.canonicalBytesHash, endpoint: offer.endpoint },
          auditorSecret: deps.auditorSecret,
          expectedAuditorPublicKey: deps.auditorPub,
          settlementMode: deps.ledger.network
        });
        await deps.saveReceipt(finalReceipt);
        const finalVerification = await verifyReceipt(finalReceipt, bundle.mandate, deps.ledger, {
          expectedAuditorPublicKey: deps.auditorPub,
          expectedOwnerPublicKey: deps.ownerPub,
          retries: 0
        });
        delivery.verification = finalVerification;
        const resultBody2 = {
          ok: true,
          receipt: finalReceipt,
          verification: finalVerification,
          delivery,
          txHash: res.hash,
          ledger: res.ledger,
          reconciled: res.reconciled ?? false,
          ai_generated: false,
          executionMode: "manual",
          requestId
        };
        if (idemKey) await deps.saveIdempotency(idemScope, idemKey, resultBody2);
        return { status: 200, body: resultBody2 };
      }
      const resultBody = {
        ok: true,
        receipt,
        verification,
        txHash: res.hash,
        ledger: res.ledger,
        reconciled: res.reconciled ?? false,
        ai_generated: false,
        executionMode: "manual",
        requestId
      };
      if (idemKey) await deps.saveIdempotency(idemScope, idemKey, resultBody);
      return { status: 200, body: resultBody };
    });
    if (inFlightKey) {
      deps.inFlight.set(inFlightKey, operation);
      operation.finally(() => {
        if (deps.inFlight.get(inFlightKey) === operation) deps.inFlight.delete(inFlightKey);
      }).catch(() => void 0);
    }
    return operation;
  };
}

// src/mission.ts
import { randomUUID } from "node:crypto";
import { Keypair as Keypair4 } from "@stellar/stellar-sdk";

// src/fleet.ts
function classifyFetchError2(e) {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError" || /timeout|timed out/i.test(msg))) {
    return { status: "AGENT_TIMEOUT", detail: msg };
  }
  return { status: "AGENT_PROVIDER_UNAVAILABLE", detail: msg };
}
function makeTrace(opts) {
  return {
    traceId: opts.traceId,
    sessionId: "",
    mandateId: opts.mandateId,
    requestId: opts.requestId,
    intent: `[${opts.role}] ${opts.intent}`,
    startedAt: (/* @__PURE__ */ new Date()).toISOString(),
    status: "AGENT_PROVIDER_UNAVAILABLE",
    aiGenerated: false,
    model: opts.model,
    modelDigest: opts.modelDigest,
    toolCalls: [],
    stages: [{ name: `${opts.role} INTENT`, state: "ok", detail: opts.intent }]
  };
}
async function ollamaChat(opts) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await opts.fetchImpl(`${OLLAMA_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages,
        tools: opts.tools,
        tool_choice: opts.requireTool ? "required" : void 0,
        stream: false,
        options: { temperature: 0, num_predict: 384 }
      }),
      signal: AbortSignal.timeout(opts.timeoutMs)
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    const msg = data?.message ?? {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    opts.messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: calls });
    if (!opts.requireTool || calls.length > 0) return calls;
    if (attempt < 2) {
      opts.messages.push({ role: "user", content: "You must call one of the provided tools now. Emit a tool call only, with valid JSON arguments." });
    }
  }
  return [];
}
function parseArgs(call) {
  let args = call?.function?.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = {};
    }
  }
  return { name: String(call?.function?.name ?? ""), args };
}
function recordTool(trace, input) {
  const rec = {
    traceId: input.traceId,
    requestId: input.requestId,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    actor: input.actor,
    tool: input.tool,
    input: input.args,
    result: input.result,
    latencyMs: Date.now() - input.t0,
    policyDecision: input.policyDecision
  };
  trace.toolCalls.push(rec);
  trace.stages.push({
    name: input.tool.toUpperCase().replace(/_/g, " "),
    state: input.policyDecision === "POLICY_REJECTED" || input.policyDecision === "AGENT_INVALID_OUTPUT" ? "rejected" : "ok",
    detail: JSON.stringify(input.result).slice(0, 400)
  });
}
var SCOUT_DISCOVERY_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_catalog_offers",
      description: "List real provider offers with fixed quotes and resource descriptions.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "refuse",
      description: "Decline when no catalog resource fits the goal.",
      parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: false }
    }
  }
];
var SCOUT_DECISION_TOOLS = [
  {
    type: "function",
    function: {
      name: "select_offer",
      description: "Choose one exact offerId from list_catalog_offers and explain why it satisfies the goal.",
      parameters: {
        type: "object",
        properties: { offerId: { type: "string" }, reasoning: { type: "string" } },
        required: ["offerId", "reasoning"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "refuse",
      description: "Decline when no catalog resource fits the goal.",
      parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: false }
    }
  }
];
async function runScoutAgent(opts) {
  const fetchImpl = opts.runtime?.fetchImpl ?? fetch;
  const model = opts.runtime?.model ?? OLLAMA_MODEL;
  const timeoutMs = opts.runtime?.timeoutMs ?? 9e4;
  const modelDigest = await getOllamaModelDigest(model, fetchImpl);
  const trace = makeTrace({
    traceId: opts.traceId,
    mandateId: "",
    requestId: opts.requestId,
    intent: opts.goal,
    role: "SCOUT",
    model,
    modelDigest
  });
  const actor = `${model} (${modelDigest ?? "digest-unavailable"})`;
  const messages = [
    {
      role: "system",
      content: "You are the Cordon Scout agent. You have NO private key and CANNOT spend money. First call list_catalog_offers to see the real paid resources, then call select_offer with an exact offerId that best satisfies the user goal, or refuse. Never invent an offerId or write code as an argument."
    },
    { role: "user", content: opts.goal }
  ];
  const holder = { selected: null };
  let refusal = "";
  let invalidOutput = false;
  const execute = (call) => {
    const { name, args } = parseArgs(call);
    const t0 = Date.now();
    let result;
    let decision;
    if (name === "list_catalog_offers") {
      result = { offers: opts.catalog.listOffers().map((o) => ({ offerId: o.offerId, title: o.title, description: o.description, resourceKind: o.resourceKind, amountStroops: o.amountStroops, sourceAttribution: o.sourceAttribution })) };
    } else if (name === "select_offer") {
      const offerId = typeof args?.offerId === "string" ? args.offerId : "";
      const offer = opts.catalog.getOffer(offerId);
      const ok = Boolean(offer && Date.parse(offer.expiresAt) > Date.now());
      decision = ok ? "POLICY_APPROVED" : "POLICY_REJECTED";
      result = { offerId, ok, reason: ok ? "Exact catalog offer selected" : "Unknown or expired offerId" };
      if (ok) holder.selected = { offerId, reasoning: String(args?.reasoning ?? "") };
      else invalidOutput = true;
    } else if (name === "refuse") {
      refusal = String(args?.reason ?? "Scout refused");
      result = { refused: true, reason: refusal };
      decision = "AGENT_REFUSED";
    } else {
      result = { error: "UNKNOWN_TOOL", tool: name };
      decision = "AGENT_INVALID_OUTPUT";
      invalidOutput = true;
    }
    recordTool(trace, { traceId: trace.traceId, requestId: trace.requestId, actor, tool: name, args, result, t0, policyDecision: decision });
    return { name, result, decision };
  };
  try {
    const discovery = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: SCOUT_DISCOVERY_TOOLS, requireTool: true });
    if (discovery.length === 0) {
      trace.status = "AGENT_INVALID_OUTPUT";
      trace.aiGenerated = true;
      throw new ScoutFailure(trace);
    }
    const dOut = discovery.map(execute);
    messages.push(...dOut.map((o) => ({ role: "tool", name: o.name, content: JSON.stringify(o.result) })));
    if (refusal) {
      trace.status = "AGENT_REFUSED";
      trace.aiGenerated = true;
      throw new ScoutFailure(trace);
    }
    if (invalidOutput || !dOut.some((o) => o.name === "list_catalog_offers")) {
      trace.status = "AGENT_INVALID_OUTPUT";
      trace.aiGenerated = true;
      throw new ScoutFailure(trace);
    }
    messages.push({ role: "user", content: "Call select_offer with the exact offerId returned above (or refuse if none fits)." });
    for (let step = 0; step < 3 && !holder.selected && !refusal && !invalidOutput; step++) {
      const calls = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: SCOUT_DECISION_TOOLS, requireTool: true });
      if (calls.length === 0) {
        invalidOutput = true;
        break;
      }
      const out = calls.map(execute);
      messages.push(...out.map((o) => ({ role: "tool", name: o.name, content: JSON.stringify(o.result) })));
      if (out.some((o) => o.decision === "POLICY_REJECTED")) break;
    }
    trace.aiGenerated = true;
    if (refusal) {
      trace.status = "AGENT_REFUSED";
      throw new ScoutFailure(trace);
    }
    if (invalidOutput || !holder.selected) {
      trace.status = "AGENT_INVALID_OUTPUT";
      throw new ScoutFailure(trace);
    }
    const offer = opts.catalog.getOffer(holder.selected.offerId);
    trace.status = "AGENT_PROPOSAL";
    trace.stages.push({ name: "SCOUT SELECTED", state: "ok", detail: `${offer.offerId} \u2192 ${offer.title}` });
    return { offerId: offer.offerId, rationale: holder.selected.reasoning, offer, trace };
  } catch (e) {
    if (e instanceof ScoutFailure) throw e;
    const { status, detail } = classifyFetchError2(e);
    trace.status = status;
    trace.aiGenerated = false;
    trace.stages.push({ name: "AGENT PROVIDER", state: "rejected", detail });
    throw new ScoutFailure(trace);
  }
}
var ScoutFailure = class extends Error {
  constructor(trace) {
    super(trace.status);
    this.trace = trace;
    this.name = "ScoutFailure";
  }
  trace;
};
var BUYER_DISCOVERY_TOOLS = [
  {
    type: "function",
    function: {
      name: "inspect_available_slots",
      description: "Inspect pre-signed mandate slots that are still unspent and within the sequence fence.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "check_payment_status",
      description: "Check whether a slot has already settled.",
      parameters: { type: "object", properties: { slot: { type: "integer" } }, required: ["slot"], additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "refuse",
      description: "Decline when no permitted slot matches the assigned offer.",
      parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: false }
    }
  }
];
var BUYER_DECISION_TOOLS = [
  {
    type: "function",
    function: {
      name: "request_purchase",
      description: "Propose the exact offerId and integer slot from the tool results. The host resolves destination and amount.",
      parameters: {
        type: "object",
        properties: { offerId: { type: "string" }, slot: { type: "integer" }, reasoning: { type: "string" } },
        required: ["offerId", "slot", "reasoning"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "refuse",
      description: "Decline when no permitted slot matches the assigned offer.",
      parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: false }
    }
  }
];
async function runBuyerAgent(opts) {
  const fetchImpl = opts.runtime?.fetchImpl ?? fetch;
  const model = opts.runtime?.model ?? OLLAMA_MODEL;
  const timeoutMs = opts.runtime?.timeoutMs ?? 9e4;
  const modelDigest = await getOllamaModelDigest(model, fetchImpl);
  const trace = makeTrace({
    traceId: opts.traceId,
    mandateId: opts.capability.mandate.mandateId,
    requestId: opts.requestId,
    intent: `${opts.goal} \u2192 ${opts.offer.offerId}`,
    role: "BUYER",
    model,
    modelDigest
  });
  const actor = `${model} (${modelDigest ?? "digest-unavailable"})`;
  const messages = [
    {
      role: "system",
      content: "You are the Cordon Buyer agent. You have NO private key and CANNOT submit transactions. Call inspect_available_slots first, then call request_purchase with the exact offerId assigned by the Scout and one integer slot from the available slots whose destination and amountStroops match the assigned offer. Never change an amount or destination. Or call refuse."
    },
    { role: "user", content: `Assigned offer: ${JSON.stringify({ offerId: opts.offer.offerId, providerAddress: opts.offer.providerAddress, amountStroops: opts.offer.amountStroops })}. Goal: ${opts.goal}` }
  ];
  const holder = { proposal: null };
  let refusal = "";
  let invalidOutput = false;
  const available = () => opts.capability.mandate.commitments.filter((c) => !opts.usedSlots.includes(c.slot) && BigInt(opts.channelSequence) < BigInt(c.seq)).map((c) => ({ slot: c.slot, destination: c.destination, amountStroops: c.amountStroops, seq: c.seq, commitmentHash: c.commitmentHash }));
  const execute = (call) => {
    const { name, args } = parseArgs(call);
    const t0 = Date.now();
    let result;
    let decision;
    if (name === "inspect_available_slots") {
      const slots = available();
      result = { availableSlots: slots, usedSlots: opts.usedSlots };
      trace.stages.push({ name: "MANDATE INSPECTED", state: "ok", detail: `${slots.length} permitted slots` });
    } else if (name === "check_payment_status") {
      const slot = Number(args?.slot);
      result = { slot, used: opts.usedSlots.includes(slot) };
    } else if (name === "refuse") {
      refusal = String(args?.reason ?? "Buyer refused");
      result = { refused: true, reason: refusal };
      decision = "AGENT_REFUSED";
    } else if (name === "request_purchase") {
      const offerId = args?.offerId;
      const rawSlot = args?.slot;
      const slot = Number(rawSlot);
      const typed = typeof offerId === "string" && Number.isInteger(slot) && !/[^0-9]/.test(String(rawSlot));
      const commitment = typed ? opts.capability.mandate.commitments.find((c) => c.slot === slot) : void 0;
      const exact = Boolean(
        typed && offerId === opts.offer.offerId && commitment && !opts.usedSlots.includes(slot) && BigInt(opts.channelSequence) < BigInt(commitment.seq) && commitment.destination === opts.offer.providerAddress && commitment.amountStroops === opts.offer.amountStroops && Date.parse(opts.offer.expiresAt) > Date.now()
      );
      decision = exact ? "POLICY_APPROVED" : "POLICY_REJECTED";
      if (!typed) invalidOutput = true;
      result = {
        offerId,
        slot,
        policyDecision: decision,
        reason: exact ? "Host resolves destination and amount from signed offer and mandate commitment" : "Offer/slot mismatch or unavailable slot"
      };
      if (exact && commitment) {
        holder.proposal = {
          offerId: opts.offer.offerId,
          slot: commitment.slot,
          destination: commitment.destination,
          amountStroops: commitment.amountStroops,
          reasoning: String(args?.reasoning ?? ""),
          trace
        };
      }
    } else {
      result = { error: "UNKNOWN_TOOL", tool: name };
      decision = "AGENT_INVALID_OUTPUT";
      invalidOutput = true;
    }
    recordTool(trace, { traceId: trace.traceId, requestId: trace.requestId, actor, tool: name, args, result, t0, policyDecision: decision });
    return { name, result, decision };
  };
  try {
    const discovery = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: BUYER_DISCOVERY_TOOLS, requireTool: true });
    if (discovery.length === 0) {
      trace.status = "AGENT_INVALID_OUTPUT";
      trace.aiGenerated = true;
      throw new BuyerFailure(trace);
    }
    const dOut = discovery.map(execute);
    messages.push(...dOut.map((o) => ({ role: "tool", name: o.name, content: JSON.stringify(o.result) })));
    if (refusal) {
      trace.status = "AGENT_REFUSED";
      trace.aiGenerated = true;
      throw new BuyerFailure(trace);
    }
    if (invalidOutput || !dOut.some((o) => o.name === "inspect_available_slots")) {
      trace.status = "AGENT_INVALID_OUTPUT";
      trace.aiGenerated = true;
      throw new BuyerFailure(trace);
    }
    messages.push({ role: "user", content: "Call request_purchase with the exact offerId assigned by Scout and an integer slot from the available slots above, or refuse." });
    for (let step = 0; step < 3 && !holder.proposal && !refusal && !invalidOutput; step++) {
      const calls = await ollamaChat({ fetchImpl, model, timeoutMs, messages, tools: BUYER_DECISION_TOOLS, requireTool: true });
      if (calls.length === 0) {
        invalidOutput = true;
        break;
      }
      const out = calls.map(execute);
      messages.push(...out.map((o) => ({ role: "tool", name: o.name, content: JSON.stringify(o.result) })));
      if (out.some((o) => o.decision === "POLICY_REJECTED")) break;
    }
    trace.aiGenerated = true;
    if (refusal) {
      trace.status = "AGENT_REFUSED";
      throw new BuyerFailure(trace);
    }
    if (invalidOutput || !holder.proposal) {
      trace.status = "AGENT_INVALID_OUTPUT";
      throw new BuyerFailure(trace);
    }
    trace.status = "AGENT_PROPOSAL";
    trace.stages.push({ name: "POLICY APPROVED", state: "ok", detail: `slot ${holder.proposal.slot} \u2192 ${holder.proposal.destination} ${holder.proposal.amountStroops} stroops` });
    return holder.proposal;
  } catch (e) {
    if (e instanceof BuyerFailure) throw e;
    const { status, detail } = classifyFetchError2(e);
    trace.status = status;
    trace.aiGenerated = false;
    trace.stages.push({ name: "AGENT PROVIDER", state: "rejected", detail });
    throw new BuyerFailure(trace);
  }
}
var BuyerFailure = class extends Error {
  constructor(trace) {
    super(trace.status);
    this.trace = trace;
    this.name = "BuyerFailure";
  }
  trace;
};
async function runAuditor(opts) {
  const checks = [];
  const errors = [];
  const add = (name, ok, detail) => {
    checks.push({ name, ok, ...detail ? { detail } : void 0 });
    if (!ok) errors.push(name);
  };
  const settlement = await verifyReceipt(opts.receipt, opts.mandate, opts.ledger, {
    expectedAuditorPublicKey: opts.expectedAuditorPublicKey,
    expectedOwnerPublicKey: opts.expectedOwnerPublicKey
  });
  add("independentSettlementVerification", settlement.ok, settlement.errors.join(",") || void 0);
  const offerMatch = opts.receipt.destination === opts.offer.providerAddress && opts.receipt.amountStroops === opts.offer.amountStroops;
  add("offerAndMandateExactMatch", offerMatch);
  const providerCheck = await opts.provider.verifyPayment({
    offer: opts.offer,
    mandate: opts.mandate,
    decision: {
      ok: true,
      slot: opts.receipt.slot,
      envelopeXdr: "",
      commitmentHash: opts.receipt.commitmentHash,
      destination: opts.receipt.destination,
      amountStroops: opts.receipt.amountStroops
    },
    receipt: opts.receipt
  });
  add("providerVerifiedSettlement", providerCheck.ok);
  const deliveryCheck = opts.provider.verifyDeliveryReceipt(opts.delivery.receipt, opts.delivery.payload);
  add("providerDeliverySignature", deliveryCheck.ok, deliveryCheck.reason);
  const linkage = opts.delivery.receipt.txHash === opts.receipt.txHash && opts.delivery.receipt.mandateId === opts.mandate.mandateId && opts.delivery.receipt.providerPublicKey === opts.provider.providerPublicKey && opts.delivery.canonicalBytesHash === opts.delivery.receipt.digest && opts.receipt.resource.digest === opts.delivery.canonicalBytesHash;
  add("deliverySettlementLinkage", linkage);
  const payloadOk = opts.delivery.payload !== null && typeof opts.delivery.payload === "object";
  add("realResourcePayload", payloadOk);
  return { ok: errors.length === 0, checks, errors, verifiedAt: (/* @__PURE__ */ new Date()).toISOString() };
}

// src/mission.ts
var MISSION_SLOTS = 2;
function createMissionRunner(deps) {
  const touch = async (m, patch) => {
    const next = { ...m, ...patch, updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    await deps.saveMission(next);
    return next;
  };
  const discover = async (goal, sessionId, requestId) => {
    let scout;
    try {
      scout = await runScoutAgent({
        goal,
        catalog: deps.catalog,
        traceId: randomUUID(),
        requestId,
        runtime: deps.runtime
      });
    } catch (e) {
      const trace = e instanceof ScoutFailure ? e.trace : void 0;
      if (trace) await deps.saveTrace({ ...trace, sessionId });
      const code = trace?.status ?? "AGENT_PROVIDER_UNAVAILABLE";
      const mission2 = {
        missionId: randomUUID(),
        sessionId,
        goal,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
        status: "DENIED",
        scoutTraceStatus: code,
        errors: [`Scout stopped with ${code}`],
        traceIds: trace ? [trace.traceId] : []
      };
      await deps.saveMission(mission2);
      return { ok: false, mission: mission2, trace, status: code === "AGENT_PROVIDER_UNAVAILABLE" || code === "AGENT_TIMEOUT" ? 503 : 400, code };
    }
    await deps.saveTrace({ ...scout.trace, sessionId });
    const mission = {
      missionId: randomUUID(),
      sessionId,
      goal,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      status: "DISCOVERING",
      selectedOfferId: scout.offerId,
      selectedOfferTitle: scout.offer.title,
      scoutTraceStatus: scout.trace.status,
      errors: [],
      traceIds: [scout.trace.traceId]
    };
    await deps.saveMission(mission);
    return { ok: true, mission, trace: scout.trace, status: 200 };
  };
  const authorize = async (mission, sessionId, requestId) => {
    void requestId;
    const offer = mission.selectedOfferId ? deps.catalog.getOffer(mission.selectedOfferId) : void 0;
    if (!offer) {
      return { ok: false, mission, status: 400, code: "MANDATE_NOT_FOUND", message: "Mission has no selected catalog offer" };
    }
    const channelKp = Keypair4.random();
    const payerKp = Keypair4.random();
    if (deps.ledger.network === "stellar-testnet") {
      await deps.ensureProviderFunded();
      try {
        await Promise.all([
          deps.fundTestnetAccount(channelKp.publicKey()),
          deps.fundTestnetAccount(payerKp.publicKey())
        ]);
      } catch (e) {
        return { ok: false, mission, status: 502, code: "NETWORK_ERROR", message: `Testnet funding failed: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    const amountsStroops = Array.from({ length: MISSION_SLOTS }, () => offer.amountStroops);
    const expiresAt = new Date(Date.now() + 20 * 60 * 1e3).toISOString();
    let bundle;
    try {
      bundle = await issueMandate(
        {
          label: `mission:${mission.missionId.slice(0, 8)}`,
          payer: payerKp.publicKey(),
          payees: [offer.providerAddress],
          asset: "XLM",
          amountsStroops,
          expiresAt
        },
        {
          channelSecret: channelKp.secret(),
          payerSecret: payerKp.secret(),
          ownerSecret: deps.ownerSecret
        },
        deps.ledger,
        { now: Date.now(), policySigner: { publicKey: deps.ownerPub, secretKey: deps.ownerSecret } }
      );
    } catch (e) {
      return { ok: false, mission, status: 500, code: "NETWORK_ERROR", message: `Mandate issuance failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    bundle.sessionId = sessionId;
    await deps.saveBundle(bundle);
    await deps.touchSession(sessionId, bundle.mandate.mandateId);
    const updated = await touch(mission, { status: "AUTHORIZED", mandateId: bundle.mandate.mandateId });
    return { ok: true, mission: updated, bundle, status: 200 };
  };
  const purchase = async (mission, sessionId, requestId) => {
    if (!mission.mandateId) {
      return { ok: false, mission, status: 409, code: "MANDATE_NOT_FOUND", message: "Mission has no authorized mandate" };
    }
    const bundle = deps.getBundle(mission.mandateId);
    const offer = mission.selectedOfferId ? deps.catalog.getOffer(mission.selectedOfferId) : void 0;
    if (!bundle || !offer) {
      return { ok: false, mission, status: 404, code: "MANDATE_NOT_FOUND", message: "Mission mandate or offer missing" };
    }
    const channelSeq = await deps.ledger.loadAccountSequence(bundle.mandate.channel);
    const usedSlots = deps.listReceipts(bundle.mandate.mandateId).map((r) => r.slot);
    let buyer;
    try {
      buyer = await runBuyerAgent({
        goal: mission.goal,
        offer,
        capability: toAgentCapability(bundle),
        usedSlots,
        channelSequence: channelSeq,
        traceId: randomUUID(),
        requestId,
        runtime: deps.runtime
      });
    } catch (e) {
      const trace = e instanceof BuyerFailure ? e.trace : void 0;
      if (trace) await deps.saveTrace({ ...trace, sessionId, mandateId: bundle.mandate.mandateId });
      const code = trace?.status ?? "AGENT_PROVIDER_UNAVAILABLE";
      const updated2 = await touch(mission, {
        status: "FAILED",
        buyerTraceStatus: code,
        errors: [...mission.errors, `Buyer stopped with ${code}`],
        traceIds: trace ? [...mission.traceIds, trace.traceId] : mission.traceIds
      });
      return { ok: false, mission: updated2, status: code === "AGENT_PROVIDER_UNAVAILABLE" || code === "AGENT_TIMEOUT" ? 503 : 400, code, message: `Buyer stopped with ${code}`, trace };
    }
    await deps.saveTrace({ ...buyer.trace, sessionId, mandateId: bundle.mandate.mandateId });
    mission = await touch(mission, { traceIds: [...mission.traceIds, buyer.trace.traceId] });
    const exec = await deps.executeSlot(bundle, {
      slot: buyer.slot,
      requestedAmountStroops: offer.amountStroops,
      requestedDestination: offer.providerAddress,
      offerId: offer.offerId,
      idempotencyKey: `mission:${mission.missionId}:${buyer.slot}`
    }, sessionId, requestId);
    if (!exec.body.ok) {
      const updated2 = await touch(mission, {
        status: "FAILED",
        buyerTraceStatus: buyer.trace.status,
        errors: [...mission.errors, `Execution rejected: ${exec.body.code}`]
      });
      return { ok: false, mission: updated2, status: exec.status, code: exec.body.code, message: exec.body.message };
    }
    const provider = deps.catalog.getProvider(offer.offerId);
    const audit = await runAuditor({
      offer,
      provider,
      mandate: bundle.mandate,
      receipt: exec.body.receipt,
      delivery: exec.body.delivery,
      ledger: deps.ledger,
      expectedAuditorPublicKey: deps.auditorPub,
      expectedOwnerPublicKey: deps.ownerPub
    });
    const updated = await touch(mission, {
      status: audit.ok ? "DELIVERED" : "FAILED",
      buyerTraceStatus: buyer.trace.status,
      settlement: {
        txHash: exec.body.txHash,
        ledger: exec.body.ledger,
        slot: exec.body.receipt.slot,
        receiptId: exec.body.receipt.receiptId
      },
      delivery: {
        resourceId: exec.body.delivery.resourceId,
        digest: exec.body.delivery.canonicalBytesHash,
        sourceAttribution: exec.body.delivery.sourceAttribution,
        payload: exec.body.delivery.payload
      },
      audit,
      errors: audit.ok ? mission.errors : [...mission.errors, ...audit.errors]
    });
    return { ok: audit.ok, mission: updated, execution: exec.body, audit, status: audit.ok ? 200 : 500, code: audit.ok ? void 0 : "LEDGER_MISMATCH" };
  };
  const attemptOverrun = async (mission, sessionId, requestId) => {
    if (!mission.mandateId) return { ok: false, blocked: false, code: "MANDATE_NOT_FOUND", mission };
    const bundle = deps.getBundle(mission.mandateId);
    if (!bundle) return { ok: false, blocked: false, code: "MANDATE_NOT_FOUND", mission };
    const used = deps.listReceipts(bundle.mandate.mandateId);
    const nextSlot = bundle.mandate.commitments.find((c) => !used.some((r) => r.slot === c.slot))?.slot;
    if (!nextSlot || mission.settlement && mission.settlement.slot === nextSlot && bundle.mandate.windowSize === 1) {
      return { ok: false, blocked: false, code: "SLOT_OUT_OF_RANGE", mission };
    }
    const commitment = bundle.mandate.commitments.find((c) => c.slot === nextSlot);
    const overAmount = String(BigInt(commitment.amountStroops) * 2n);
    const exec = await deps.executeSlot(bundle, {
      slot: nextSlot,
      requestedAmountStroops: overAmount,
      requestedDestination: commitment.destination,
      idempotencyKey: `mission:${mission.missionId}:overrun:${nextSlot}`
    }, sessionId, requestId);
    const blocked = exec.body.ok === false;
    const updated = await touch(mission, {
      overrunAttempt: blocked ? { ok: false, code: exec.body.code, message: exec.body.message, status: exec.status } : { ok: false, code: "OVERRUN_NOT_BLOCKED", message: "Over-mandate attempt was not rejected", status: 500 },
      errors: blocked ? mission.errors : [...mission.errors, "OVERRUN_NOT_BLOCKED"]
    });
    return { ok: blocked, blocked, code: exec.body.code, message: exec.body.message, mission: updated };
  };
  const revoke = async (mission, sessionId, requestId) => {
    void sessionId;
    void requestId;
    if (!mission.mandateId) return { ok: false, code: "MANDATE_NOT_FOUND", mission };
    const bundle = deps.getBundle(mission.mandateId);
    if (!bundle) return { ok: false, code: "MANDATE_NOT_FOUND", mission };
    const result = await deps.withChannelLock(bundle.mandate.channel, async () => {
      const recon = await reconcileMandate(bundle.mandate, deps.ledger);
      const bumpTo = recon.confirmedBumpTo ? String(BigInt(recon.confirmedBumpTo) > BigInt(bundle.mandate.baseSeq) ? BigInt(recon.confirmedBumpTo) : BigInt(bundle.mandate.commitments.at(-1).seq)) : bundle.mandate.commitments.at(-1).seq;
      const rev = await deps.revokeMandate(bundle.mandate.channel, bundle.channelSecret, bumpTo, deps.ledger);
      await deps.saveRevocation({
        mandateId: bundle.mandate.mandateId,
        txHash: rev.hash,
        ledger: rev.ledger,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        bumpTo,
        channel: bundle.mandate.channel
      });
      const used = deps.listReceipts(bundle.mandate.mandateId);
      const unusedIdx = bundle.mandate.commitments.findIndex((c) => !used.some((r) => r.slot === c.slot));
      const replay = unusedIdx >= 0 ? await deps.ledger.submitEnvelopeRaw(bundle.envelopes[unusedIdx]) : { ok: false, code: "no_unused_envelope" };
      const replayBlocked = replay.ok === false && replay.code === "tx_bad_seq";
      return { rev, bumpTo, replay, replayBlocked };
    });
    const updated = await touch(mission, {
      status: "REVOKED",
      revocation: {
        txHash: result.rev.hash,
        ledger: result.rev.ledger,
        bumpTo: result.bumpTo,
        replayCode: result.replay.code,
        replayTxHash: result.replay.hash
      },
      errors: result.replayBlocked ? mission.errors : [...mission.errors, `Replay not rejected with tx_bad_seq: ${result.replay.code ?? "unknown"}`]
    });
    return { ok: result.replayBlocked, code: result.replayBlocked ? void 0 : "REPLAY_NOT_BLOCKED", message: result.replayBlocked ? void 0 : `Replay returned ${result.replay.code ?? "unknown"}`, mission: updated };
  };
  const runFull = async (goal, sessionId, requestId) => {
    const steps = [];
    const d = await discover(goal, sessionId, requestId);
    steps.push({ step: "01_SCOUT_DISCOVERS_NEED", ok: d.ok, code: d.code, detail: d.ok ? `Selected ${d.mission.selectedOfferTitle}` : `Stopped: ${d.code}` });
    if (!d.ok) return { ok: false, mission: d.mission, steps, error: { status: d.status, code: d.code, message: `Scout stopped: ${d.code}`, trace: d.trace } };
    const a = await authorize(d.mission, sessionId, requestId);
    steps.push({ step: "02_CORDON_ISSUES_BOUNDED_AUTHORITY", ok: a.ok, code: a.code, detail: a.ok ? `Mandate ${a.mission.mandateId.slice(0, 12)}\u2026 (${MISSION_SLOTS} exact slots)` : a.message ?? "Authorization failed" });
    if (!a.ok) return { ok: false, mission: a.mission, steps, error: { status: a.status, code: a.code, message: a.message } };
    const p = await purchase(a.mission, sessionId, requestId);
    steps.push({ step: "03_BUYER_SETTLES_PROVIDER_DELIVERS_AUDITOR_VERIFIES", ok: p.ok, code: p.code, detail: p.ok ? `Ledger ${p.execution.ledger} \xB7 tx ${String(p.execution.txHash).slice(0, 12)}\u2026 \xB7 ${p.mission.delivery?.sourceAttribution}` : p.message ?? "Purchase failed" });
    if (!p.ok) return { ok: false, mission: p.mission, steps, error: { status: p.status, code: p.code, message: p.message, trace: p.trace } };
    const o = await attemptOverrun(p.mission, sessionId, requestId);
    steps.push({ step: "04_OVER_MANDATE_ATTEMPT_REJECTED", ok: o.blocked, code: o.code, detail: o.blocked ? `Blocked with ${o.code}` : o.message ?? "Not blocked" });
    const r = await revoke(o.mission, sessionId, requestId);
    steps.push({ step: "05_REVOKE_AND_LEDGER_REPLAY_DENIAL", ok: r.ok, code: r.code, detail: r.ok ? `Bump ${r.mission.revocation?.bumpTo} \xB7 replay ${r.mission.revocation?.replayCode}` : r.message ?? "Revocation failed" });
    return {
      ok: steps.every((s) => s.ok),
      mission: r.mission,
      steps,
      ...r.ok ? {} : { error: { status: 500, code: r.code, message: r.message } }
    };
  };
  return { discover, authorize, purchase, attemptOverrun, revoke, runFull };
}

// src/store.ts
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createCipheriv, createDecipheriv, createHash as createHash2, randomBytes as randomBytes3 } from "node:crypto";
import path from "node:path";
var DATA_KEY = process.env.CORDON_DATA_KEY ? createHash2("sha256").update(process.env.CORDON_DATA_KEY).digest() : randomBytes3(32);
var DATA_KEY_EPHEMERAL = !process.env.CORDON_DATA_KEY;
function seal(plaintext) {
  const iv = randomBytes3(12);
  const cipher = createCipheriv("aes-256-gcm", DATA_KEY, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}
function unseal(blob) {
  const buf = Buffer.from(blob, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", DATA_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}
function sealBundle(b) {
  const { channelSecret, payerSecret, ownerSecret, ...rest } = b;
  const secrets = { channelSecret, payerSecret, ownerSecret };
  return { ...rest, sealedSecrets: seal(JSON.stringify(secrets)) };
}
function unsealBundle(raw) {
  if (!raw?.sealedSecrets) return raw;
  try {
    const secrets = JSON.parse(unseal(raw.sealedSecrets));
    const { sealedSecrets, ...rest } = raw;
    void sealedSecrets;
    return { ...rest, ...secrets };
  } catch {
    return raw;
  }
}
var DATA_DIR = process.env.CORDON_DATA_DIR ?? path.join(process.cwd(), "data");
var STORE_PATH = path.join(DATA_DIR, "cordon.json");
function emptyDoc() {
  return { version: 1, bundles: {}, receipts: {}, revocations: {}, idempotency: {}, traces: {}, sessions: {}, allocations: {}, missions: {} };
}
var doc = emptyDoc();
var writeChain = Promise.resolve();
var state = { ready: false, restored: false };
function storeState() {
  return { ...state };
}
async function initStore() {
  await mkdir(DATA_DIR, { recursive: true });
  if (!existsSync(STORE_PATH)) {
    doc = emptyDoc();
    state = { ready: true, restored: false };
    await persist();
    return state;
  }
  try {
    const parsed = JSON.parse(await readFile(STORE_PATH, "utf8"));
    if (!parsed || typeof parsed !== "object") throw new Error("root is not an object");
    const base = emptyDoc();
    doc = {
      version: 1,
      bundles: parsed.bundles && typeof parsed.bundles === "object" ? Object.fromEntries(Object.entries(parsed.bundles).map(([k, v]) => [k, unsealBundle(v)])) : {},
      receipts: parsed.receipts && typeof parsed.receipts === "object" ? parsed.receipts : {},
      revocations: parsed.revocations && typeof parsed.revocations === "object" ? parsed.revocations : {},
      idempotency: parsed.idempotency && typeof parsed.idempotency === "object" ? parsed.idempotency : {},
      traces: parsed.traces && typeof parsed.traces === "object" ? parsed.traces : {},
      sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
      allocations: parsed.allocations && typeof parsed.allocations === "object" ? parsed.allocations : {},
      missions: parsed.missions && typeof parsed.missions === "object" ? parsed.missions : {}
    };
    for (const [k, b] of Object.entries(doc.bundles)) {
      if (!MandateBundleSchema.safeParse(b).success) delete doc.bundles[k];
    }
    for (const [k, r] of Object.entries(doc.receipts)) {
      if (!SettlementReceiptSchema.safeParse(r).success) delete doc.receipts[k];
    }
    state = { ready: true, restored: true };
    return state;
  } catch (e) {
    const backup = `${STORE_PATH}.corrupt.${Date.now()}`;
    await rename(STORE_PATH, backup);
    doc = emptyDoc();
    state = { ready: true, restored: false, corruptedBackup: path.basename(backup) };
    console.error(`[store] corrupted state moved to ${backup}: ${e instanceof Error ? e.message : String(e)}`);
    await persist();
    return state;
  }
}
async function persist() {
  const tmp = `${STORE_PATH}.tmp.${process.pid}.${Date.now()}`;
  const snapshot = {
    ...doc,
    bundles: Object.fromEntries(Object.entries(doc.bundles).map(([k, b]) => [k, sealBundle(b)]))
  };
  await writeFile(tmp, JSON.stringify(snapshot, null, 2));
  await rename(tmp, STORE_PATH);
}
function commit() {
  writeChain = writeChain.then(() => persist()).catch((e) => {
    console.error("[store] persist failed:", e instanceof Error ? e.message : String(e));
    throw e;
  });
  return writeChain;
}
async function flush() {
  await writeChain;
}
async function saveBundle(bundle) {
  doc.bundles[bundle.mandate.mandateId] = bundle;
  await commit();
}
function getAllocation(allocationId) {
  return doc.allocations[allocationId];
}
function listAllocations(parentMandateId) {
  const all = Object.values(doc.allocations ?? {});
  return parentMandateId ? all.filter((a) => a.parentMandateId === parentMandateId) : all;
}
async function saveAllocation(record) {
  doc.allocations = doc.allocations ?? {};
  doc.allocations[record.allocationId] = record;
  await commit();
}
function getBundle(mandateId) {
  return doc.bundles[mandateId];
}
function listBundles() {
  return Object.values(doc.bundles);
}
function listBundlesForSession(sessionId) {
  return listBundles().filter((b) => b.sessionId === sessionId);
}
function publicBundleView(bundle) {
  const { channelSecret, payerSecret, ownerSecret, ...rest } = bundle;
  return {
    ...rest,
    mandateId: bundle.mandate.mandateId,
    label: bundle.mandate.label,
    channel: bundle.mandate.channel,
    payer: bundle.mandate.payer,
    windowSize: bundle.mandate.windowSize,
    maxTime: bundle.mandate.maxTime,
    createdAt: bundle.mandate.createdAt
  };
}
async function saveReceipt(receipt) {
  for (const [id, existing] of Object.entries(doc.receipts)) {
    if (existing.mandateId === receipt.mandateId && existing.slot === receipt.slot) {
      delete doc.receipts[id];
    }
  }
  doc.receipts[receipt.receiptId] = receipt;
  await commit();
}
function listReceipts(mandateId) {
  const all = Object.values(doc.receipts);
  return mandateId ? all.filter((r) => r.mandateId === mandateId) : all;
}
async function saveRevocation(entry) {
  const arr = doc.revocations[entry.mandateId] ?? [];
  arr.push(entry);
  doc.revocations[entry.mandateId] = arr;
  await commit();
}
function getRevocations(mandateId) {
  if (mandateId) return doc.revocations[mandateId] ?? [];
  return doc.revocations;
}
async function saveIdempotency(scope, key, response) {
  doc.idempotency[`${scope}:${key}`] = { key, response, createdAt: (/* @__PURE__ */ new Date()).toISOString() };
  await commit();
}
function getIdempotency(scope, key) {
  return doc.idempotency[`${scope}:${key}`]?.response;
}
async function saveTrace(trace) {
  doc.traces[trace.traceId] = trace;
  await commit();
}
function listTracesForSession(sessionId, mandateId, limit = 20) {
  return Object.values(doc.traces).filter((t) => t.sessionId === sessionId && (!mandateId || t.mandateId === mandateId)).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
}
async function touchSession(sessionId, mandateId) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const existing = doc.sessions[sessionId] ?? { createdAt: now, lastSeenAt: now, mandateIds: [] };
  existing.lastSeenAt = now;
  if (mandateId && !existing.mandateIds.includes(mandateId)) existing.mandateIds.push(mandateId);
  doc.sessions[sessionId] = existing;
  await commit();
}
function getSession(sessionId) {
  return doc.sessions[sessionId];
}
function listSessionIds() {
  return Object.keys(doc.sessions);
}
async function saveMission(mission) {
  doc.missions = doc.missions ?? {};
  doc.missions[mission.missionId] = mission;
  await commit();
}
function getMission(missionId) {
  return doc.missions?.[missionId];
}
function listMissionsForSession(sessionId) {
  return Object.values(doc.missions ?? {}).filter((m) => m.sessionId === sessionId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// src/server.ts
var OWNER_PUB = publicKeyFromSeed(OWNER_SECRET);
var AUDITOR_PUB = publicKeyFromSeed(AUDITOR_SECRET);
var PROVIDER_PUB = publicKeyFromSeed(PROVIDER_SIGNING_SECRET);
var ledger = process.env.CORDON_MODE === "fixture" ? new FixtureLedgerAdapter() : new StellarTestnetAdapter(HORIZON_URL);
var catalog = createProviderCatalog({
  ledger,
  expectedAuditorPublicKey: AUDITOR_PUB,
  expectedOwnerPublicKey: OWNER_PUB
});
assertDistinctIdentities({
  owner: OWNER_PUB,
  auditor: AUDITOR_PUB,
  ...Object.fromEntries(catalog.providers.map((p) => [p.providerId, p.providerPublicKey]))
});
var primaryProvider = catalog.providers[0];
var app = new Hono();
var rateWindows = /* @__PURE__ */ new Map();
var channelLocks = /* @__PURE__ */ new Map();
var allocationLocks = /* @__PURE__ */ new Set();
var inFlight = /* @__PURE__ */ new Map();
var DATA_DIR_PATH = process.env.CORDON_DATA_DIR ?? join(process.cwd(), "data");
var ALLOC_LOCK_DIR = join(DATA_DIR_PATH, "locks");
async function acquireAllocationFileLock(parentMandateId, timeoutMs = 15e3) {
  await mkdir2(ALLOC_LOCK_DIR, { recursive: true });
  const lockPath = join(ALLOC_LOCK_DIR, `alloc-${parentMandateId}.lock`);
  const start2 = Date.now();
  while (true) {
    try {
      await writeFile2(lockPath, JSON.stringify({ pid: process.pid, at: (/* @__PURE__ */ new Date()).toISOString() }), { flag: "wx" });
      return async () => {
        await unlink(lockPath).catch(() => {
        });
      };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > 6e4) {
          await unlink(lockPath).catch(() => {
          });
          continue;
        }
      } catch {
      }
      if (Date.now() - start2 > timeoutMs) {
        throw new Error("Timed out waiting for parent allocation lock");
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
function withChannelLock(channel, fn) {
  const prev = channelLocks.get(channel) ?? Promise.resolve();
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const next = prev.then(() => gate);
  channelLocks.set(channel, next);
  return prev.then(fn).finally(() => {
    release();
    if (channelLocks.get(channel) === next) channelLocks.delete(channel);
  });
}
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const hits = (rateWindows.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    rateWindows.set(key, hits);
    return false;
  }
  hits.push(now);
  rateWindows.set(key, hits);
  return true;
}
var executeSlot = createExecutionEngine({
  ledger,
  catalog,
  ownerPub: OWNER_PUB,
  auditorPub: AUDITOR_PUB,
  auditorSecret: AUDITOR_SECRET,
  listBundles,
  listReceipts,
  getRevocations: (id) => getRevocations(id),
  getIdempotency,
  saveIdempotency,
  saveReceipt,
  rateLimit,
  rateWindowHits: (key, windowMs) => (rateWindows.get(key) ?? []).filter((t) => Date.now() - t < windowMs).length,
  withChannelLock,
  inFlight
});
var missionRunner = createMissionRunner({
  ledger,
  catalog,
  ownerSecret: OWNER_SECRET,
  auditorSecret: AUDITOR_SECRET,
  ownerPub: OWNER_PUB,
  auditorPub: AUDITOR_PUB,
  executeSlot,
  fundTestnetAccount,
  ensureProviderFunded,
  getBundle,
  listReceipts,
  saveBundle,
  saveTrace,
  saveRevocation,
  saveMission,
  getMission,
  touchSession,
  withChannelLock,
  revokeMandate
});
function isHttps(c) {
  return c.req.url.startsWith("https://") || String(c.req.header("x-forwarded-proto") ?? "").split(",")[0]?.trim() === "https";
}
var registeredSessions = /* @__PURE__ */ new Set();
function getSession2(c) {
  const secure = isHttps(c);
  const name = secure ? "__Host-cordon_session" : "cordon_session";
  const cookie = c.req.header("cookie") ?? "";
  const match = new RegExp(`(?:^|;\\s*)${name}=([0-9a-f-]{36})(?:;|$)`).exec(cookie);
  if (match && (registeredSessions.has(match[1]) || getSession(match[1]))) {
    registeredSessions.add(match[1]);
    return { id: match[1], isNew: false };
  }
  const id = randomUUID2();
  registeredSessions.add(id);
  const attrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? "; Secure" : ""}`;
  c.header("Set-Cookie", `${name}=${id}; ${attrs}`);
  return { id, isNew: true };
}
function clientIp(c) {
  if (process.env.CORDON_TRUST_PROXY === "1") {
    return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
  }
  return "local";
}
function checkSameOrigin(c) {
  const origin = c.req.header("origin");
  if (!origin) return true;
  const host = c.req.header("host");
  if (!host) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}
var tooLarge = (c) => c.json({ ok: false, code: "RATE_LIMIT_EXCEEDED", message: "Request body too large" }, 413);
async function readJson(c, schema) {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { ok: false, response: tooLarge(c) };
  const body = c.req.raw.body;
  let raw = "";
  if (body) {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BODY_BYTES) {
          await reader.cancel();
          return { ok: false, response: tooLarge(c) };
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    } catch {
      return { ok: false, response: c.json({ ok: false, code: "NETWORK_ERROR", message: "Invalid request body" }, 400) };
    }
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, response: c.json({ ok: false, code: "NETWORK_ERROR", message: "Invalid JSON body" }, 400) };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, response: c.json({ ok: false, code: "NETWORK_ERROR", message: "Schema validation failed", issues: parsed.error.issues.slice(0, 5) }, 400) };
  }
  return { ok: true, data: parsed.data };
}
async function recoverPendingAllocation(record, requestId) {
  const fresh = getAllocation(record.allocationId);
  if (!fresh || fresh.status !== "pending") return { ok: true };
  if (getBundle(fresh.childMandateId)) {
    fresh.status = "completed";
    fresh.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    await saveAllocation(fresh);
    return { ok: true };
  }
  const parent = getBundle(fresh.parentMandateId);
  if (!parent) {
    fresh.status = "failed";
    fresh.error = "Parent mandate missing during recovery";
    fresh.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    await saveAllocation(fresh);
    return { ok: false, status: 409, code: "NETWORK_ERROR", message: "Pending allocation references missing parent; cannot recover safely" };
  }
  let recon;
  try {
    recon = await reconcileMandate(parent.mandate, ledger);
  } catch (e) {
    return { ok: false, status: 503, code: "NETWORK_ERROR", message: `Cannot recover pending allocation: ${e instanceof Error ? e.message : String(e)}` };
  }
  const bySeq = new Map(recon.entries.map((e) => [String(e.seq), e]));
  const fenced = fresh.fencedSeqs.every((seq) => {
    const entry = bySeq.get(String(seq));
    return entry && (entry.state === "FENCED" || entry.state === "SETTLED");
  });
  const stillPending = fresh.fencedSeqs.every((seq) => bySeq.get(String(seq))?.state === "PENDING");
  if (fenced) {
    if (!fresh.childBundle) {
      fresh.status = "failed";
      fresh.error = "Fence confirmed on-chain but child bundle missing from allocation record";
      fresh.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      await saveAllocation(fresh);
      return { ok: false, status: 409, code: "NETWORK_ERROR", message: "Allocation fence confirmed on-chain but child bundle is missing; manual recovery required" };
    }
    await saveBundle(fresh.childBundle);
    fresh.status = "completed";
    fresh.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    await saveAllocation(fresh);
    return { ok: true };
  }
  if (stillPending && !fresh.txHash) {
    fresh.status = "failed";
    fresh.error = "Allocation interrupted before on-chain fence confirmation";
    fresh.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    await saveAllocation(fresh);
    return { ok: true };
  }
  return {
    ok: false,
    status: 409,
    code: "NETWORK_ERROR",
    message: `Allocation ${fresh.allocationId} is ambiguous (txHash=${fresh.txHash ?? "none"}). Refusing to double-allocate; verify parent reconciliation before retrying.`
  };
}
function fail(c, status, code, message, requestId, extra = {}) {
  return c.json({ ok: false, code, message, requestId, ...extra }, status);
}
var storeInitPromise;
app.use("*", async (c, next) => {
  if (!storeState().ready) {
    storeInitPromise ??= initStore().then(() => void 0).finally(() => {
      storeInitPromise = void 0;
    });
    await storeInitPromise;
    for (const id of listSessionIds()) registeredSessions.add(id);
  }
  const requestId = randomUUID2();
  c.set("requestId", requestId);
  c.header("X-Request-Id", requestId);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && !checkSameOrigin(c)) {
    return fail(c, 403, "ORIGIN_MISMATCH", "Cross-origin write requests are not permitted", requestId);
  }
  await next();
});
async function fundTestnetAccount(address, tries = 4) {
  let last = "";
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`https://friendbot.stellar.org?addr=${address}`, { signal: AbortSignal.timeout(12e3) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
      if (res.status === 400) {
        const text = await res.text().catch(() => "");
        if (/already funded/i.test(text)) return;
      }
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 800 * (i + 1)));
  }
  throw new Error(`Friendbot failed for ${address}: ${last}`);
}
var fundedProviders = new Set(ledger.network !== "stellar-testnet" ? catalog.providers.map((p) => p.providerAddress) : []);
async function fundCatalogProvider(address) {
  if (fundedProviders.has(address)) return true;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const acc = await fetch(`${HORIZON_URL}/accounts/${address}`, { signal: AbortSignal.timeout(6e3) });
      if (acc.ok) {
        fundedProviders.add(address);
        return true;
      }
    } catch {
    }
    try {
      await fundTestnetAccount(address, 2);
      fundedProviders.add(address);
      return true;
    } catch {
    }
    await new Promise((r) => setTimeout(r, 1e3 * (attempt + 1)));
  }
  return false;
}
async function ensureProviderFunded() {
  let all = true;
  for (const p of catalog.providers) {
    all = await fundCatalogProvider(p.providerAddress) && all;
  }
  return all;
}
var horizonReachability = { ok: false, checkedAt: 0 };
async function horizonStatus() {
  const ttl = horizonReachability.ok ? 1e4 : 3e3;
  if (Date.now() - horizonReachability.checkedAt < ttl) return horizonReachability.ok;
  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) {
    try {
      const res = await fetch(`${HORIZON_URL}/`, { signal: AbortSignal.timeout(6e3) });
      ok = res.ok;
    } catch {
    }
    if (!ok) await new Promise((r) => setTimeout(r, 500));
  }
  horizonReachability = { ok, checkedAt: Date.now() };
  return ok;
}
var agentAvailability = { ok: false, checkedAt: 0 };
async function agentStatus() {
  if (Date.now() - agentAvailability.checkedAt < 1e4) return agentAvailability.ok;
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const data = res.ok ? await res.json() : null;
    const models = data?.models ?? [];
    agentAvailability = { ok: res.ok && models.some((m) => m.name === OLLAMA_MODEL || m.name === `${OLLAMA_MODEL}:latest`), checkedAt: Date.now() };
  } catch {
    agentAvailability = { ok: false, checkedAt: Date.now() };
  }
  return agentAvailability.ok;
}
async function loadProofSummary() {
  try {
    const raw = await readFile2(join(process.cwd(), "evidence", "testnet", "proof.json"), "utf8");
    const p = JSON.parse(raw);
    return {
      issuedAt: p.issuedAt,
      horizon: p.horizon,
      identities: {
        ownerPublicKey: p.ownerPublicKey,
        auditorPublicKey: p.auditorPublicKey,
        providerPublicKey: p.providerPublicKey
      },
      settlements: p.settlements?.map((s) => ({ slot: s.slot, txHash: s.txHash, ledger: s.ledger, verified: s.verified, replayCode: s.replayCode, status: s.status })),
      childSettlement: p.childSettlement && { slot: p.childSettlement.slot, txHash: p.childSettlement.txHash, ledger: p.childSettlement.ledger, verified: p.childSettlement.verified },
      revocation: p.revocation,
      replay: p.attacks?.liveReplayEvidence,
      reconciliation: p.reconciliation,
      attackSummary: p.attacks && {
        total: p.attacks.total,
        executedCount: p.attacks.executedCount,
        blockedCount: p.attacks.blockedCount,
        failedCount: p.attacks.failedCount,
        skippedCount: p.attacks.skippedCount,
        errorCount: p.attacks.errorCount
      }
    };
  } catch {
    return void 0;
  }
}
app.get("/api/health", async (c) => {
  const [horizonOk, agentOk] = await Promise.all([horizonStatus(), agentStatus()]);
  const s = storeState();
  return c.json({
    status: s.ready ? "ok" : "starting",
    mode: ledger.network,
    horizon: HORIZON_URL,
    horizonReachable: horizonOk,
    storeReady: s.ready,
    storeRestored: s.restored,
    agentProvider: "ollama",
    agentModel: OLLAMA_MODEL,
    modelAvailable: agentOk,
    providerAvailable: true,
    providerAccountFunded: catalog.providers.every((p) => fundedProviders.has(p.providerAddress)),
    catalogProviders: catalog.providers.length,
    distinctSigningIdentities: true,
    secretsAtRest: DATA_KEY_EPHEMERAL ? "ephemeral-key" : "encrypted-with-operator-key",
    persistenceWarning: DATA_KEY_EPHEMERAL ? "Set CORDON_DATA_KEY for restart-persistent sealed secrets" : void 0,
    testnetWarning: "STELLAR TESTNET ONLY \u2014 Testnet XLM has no monetary value."
  });
});
app.get("/api/meta", async (c) => {
  const agentOk = await agentStatus();
  return c.json({
    name: "Cordon",
    tagline: "Give AI agents purchasing power. Not control of your money.",
    mode: ledger.network,
    horizon: HORIZON_URL,
    identities: {
      ownerPublicKey: OWNER_PUB,
      auditorPublicKey: AUDITOR_PUB,
      providerPublicKey: PROVIDER_PUB,
      providerStellarAddress: primaryProvider.providerAddress,
      catalogProviders: catalog.providers.map((p) => ({
        providerId: p.providerId,
        providerPublicKey: p.providerPublicKey,
        providerAddress: p.providerAddress,
        offerId: p.offer.offerId
      })),
      distinct: true
    },
    auditorPublicKey: AUDITOR_PUB,
    ownerPublicKey: OWNER_PUB,
    providerPublicKey: PROVIDER_PUB,
    policyOrder: ["MANDATE_SIGNATURE", "EXPIRY", "CHANNEL_FENCE", "SLOT_RANGE", "SLOT_UNUSED", "PAYEE_ALLOWED", "AMOUNT_MATCH", "ENVELOPE_INTEGRITY", "COMMITMENT_BIND", "PARENT_ACTIVE", "RATE_LIMIT"],
    features: ["sequence-fenced-mandates", "keyless-agent-capability", "onchain-bumpsequence-revoke", "canonical-receipts", "service-auditor-signed-receipts", "independent-verifier", "security-lab", "ollama-tool-calling", "provider-delivery-receipts", "multi-provider-catalog", "specialised-agent-fleet", "shared-mission-state", "continuous-purchasing-mission"],
    agentProvider: { kind: "ollama", model: OLLAMA_MODEL, available: agentOk },
    maxAtomicRevokeOps: MAX_ATOMIC_REVOKE_OPS,
    honestNote: "Testnet only. Testnet XLM has no monetary value. Auditor and provider signatures are service-side attestations from distinct disclosed public keys, not owner signatures or a neutral external authority.",
    proof: await loadProofSummary()
  });
});
var MandateBodySchema = z3.object({
  label: z3.string().min(1).max(80).default("demo-mandate"),
  amountsStroops: z3.array(z3.string().regex(/^[1-9][0-9]*$/)).min(1).max(16),
  payees: z3.array(z3.string().regex(/^G[A-Z2-7]{55}$/)).max(8).optional(),
  expiresAt: z3.string().datetime(),
  parentMandateId: z3.string().regex(/^[0-9a-f]{64}$/).optional(),
  createFunding: z3.boolean().default(true)
});
app.get("/api/mandates", async (c) => {
  const { id: sessionId } = getSession2(c);
  await touchSession(sessionId);
  const out = [];
  for (const b of listBundlesForSession(sessionId)) {
    let rec;
    try {
      rec = await reconcileMandate(b.mandate, ledger);
    } catch {
      rec = void 0;
    }
    out.push({ mandateId: b.mandate.mandateId, label: b.mandate.label, channel: b.mandate.channel, payer: b.mandate.payer, windowSize: b.mandate.windowSize, maxTime: b.mandate.maxTime, createdAt: b.mandate.createdAt, mode: b.mode, reconciliation: rec });
  }
  return c.json(out);
});
app.post("/api/mandates", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const ip = clientIp(c);
  const issueLimit = ledger.network === "fixture" ? 50 : 4;
  if (!rateLimit(`issue:${ip}:${sessionId}`, issueLimit, 5 * 6e4) || !rateLimit("issue:global", ledger.network === "fixture" ? 200 : 40, 5 * 6e4)) {
    return fail(c, 429, "RATE_LIMIT_EXCEEDED", "Mandate creation limit reached (friendbot protection)", requestId);
  }
  const parsed = await readJson(c, MandateBodySchema);
  if (!parsed.ok) return parsed.response;
  const { label, amountsStroops, payees, expiresAt, parentMandateId, createFunding } = parsed.data;
  let parentBundle;
  if (parentMandateId) {
    parentBundle = getBundle(parentMandateId);
    if (!parentBundle || parentBundle.sessionId !== sessionId) {
      return fail(c, 404, "MANDATE_NOT_FOUND", "Parent mandate not found in this session", requestId);
    }
  }
  const { Keypair: Keypair5 } = await import("@stellar/stellar-sdk");
  const channelKp = Keypair5.random();
  const payerKp = parentBundle ? Keypair5.fromSecret(parentBundle.payerSecret) : Keypair5.random();
  let funding = { status: "skipped" };
  if (createFunding && ledger.network === "stellar-testnet") {
    await ensureProviderFunded();
    try {
      const fundOps = [fundTestnetAccount(channelKp.publicKey())];
      if (!parentBundle) fundOps.push(fundTestnetAccount(payerKp.publicKey()));
      await Promise.all(fundOps);
      funding = { status: "friendbot-funded" };
    } catch (e) {
      return fail(c, 502, "NETWORK_ERROR", `Testnet account funding failed: ${e instanceof Error ? e.message : String(e)}`, requestId);
    }
  }
  const channelSecret = channelKp.secret();
  const payerSecret = parentBundle ? parentBundle.payerSecret : payerKp.secret();
  const defaultPayees = parentBundle ? parentBundle.mandate.payees : [payerKp.publicKey()];
  const bundle = await issueMandate(
    {
      label,
      payer: payerKp.publicKey(),
      payees: payees?.length ? payees : defaultPayees,
      asset: "XLM",
      amountsStroops,
      expiresAt,
      parentMandateId
    },
    { channelSecret, payerSecret, ownerSecret: OWNER_SECRET },
    ledger,
    { now: Date.now(), policySigner: { publicKey: OWNER_PUB, secretKey: OWNER_SECRET } }
  );
  bundle.sessionId = sessionId;
  if (parentBundle) {
    if (allocationLocks.has(parentBundle.mandate.mandateId)) {
      return fail(c, 409, "NETWORK_ERROR", "Another allocation is in progress for this parent mandate; retry after it completes", requestId);
    }
    let releaseFileLock;
    try {
      releaseFileLock = await acquireAllocationFileLock(parentBundle.mandate.mandateId);
    } catch (e) {
      return fail(c, 409, "NETWORK_ERROR", e instanceof Error ? e.message : "Allocation lock unavailable", requestId);
    }
    allocationLocks.add(parentBundle.mandate.mandateId);
    try {
      const pendingAlloc = listAllocations(parentBundle.mandate.mandateId).find((a) => a.status === "pending");
      if (pendingAlloc) {
        const recovered = await recoverPendingAllocation(pendingAlloc, requestId);
        if (!recovered.ok) return fail(c, recovered.status, recovered.code, recovered.message, requestId);
      }
      const byId = new Map(listBundles().map((b) => [b.mandate.mandateId, b.mandate]));
      const chain = ancestorChain(bundle.mandate, byId);
      if (!chain.ok) return fail(c, 400, chain.code ?? "DELEGATION_WIDENING", chain.message ?? "Invalid parent chain", requestId);
      const del = await validateDelegation(bundle.mandate, chain.ancestors, listBundles(), ledger);
      if (!del.ok) return fail(c, 400, del.code ?? "DELEGATION_WIDENING", del.message ?? "Delegation constraint violated", requestId);
      const allocation = await withChannelLock(parentBundle.mandate.channel, async () => {
        const parentRecon = await reconcileMandate(parentBundle.mandate, ledger);
        const pending = parentRecon.entries.filter((e) => e.state === "PENDING").sort((a, b) => Number(BigInt(a.seq) - BigInt(b.seq)));
        const needed = bundle.mandate.windowSize;
        if (pending.length < needed) {
          return { ok: false, status: 400, code: "BUDGET_EXCEEDED", message: `Parent has only ${pending.length} pending slot(s) available for allocation; requested ${needed}` };
        }
        const toFence = pending.slice(0, needed);
        const firstPendingIdx = parentBundle.mandate.commitments.findIndex((c2) => c2.seq === pending[0].seq);
        const expected = parentBundle.mandate.commitments.slice(firstPendingIdx, firstPendingIdx + needed);
        const contiguous = expected.length === needed && toFence.every((e, i) => e.seq === expected[i].seq);
        if (!contiguous) {
          return { ok: false, status: 400, code: "DELEGATION_WIDENING", message: "Child allocation must cover a contiguous prefix of the parent's next pending slots" };
        }
        for (let i = 0; i < needed; i++) {
          if (bundle.mandate.commitments[i].amountStroops !== expected[i].amountStroops) {
            return { ok: false, status: 400, code: "DELEGATION_WIDENING", message: `Child slot ${i + 1} amount must exactly match parent slot amount ${expected[i].amountStroops} (got ${bundle.mandate.commitments[i].amountStroops})` };
          }
          if (bundle.mandate.commitments[i].destination !== expected[i].destination) {
            return { ok: false, status: 400, code: "DELEGATION_WIDENING", message: `Child slot ${i + 1} destination must match parent slot destination it replaces` };
          }
        }
        const bumpTo = toFence[toFence.length - 1].seq;
        const allocRecord = {
          allocationId: randomUUID2(),
          parentMandateId: parentBundle.mandate.mandateId,
          childMandateId: bundle.mandate.mandateId,
          sessionId,
          bumpTo,
          fencedSeqs: toFence.map((e) => String(e.seq)),
          status: "pending",
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
          childBundle: bundle
        };
        await saveAllocation(allocRecord);
        try {
          const rev = await revokeMandate(parentBundle.mandate.channel, parentBundle.channelSecret, bumpTo, ledger);
          allocRecord.txHash = rev.hash;
          allocRecord.ledger = rev.ledger;
          allocRecord.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
          await saveAllocation(allocRecord);
          return { ok: true, allocRecord };
        } catch (e) {
          allocRecord.status = "failed";
          allocRecord.error = e instanceof Error ? e.message : String(e);
          allocRecord.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
          await saveAllocation(allocRecord);
          throw e;
        }
      });
      if (!allocation.ok) return fail(c, allocation.status, allocation.code, allocation.message, requestId);
      await saveBundle(bundle);
      allocation.allocRecord.status = "completed";
      allocation.allocRecord.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      await saveAllocation(allocation.allocRecord);
      await touchSession(sessionId, bundle.mandate.mandateId);
      return c.json({ ok: true, ...publicBundleView(bundle), channelPublic: bundle.mandate.channel, payerPublic: bundle.mandate.payer, funding, requestId, allocation: { parentMandateId: parentBundle.mandate.mandateId, fencedSeqs: allocation.allocRecord.fencedSeqs, bumpTxHash: allocation.allocRecord.txHash } });
    } finally {
      allocationLocks.delete(parentBundle.mandate.mandateId);
      if (releaseFileLock) await releaseFileLock();
    }
  }
  await saveBundle(bundle);
  await touchSession(sessionId, bundle.mandate.mandateId);
  return c.json({ ok: true, ...publicBundleView(bundle), channelPublic: bundle.mandate.channel, payerPublic: bundle.mandate.payer, funding, requestId });
});
app.get("/api/mandates/:id", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const bundle = getBundle(c.req.param("id"));
  if (!bundle || bundle.sessionId !== sessionId) {
    return fail(c, 404, "MANDATE_NOT_FOUND", "Mandate not found in this session", requestId);
  }
  let recon;
  try {
    recon = await reconcileMandate(bundle.mandate, ledger);
  } catch (e) {
    recon = { error: String(e) };
  }
  return c.json({
    ok: true,
    ...publicBundleView(bundle),
    channelPublic: bundle.mandate.channel,
    payerPublic: bundle.mandate.payer,
    reconciliation: recon,
    receipts: listReceipts(bundle.mandate.mandateId),
    revocations: getRevocations(bundle.mandate.mandateId),
    traces: listTracesForSession(sessionId, bundle.mandate.mandateId, 5)
  });
});
app.post("/api/mandates/:id/execute", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const bundle = getBundle(c.req.param("id"));
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mandate not found in this session", requestId);
  const parsed = await readJson(c, ExecuteBodySchema);
  if (!parsed.ok) return parsed.response;
  const out = await executeSlot(bundle, { ...parsed.data, idemKey: c.req.header("idempotency-key") }, sessionId, requestId);
  return c.json(out.body, out.status);
});
var AgentRunSchema = z3.object({
  mandateId: z3.string().regex(/^[0-9a-f]{64}$/),
  goal: z3.string().min(3).max(400),
  execute: z3.boolean().default(false),
  idempotencyKey: z3.string().min(8).max(128).optional()
});
app.post("/api/agent/run", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const parsed = await readJson(c, AgentRunSchema);
  if (!parsed.ok) return parsed.response;
  const { mandateId, goal, execute, idempotencyKey } = parsed.data;
  const bundle = getBundle(mandateId);
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mandate not found in this session", requestId);
  if (!rateLimit(`agent:${sessionId}`, 12, 6e4)) {
    return fail(c, 429, "RATE_LIMIT_EXCEEDED", "Agent request rate limit", requestId);
  }
  const idemKey = c.req.header("idempotency-key") ?? idempotencyKey;
  if (idemKey) {
    const cached = getIdempotency(`agent:${mandateId}`, idemKey);
    if (cached) return c.json(cached);
  }
  const channelSeq = await ledger.loadAccountSequence(bundle.mandate.channel);
  const usedSlots = listReceipts(mandateId).map((r) => r.slot);
  const revocations = getRevocations(mandateId);
  const anc = await verifyAncestorsAtExecution(bundle.mandate, listBundles(), ledger, revocations);
  const result = await runAgentWorkflow({
    capability: toAgentCapability(bundle),
    goal,
    offers: catalog.listOffers(),
    usedSlots,
    channelSequence: channelSeq,
    ledger,
    traceId: randomUUID2(),
    requestId,
    policyContextExtra: anc.ok ? {} : { parentRevoked: true }
  });
  await saveTrace({ ...result.trace, sessionId, mandateId });
  if (result.trace.status !== "AGENT_PROPOSAL" || !result.decision?.ok || !result.offer) {
    const body2 = { ok: false, status: result.trace.status, trace: result.trace, rejection: result.decision?.ok === false ? result.decision : void 0, ai_generated: result.trace.aiGenerated, requestId };
    return c.json(body2, result.trace.status === "AGENT_PROVIDER_UNAVAILABLE" || result.trace.status === "AGENT_TIMEOUT" ? 503 : 400);
  }
  if (!execute) {
    const body2 = { ok: true, status: "AGENT_PROPOSAL", trace: result.trace, offer: result.offer, decision: result.decision, requestId };
    if (idemKey) await saveIdempotency(`agent:${mandateId}`, idemKey, body2);
    return c.json(body2);
  }
  const exec = await executeSlot(bundle, {
    slot: result.decision.slot,
    requestedAmountStroops: result.decision.amountStroops,
    requestedDestination: result.decision.destination,
    offerId: result.offer.offerId
  }, sessionId, requestId);
  const execJson = exec.body;
  const body = {
    ...execJson,
    ai_generated: true,
    executionMode: "ai_tool_call",
    status: execJson.ok ? "DELIVERED_AND_VERIFIED" : "EXECUTION_FAILED",
    trace: result.trace
  };
  if (idemKey && execJson.ok) await saveIdempotency(`agent:${mandateId}`, idemKey, body);
  return c.json(body, exec.status);
});
app.post("/api/mandates/:id/revoke", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const parsed = await readJson(c, z3.object({ cascade: z3.boolean().default(true), idempotencyKey: z3.string().min(8).max(128).optional() }));
  if (!parsed.ok) return parsed.response;
  const bundle = getBundle(c.req.param("id"));
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mandate not found in this session", requestId);
  const idemKey = c.req.header("idempotency-key") ?? parsed.data.idempotencyKey;
  if (idemKey) {
    const cached = getIdempotency(`revoke:${bundle.mandate.mandateId}`, idemKey);
    if (cached) return c.json(cached);
  }
  const owned = listBundlesForSession(sessionId);
  const plan = parsed.data.cascade ? planCascadeRevocations(bundle.mandate.mandateId, owned, MAX_ATOMIC_REVOKE_OPS) : planCascadeRevocations(bundle.mandate.mandateId, [bundle], MAX_ATOMIC_REVOKE_OPS);
  if (plan.cycleDetected) return fail(c, 400, "DELEGATION_WIDENING", "Delegation cycle detected; no revocation submitted", requestId);
  if (plan.tooLarge) {
    return fail(c, 400, "TREE_TOO_LARGE", `Full cascade exceeds atomic Stellar limit (${MAX_ATOMIC_REVOKE_OPS} ops); nothing submitted`, requestId);
  }
  return withChannelLock(bundle.mandate.channel, async () => {
    let rev;
    try {
      rev = plan.entries.length === 1 ? await revokeMandate(plan.entries[0].channel, plan.entries[0].channelSecret, plan.entries[0].bumpTo, ledger) : await revokeTree(plan.entries.map((e) => ({ channel: e.channel, channelSecret: e.channelSecret, bumpTo: e.bumpTo })), ledger);
    } catch (e) {
      return fail(c, 502, "NETWORK_ERROR", e instanceof Error ? e.message : String(e), requestId);
    }
    for (const e of plan.entries) {
      await saveRevocation({
        mandateId: e.mandateId,
        txHash: rev.hash,
        ledger: rev.ledger,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        bumpTo: e.bumpTo,
        channel: e.channel
      });
    }
    let recon;
    try {
      recon = await reconcileMandate(bundle.mandate, ledger);
    } catch {
      recon = void 0;
    }
    const body = {
      ok: true,
      revocations: plan.entries.map((e) => ({ mandateId: e.mandateId, channel: e.channel, bumpTo: e.bumpTo, txHash: rev.hash, ledger: rev.ledger })),
      atomic: plan.entries.length > 1,
      reconciliation: recon,
      requestId
    };
    if (idemKey) await saveIdempotency(`revoke:${bundle.mandate.mandateId}`, idemKey, body);
    return c.json(body);
  });
});
app.post("/api/mandates/:id/attack", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const bundle = getBundle(c.req.param("id"));
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mandate not found in this session", requestId);
  if (!rateLimit(`attack:${sessionId}`, 10, 6e4)) {
    return fail(c, 429, "RATE_LIMIT_EXCEEDED", "Attack suite rate limit reached", requestId);
  }
  const proof = await loadProofSummary();
  const replay = proof?.replay;
  const report = await runAttackSuite({
    capability: toAgentCapability(bundle),
    bundle,
    ledger,
    receipts: listReceipts(bundle.mandate.mandateId),
    now: Math.floor(Date.now() / 1e3),
    allowTestnetReplay: false,
    liveReplayEvidence: replay ? {
      status: replay.horizonCode === "tx_bad_seq" ? "EXECUTED_AND_BLOCKED" : "SKIPPED",
      txHash: replay.hash,
      horizonCode: replay.horizonCode,
      note: `Separate live testnet proof: ${replay.horizonCode ?? "unavailable"} (evidence/testnet/proof.json)`
    } : void 0
  });
  return c.json({ ...report, requestId });
});
app.post("/api/verify", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  if (!rateLimit(`verify:${sessionId}`, 20, 6e4)) {
    return fail(c, 429, "RATE_LIMIT_EXCEEDED", "Verification rate limit reached", requestId);
  }
  const parsed = await readJson(c, z3.object({
    receipt: z3.record(z3.string(), z3.unknown()),
    mandateId: z3.string().regex(/^[0-9a-f]{64}$/)
  }));
  if (!parsed.ok) return parsed.response;
  const b = getBundle(parsed.data.mandateId);
  if (!b || b.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mandate not found in this session", requestId);
  const mandate = b.mandate;
  const result = await verifyReceipt(parsed.data.receipt, mandate, ledger, {
    expectedAuditorPublicKey: AUDITOR_PUB,
    expectedOwnerPublicKey: OWNER_PUB
  });
  return c.json({ ...result, requestId });
});
app.get("/api/receipts", (c) => {
  const { id: sessionId } = getSession2(c);
  const ids = new Set(listBundlesForSession(sessionId).map((b) => b.mandate.mandateId));
  return c.json(listReceipts().filter((r) => ids.has(r.mandateId)));
});
app.get("/api/provider/offers", (c) => c.json({
  offers: catalog.listOffers(),
  providerAddress: primaryProvider.providerAddress,
  providers: catalog.providers.map((p) => ({ providerId: p.providerId, providerPublicKey: p.providerPublicKey, providerAddress: p.providerAddress, offerId: p.offer.offerId }))
}));
app.get("/api/traces", (c) => {
  const { id: sessionId } = getSession2(c);
  void sessionId;
  return c.json(listTracesForSession(sessionId, void 0, 10));
});
app.get("/api/evidence", async (c) => c.json({ proof: await loadProofSummary() }));
var MissionGoalSchema = z3.object({ goal: z3.string().min(3).max(400) });
function missionView(mission, sessionId) {
  const bundle = mission.mandateId ? getBundle(mission.mandateId) : void 0;
  return {
    ok: true,
    mission,
    traces: listTracesForSession(sessionId, void 0, 50).filter((t) => mission.traceIds.includes(t.traceId)),
    bundle: bundle ? publicBundleView(bundle) : void 0,
    requestId: void 0
  };
}
app.get("/api/missions", (c) => {
  const { id: sessionId } = getSession2(c);
  return c.json({ missions: listMissionsForSession(sessionId) });
});
app.get("/api/mission/:id", (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const mission = getMission(c.req.param("id"));
  if (!mission || mission.sessionId !== sessionId) {
    return fail(c, 404, "MANDATE_NOT_FOUND", "Mission not found in this session", requestId);
  }
  return c.json({ ...missionView(mission, sessionId), requestId });
});
app.post("/api/mission/run", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  if (!rateLimit(`mission:${sessionId}`, 6, 10 * 6e4) || !rateLimit("mission:global", ledger.network === "fixture" ? 100 : 24, 10 * 6e4)) {
    return fail(c, 429, "RATE_LIMIT_EXCEEDED", "Mission creation limit reached (testnet funding protection)", requestId);
  }
  const parsed = await readJson(c, MissionGoalSchema);
  if (!parsed.ok) return parsed.response;
  const result = await missionRunner.runFull(parsed.data.goal, sessionId, requestId);
  const status = result.ok ? 200 : result.error?.status ?? 500;
  return c.json({ ...missionView(result.mission, sessionId), steps: result.steps, error: result.error, requestId }, status);
});
app.post("/api/mission/start", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const parsed = await readJson(c, MissionGoalSchema);
  if (!parsed.ok) return parsed.response;
  const result = await missionRunner.discover(parsed.data.goal, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), requestId }, result.ok ? 200 : result.status);
});
app.post("/api/mission/:id/authorize", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const mission = getMission(c.req.param("id"));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mission not found in this session", requestId);
  const result = await missionRunner.authorize(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), requestId }, result.ok ? 200 : result.status);
});
app.post("/api/mission/:id/purchase", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const mission = getMission(c.req.param("id"));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mission not found in this session", requestId);
  const result = await missionRunner.purchase(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), execution: result.execution, audit: result.audit, requestId }, result.ok ? 200 : result.status);
});
app.post("/api/mission/:id/overrun", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const mission = getMission(c.req.param("id"));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mission not found in this session", requestId);
  const result = await missionRunner.attemptOverrun(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), blocked: result.blocked, code: result.code, message: result.message, requestId }, result.ok ? 200 : 409);
});
app.post("/api/mission/:id/revoke", async (c) => {
  const requestId = c.get("requestId");
  const { id: sessionId } = getSession2(c);
  const mission = getMission(c.req.param("id"));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, "MANDATE_NOT_FOUND", "Mission not found in this session", requestId);
  const result = await missionRunner.revoke(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), requestId }, result.ok ? 200 : 409);
});
var WEB_DIR = join(process.cwd(), "src", "web");
async function resolveWebFile(p) {
  const candidate = join(WEB_DIR, p === "/" ? "index.html" : p.slice(1));
  if (!candidate.startsWith(WEB_DIR)) return null;
  try {
    await stat(candidate);
    return candidate;
  } catch {
    if (!extname(candidate)) {
      const withHtml = candidate + ".html";
      if (withHtml.startsWith(WEB_DIR)) {
        try {
          await stat(withHtml);
          return withHtml;
        } catch {
          return null;
        }
      }
    }
    return null;
  }
}
app.get("*", async (c) => {
  const p = c.req.path;
  if (p.startsWith("/api/")) return fail(c, 404, "NOT_FOUND", "Not found", c.get("requestId"));
  const filePath = await resolveWebFile(p);
  if (!filePath) return fail(c, 404, "NOT_FOUND", "Not found", c.get("requestId"));
  try {
    const content = await readFile2(filePath);
    const mime = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };
    return new Response(content, { headers: { "Content-Type": mime[extname(filePath).toLowerCase()] ?? "application/octet-stream" } });
  } catch {
    return fail(c, 404, "NOT_FOUND", "Not found", c.get("requestId"));
  }
});
function toNodeRequest(req) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (v !== void 0) headers[k] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return new Request(url.toString(), {
    method: req.method ?? "GET",
    headers,
    duplex: "half",
    body: req.method === "GET" || req.method === "HEAD" ? null : req
  });
}
async function respond(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}
var server = createServer(async (req, res) => {
  try {
    await respond(res, await app.fetch(toNodeRequest(req)));
  } catch (err) {
    if (res.writableEnded) return;
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, code: "NETWORK_ERROR", message: String(err).slice(0, 300) }));
  }
});
process.on("SIGTERM", async () => {
  await flush();
  server.close();
  process.exit(0);
});
process.on("SIGINT", async () => {
  await flush();
  server.close();
  process.exit(0);
});
async function start() {
  const store = await initStore();
  console.log(`[cordon] identities distinct: owner=${OWNER_PUB} auditor=${AUDITOR_PUB} provider=${PROVIDER_PUB}`);
  console.log(`[cordon] store ready (restored=${store.restored})`);
  if (ledger.network === "stellar-testnet") {
    const funded = await ensureProviderFunded();
    console.log(`[cordon] catalog providers funded=${funded}: ${catalog.providers.map((p) => `${p.offer.offerId}=${p.providerAddress}`).join(", ")}`);
  }
  await new Promise((resolve) => server.listen(PORT, () => {
    console.log(`Cordon API listening on http://127.0.0.1:${PORT} (mode=${ledger.network})`);
    resolve();
  }));
  return server;
}
var isDirect = process.argv[1] && /server\.ts$/.test(process.argv[1]);
if (isDirect) start().catch((e) => {
  console.error("[cordon] startup failed", e);
  process.exit(1);
});
export {
  app,
  catalog,
  executeSlot,
  ledger,
  missionRunner,
  start
};
