/**
 * CORDON — frontend controller
 * Vanilla JS. No framework. Talks to the real local API only.
 * Never fabricates hashes, txs, signatures, or AI results.
 */

const $ = (id) => document.getElementById(id);

// Which page of the site we are on (real routes, one document per page).
function pageKey() {
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  const map = { '/': 'overview', '/limits': 'mandates', '/buy': 'agent', '/test': 'lab', '/receipts': 'receipts', '/mission': 'mission' };
  return map[path] || 'overview';
}

const PAGE = pageKey();

const state = {
  meta: null,
  health: null,
  mandates: [],
  active: null,          // full mandate detail from GET /api/mandates/:id
  selectedMandateId: null,
  activeReceipt: null,   // latest settlement receipt (from execution or detail)
  activeVerification: null,
  activeDelivery: null,
  activeTrace: null,
  attackReport: null,
  offers: [],
  busy: {
    issue: false,
    agent: false,
    manual: false,
    revoke: false,
    attacks: false,
    verify: false,
  },
};

const TRACE_STAGES = [
  'INTENT',
  'OFFER DISCOVERED',
  'MANDATE INSPECTED',
  'AGENT PROPOSAL',
  'POLICY APPROVED',
  'STELLAR SUBMITTED',
  'HORIZON CONFIRMATION',
  'RESOURCE DELIVERED',
  'RECEIPT VERIFIED',
];

// Map real backend trace/status signals to stage states.
function deriveStageStates(trace, executionResult) {
  const states = {};
  for (const s of TRACE_STAGES) states[s] = 'pending';

  if (!trace && !executionResult) return states;

  const stageNames = new Set((trace?.stages || []).map((s) => String(s.name || '').toUpperCase()));
  const hasTool = (name) => (trace?.toolCalls || []).some((t) => String(t.tool || '').toLowerCase() === name);
  const status = String(trace?.status || executionResult?.status || '').toUpperCase();

  // INTENT
  if (trace?.intent || status) states['INTENT'] = 'done';

  // OFFER DISCOVERED
  if (hasTool('list_offers') || stageNames.has('LIST OFFERS')) states['OFFER DISCOVERED'] = 'done';

  // MANDATE INSPECTED
  if (hasTool('inspect_available_slots') || hasTool('check_payment_status') || stageNames.has('INSPECT AVAILABLE SLOTS') || stageNames.has('MANDATE INSPECTED') || stageNames.has('CHECK PAYMENT STATUS')) {
    states['MANDATE INSPECTED'] = 'done';
  }

  // AGENT PROPOSAL
  if (trace?.proposal || status === 'AGENT_PROPOSAL' || stageNames.has('POLICY APPROVED') || stageNames.has('POLICY ENGINE')) {
    if (status === 'AGENT_INVALID_OUTPUT' || status === 'AGENT_PROVIDER_UNAVAILABLE' || status === 'AGENT_TIMEOUT') {
      states['AGENT PROPOSAL'] = 'error';
    } else if (status === 'AGENT_REFUSED') {
      states['AGENT PROPOSAL'] = 'error';
    } else {
      states['AGENT PROPOSAL'] = 'done';
    }
  }

  // POLICY
  const policyRejected = status === 'POLICY_REJECTED' || (trace?.toolCalls || []).some((t) => t.policyDecision === 'POLICY_REJECTED');
  const policyApproved = stageNames.has('POLICY APPROVED') || (trace?.toolCalls || []).some((t) => t.policyDecision === 'POLICY_APPROVED') || (executionResult && executionResult.ok && (executionResult.executionMode === 'manual' || executionResult.executionMode === 'ai_tool_call'));
  if (policyRejected) states['POLICY APPROVED'] = 'error';
  else if (policyApproved) states['POLICY APPROVED'] = 'done';

  // STELLAR SUBMITTED / HORIZON CONFIRMATION
  const txHash = executionResult?.txHash || executionResult?.receipt?.txHash;
  const verified = executionResult?.verification?.ok === true;
  if (txHash) {
    states['STELLAR SUBMITTED'] = 'done';
    // If we got a verification object back, horizon was consulted; treat as confirmed when ok
    if (verified) states['HORIZON CONFIRMATION'] = 'done';
    else if (executionResult?.verification) states['HORIZON CONFIRMATION'] = 'error';
    else states['HORIZON CONFIRMATION'] = 'done'; // submitted & receipt built; verification may be separate
  } else if (executionResult && executionResult.ok === false && policyApproved) {
    // execution attempted but failed after policy
    states['STELLAR SUBMITTED'] = 'error';
  }

  // Manual execution path: no agent trace but we do have result
  if (!trace && executionResult) {
    states['INTENT'] = 'done';
    states['OFFER DISCOVERED'] = 'pending';
    states['MANDATE INSPECTED'] = 'pending';
    states['AGENT PROPOSAL'] = 'pending';
    if (executionResult.ok) {
      states['POLICY APPROVED'] = 'done';
      if (txHash) { states['STELLAR SUBMITTED'] = 'done'; states['HORIZON CONFIRMATION'] = verified ? 'done' : (executionResult.verification ? 'error' : 'done'); }
    } else if (executionResult.code || executionResult.rejection) {
      states['POLICY APPROVED'] = 'error';
    }
  }

  // RESOURCE DELIVERED
  if (executionResult?.delivery) {
    states['RESOURCE DELIVERED'] = executionResult.delivery.verification?.ok === false ? 'error' : 'done';
  }

  // RECEIPT VERIFIED
  if (executionResult?.verification?.ok === true) states['RECEIPT VERIFIED'] = 'done';
  else if (executionResult?.verification && executionResult.verification.ok === false) states['RECEIPT VERIFIED'] = 'error';

  // If proposal-only run succeeded
  if (status === 'AGENT_PROPOSAL' && !executionResult?.txHash) {
    // leave post-policy stages pending
  }

  // Provider-unavailable / timeout: mark intent done but proposal failed
  if (status === 'AGENT_PROVIDER_UNAVAILABLE' || status === 'AGENT_TIMEOUT') {
    states['AGENT PROPOSAL'] = 'error';
  }

  return states;
}

function fmtStroops(stroops) {
  if (stroops === undefined || stroops === null || stroops === '') return '—';
  const s = String(stroops);
  if (!/^-?\d+$/.test(s)) return s;
  const sign = s.startsWith('-') ? '-' : '';
  const abs = sign ? s.slice(1) : s;
  const padded = abs.padStart(8, '0');
  const whole = padded.slice(0, -7);
  const frac = padded.slice(-7).replace(/0+$/, '');
  return sign + whole + (frac ? '.' + frac : '') + ' XLM';
}

function fmtTime(isoOrUnix) {
  if (isoOrUnix === undefined || isoOrUnix === null || isoOrUnix === '') return '—';
  if (typeof isoOrUnix === 'number') {
    const ms = isoOrUnix > 1e12 ? isoOrUnix : isoOrUnix * 1000;
    return new Date(ms).toLocaleString();
  }
  const d = new Date(isoOrUnix);
  if (Number.isNaN(d.getTime())) return String(isoOrUnix);
  return d.toLocaleString();
}

function shortHash(value, head = 10, tail = 8) {
  if (!value) return '—';
  const s = String(value);
  if (s.length <= head + tail + 3) return s;
  return s.slice(0, head) + '…' + s.slice(-tail);
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isTxHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function stellarExpertTxUrl(hash) {
  return `https://stellar.expert/explorer/testnet/tx/${encodeURIComponent(hash)}`;
}

function stellarExpertAccountUrl(addr) {
  return `https://stellar.expert/explorer/testnet/account/${encodeURIComponent(addr)}`;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { ok: false, code: 'BAD_RESPONSE', message: text || `HTTP ${res.status}` }; }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.code)) || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast show ${kind ? 'is-' + kind : ''}`.trim();
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { t.classList.remove('show'); }, 2600);
}

function setFeedback(id, msg, kind = '', allowHtml = false) {
  const el = $(id);
  if (!el) return;
  el.className = `inline-feedback ${kind ? 'is-' + kind : ''}`.trim();
  if (allowHtml) el.innerHTML = msg || '';
  else el.textContent = msg || '';
}

function setBusy(key, value) {
  state.busy[key] = value;
  // Reflect on buttons
  const map = {
    issue: $('issueBtn'),
    agent: $('runAgentBtn'),
    manual: $('runManualBtn'),
    revoke: $('revokeBtn'),
    attacks: $('runAttacksBtn'),
    verify: $('verifyBtn'),
  };
  const btn = map[key];
  if (btn) {
    btn.disabled = value || (key === 'revoke' && !state.active);
    btn.classList.toggle('is-loading', value);
  }
  // propose button linked to agent busy
  if (key === 'agent') {
    const p = $('proposeAgentBtn');
    if (p) { p.disabled = value; p.classList.toggle('is-loading', false); }
  }
  syncActionState();
}

function syncActionState() {
  const hasActive = Boolean(state.active && state.active);
  const setDisabled = (id, value) => { const el = $(id); if (el) el.disabled = value; };
  setDisabled('revokeBtn', state.busy.revoke || !hasActive);
  setDisabled('runAgentBtn', state.busy.agent || !hasActive);
  setDisabled('proposeAgentBtn', state.busy.agent || !hasActive);
  setDisabled('runManualBtn', state.busy.manual || !hasActive);
  setDisabled('runAttacksBtn', state.busy.attacks || !hasActive);
  setDisabled('verifyBtn', state.busy.verify || !state.activeReceipt || !hasActive);
  setDisabled('refreshMandateBtn', !state.selectedMandateId);
}

function copyText(text, btn) {
  if (!text) return;
  navigator.clipboard.writeText(text).then(() => {
    if (btn) {
      btn.classList.add('copied');
      const prev = btn.getAttribute('aria-label');
      btn.setAttribute('aria-label', 'Copied');
      setTimeout(() => { btn.classList.remove('copied'); btn.setAttribute('aria-label', prev || 'Copy'); }, 1200);
    }
    toast('Copied to clipboard', 'ok');
  }).catch(() => {
    toast('Copy failed', 'error');
  });
}

function copyBtn(value, label) {
  const safe = esc(value);
  const aria = esc(label || 'Copy value');
  return `<span class="copyable"><span class="copyable-text" title="${safe}">${safe}</span><button type="button" class="copy-btn" data-copy="${safe}" aria-label="${aria}" title="Copy"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="8" width="11" height="12" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M7 16H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.5"/></svg></button></span>`;
}

function hashCell(value, label, isTx = false) {
  if (!value) return '<span class="mono">—</span>';
  const s = String(value);
  if (isTx && isTxHash(s)) {
    return `<span class="copyable"><a class="hash-link mono" href="${stellarExpertTxUrl(s)}" target="_blank" rel="noopener noreferrer" title="${esc(s)}">${esc(shortHash(s, 12, 10))}</a><button type="button" class="copy-btn" data-copy="${esc(s)}" aria-label="${esc(label || 'Copy hash')}" title="Copy"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="8" width="11" height="12" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M7 16H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.5"/></svg></button></span>`;
  }
  return copyBtn(s, label || 'Copy value');
}

function bindCopyButtons(root = document) {
  root.querySelectorAll('[data-copy]').forEach((btn) => {
    if (btn._copyBound) return;
    btn._copyBound = true;
    btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy'), btn));
  });
}

/* ---------- RENDER: META / HEALTH ---------- */

function renderMeta() {
  const meta = state.meta;
  const health = state.health;

  // status pills
  const pill = (id, ok, warnText) => {
    const el = $(id);
    if (!el) return;
    el.className = `pill ${ok === true ? 'pill-ok' : ok === false ? 'pill-bad' : 'pill-muted'}`;
    const label = el.textContent.replace(/^[^\s]+\s*/, '').trim() || id.replace('pill', '');
    // preserve text node: rebuild
  };
  setPill('pillHorizon', health ? (health.horizonReachable === true) : null, 'Horizon');
  setPill('pillAgent', health ? (health.modelAvailable === true) : (meta ? meta.agentProvider?.available : null), 'Agent');
  setPill('pillProvider', health ? (health.providerAvailable === true) : null, 'Provider');

  // testnet badge
  const badge = $('testnetBadge');
  const reachable = health ? health.horizonReachable === true : null;
  if (reachable === false) {
    badge.classList.add('is-offline');
    badge.querySelector('.testnet-badge-text').textContent = 'STELLAR TESTNET · HORIZON UNREACHABLE';
  } else {
    badge.classList.remove('is-offline');
    badge.querySelector('.testnet-badge-text').textContent = 'STELLAR TESTNET · NO MONETARY VALUE';
  }

  // hero aside (only present on the overview page)
  const setText = (id, val) => { const el = $(id); if (el) el.textContent = val; };
  setText('metaMode', meta?.mode || health?.mode || '—');
  setText('metaHorizon', meta?.horizon || health?.horizon || '—');
  setText('metaModel', meta?.agentProvider ? `${meta.agentProvider.kind}/${meta.agentProvider.model}` : (health?.agentModel || '—'));
  setText('metaPolicy', Array.isArray(meta?.policyOrder) ? `${meta.policyOrder.length} ordered guards` : '—');
  const noteParts = [];
  if (meta?.honestNote) noteParts.push(meta.honestNote);
  if (health?.persistenceWarning) noteParts.push(`Persistence: ${health.persistenceWarning}`);
  setText('metaNote', noteParts.join(' ') || '—');

  // Default the payee to the disclosed live provider so the default UI path can
  // settle the provider's offer. Leaving it blank still falls back to the payer
  // account on the server, which the ordered guard correctly rejects.
  const payeeInput = $('issuePayee');
  const providerAddress = meta?.identities?.providerStellarAddress;
  if (payeeInput && providerAddress && !payeeInput.value.trim()) {
    payeeInput.value = providerAddress;
  }

  // agent mode chip
  renderAgentModeChip();

  // footer
  setText('footerNetwork', (meta?.mode || 'stellar-testnet').replace('-', ' '));
  setText('footerBuild', meta ? `mode:${meta.mode}` : '—');
}

function setPill(id, ok, label) {
  const el = $(id);
  if (!el) return;
  const cls = ok === true ? 'pill-ok' : ok === false ? 'pill-bad' : 'pill-muted';
  el.className = `pill ${cls}`;
  el.innerHTML = `<span class="pill-dot"></span>${esc(label)}`;
}

function renderAgentModeChip() {
  const chip = $('agentModeChip');
  if (!chip) return;
  const available = state.health ? state.health.modelAvailable === true : (state.meta?.agentProvider?.available === true);
  if (available) {
    chip.className = 'mode-chip is-ai';
    chip.innerHTML = `<span class="mode-chip-dot"></span><span class="mode-chip-text">Agent: ${esc(state.meta?.agentProvider?.model || state.health?.agentModel || 'ollama')} available</span>`;
  } else {
    chip.className = 'mode-chip is-unavailable';
    chip.innerHTML = `<span class="mode-chip-dot"></span><span class="mode-chip-text">Agent: unavailable (manual path works)</span>`;
  }
}

/* ---------- RENDER: MANDATES ---------- */

function renderMandateSelect() {
  const sel = $('mandateSelect');
  const mandates = state.mandates;
  const current = state.selectedMandateId || '';
  const opts = ['<option value="">No mandate loaded</option>'];
  for (const m of mandates) {
    const id = m.mandateId;
    const label = m.label || 'mandate';
    const short = shortHash(id, 8, 6);
    opts.push(`<option value="${esc(id)}" ${id === current ? 'selected' : ''}>${esc(label)} — ${esc(short)}</option>`);
  }
  sel.innerHTML = opts.join('');
}

function renderMandateDetails() {
  const container = $('mandateDetails');
  const active = state.active;
  if (!active || !active.mandateId) {
    container.innerHTML = `
      <div class="empty-state">
        <p class="empty-title">No mandate selected</p>
        <p class="empty-body">Issue a mandate to generate a sequence-fenced spending window. The details and live slot state will appear here.</p>
      </div>`;
    return;
  }
  const m = active;
  const recon = active.reconciliation || null;
  const rows = [
    ['Mandate ID', hashCell(m.mandateId, 'Copy mandate ID')],
    ['Label', esc(m.label || '—')],
    ['Channel', hashCell(m.channel, 'Copy channel address')],
    ['Payer', hashCell(m.payer, 'Copy payer address')],
    ['Owner key', hashCell(m.ownerPublicKey, 'Copy owner public key')],
    ['Window', `${esc(String(m.windowSize))} slots · base seq ${esc(String(m.baseSeq))}`],
    ['Max time', `${esc(fmtTime(m.maxTime))} <span class="mono" style="color:#555c58">(unix ${esc(String(m.maxTime))})</span>`],
    ['Budget', `${esc(fmtStroops(m.totalBudgetStroops))} <span class="mono" style="color:#555c58">(${esc(String(m.totalBudgetStroops))} stroops)</span>`],
    ['Policy hash', hashCell(m.policyHash, 'Copy policy hash')],
    ['Mode', esc(active.mode || state.meta?.mode || '—')],
  ];
  if (recon && recon.totals) {
    const t = recon.totals;
    const summary = `settled ${t.SETTLED || 0} · pending ${t.PENDING || 0} · fenced ${t.FENCED || 0} · expired ${t.EXPIRED || 0} · anomaly ${t.ANOMALY || 0}`;
    rows.push(['Reconciliation', esc(summary)]);
  }
  if (recon?.channelSequence) {
    rows.push(['Chain seq', `<span class="mono">${esc(String(recon.channelSequence))}</span>${recon.confirmedBumpTo ? ` <span style="color:#a32716">(bump to ${esc(String(recon.confirmedBumpTo))})</span>` : ''}`]);
  }
  container.innerHTML = `
    <div class="detail-grid">
      ${rows.map(([k, v]) => `
        <div class="detail-row">
          <div class="detail-k">${esc(k)}</div>
          <div class="detail-v">${v}</div>
        </div>`).join('')}
    </div>`;
  bindCopyButtons(container);

  // Show delegate block only for parent mandates (no parentMandateId) with unspent slots.
  const delegateBlock = $('delegateBlock');
  const delegateParentId = $('delegateParentId');
  if (delegateBlock && delegateParentId) {
    const m = active;
    const recon = active.reconciliation || null;
    const isParent = !m.parentMandateId;
    const pending = recon?.totals?.PENDING;
    const available = typeof pending === 'number' ? pending : (Array.isArray(m.commitments) ? m.commitments.length : 0);
    if (isParent && available > 0) {
      delegateBlock.style.display = 'block';
      delegateParentId.value = m.mandateId;
      // Default child amount to the parent's per-payment amount
      const perPayment = m.amountsStroops?.[0] || m.maxPerPaymentStroops;
      if (perPayment) {
        const amtInput = $('delegateAmount');
        if (amtInput && !amtInput.value) amtInput.value = (Number(perPayment) / 10_000_000).toFixed(3);
      }
    } else {
      delegateBlock.style.display = 'none';
    }
  }
}

/* ---------- RENDER: SEQUENCE WINDOW ---------- */

function renderSequenceWindow() {
  const container = $('sequenceDiagram');
  const active = state.active;
  if (!active || !active.mandateId) {
    container.innerHTML = `
      <div class="empty-state empty-state-compact">
        <p class="empty-title">Sequence window will render here</p>
        <p class="empty-body">Issue or select a mandate to see its channel, base sequence, and per-slot execution state from reconciliation.</p>
      </div>`;
    return;
  }

  const m = active;
  const recon = active.reconciliation || null;
  const entriesBySlot = new Map();
  if (recon && Array.isArray(recon.entries)) {
    for (const e of recon.entries) entriesBySlot.set(e.slot, e);
  }

  const bumpTo = recon?.confirmedBumpTo || null;
  const bumpTx = recon?.revocationTxHash || null;
  const channelSeq = recon?.channelSequence || '—';

  const slotCards = (m.commitments || []).map((c) => {
    const entry = entriesBySlot.get(c.slot);
    const stateName = (entry?.state || 'PENDING').toUpperCase();
    const cls = stateClass(stateName);
    const badgeCls = badgeClass(stateName);
    const displayState = displayStateName(stateName);
    const txHash = entry?.txHash || null;
    const txCell = txHash ? `<a class="hash-link mono" href="${stellarExpertTxUrl(txHash)}" target="_blank" rel="noopener noreferrer" title="${esc(txHash)}">${esc(shortHash(txHash, 10, 8))}</a>` : '<span class="mono" style="color:#7a807c">—</span>';
    const bumpNote = (stateName === 'FENCED' && bumpTo) ? `<div class="seq-field"><span class="seq-field-k">Fence</span><span class="seq-field-v mono">bumpTo ${esc(String(bumpTo))}</span></div>` : '';

    return `
      <article class="seq-slot ${cls}" data-slot="${esc(String(c.slot))}" data-state="${esc(stateName)}">
        <div class="seq-slot-top">
          <div>
            <div class="seq-slot-id">S+${esc(String(c.slot))} · SLOT ${esc(String(c.slot))}</div>
            <span class="seq-slot-seq">seq ${esc(String(c.seq))}</span>
          </div>
          <span class="slot-badge ${badgeCls}">${esc(displayState)}</span>
        </div>
        <div class="seq-slot-fields">
          <div class="seq-field">
            <span class="seq-field-k">Amount (fixed)</span>
            <span class="seq-field-v">${esc(fmtStroops(c.amountStroops))}</span>
          </div>
          <div class="seq-field">
            <span class="seq-field-k">Destination (fixed)</span>
            <div class="seq-field-v">${copyBtn(c.destination, 'Copy destination')}</div>
          </div>
          <div class="seq-field">
            <span class="seq-field-k">Expiry (maxTime)</span>
            <span class="seq-field-v">${esc(fmtTime(m.maxTime))}</span>
          </div>
          <div class="seq-field">
            <span class="seq-field-k">Commitment hash</span>
            <div class="seq-field-v">${copyBtn(c.commitmentHash, 'Copy commitment hash')}</div>
          </div>
          <div class="seq-field">
            <span class="seq-field-k">Tx</span>
            <span class="seq-field-v">${txCell}</span>
          </div>
          ${bumpNote}
        </div>
      </article>`;
  }).join('');

  const fenceBanner = bumpTo ? `
    <div class="seq-fence-line">
      <div>
        <p class="seq-fence-title">Sequence fence active</p>
        <p class="seq-fence-body">Confirmed <code class="mono">BumpSequence</code> target <span class="mono">${esc(String(bumpTo))}</span> on channel <span class="mono">${esc(shortHash(m.channel, 8, 8))}</span>. Any slot with seq ≤ bump target is permanently invalid. Settled slots remain settled.</p>
      </div>
      <div>
        ${bumpTx ? `<a class="hash-link mono" href="${stellarExpertTxUrl(bumpTx)}" target="_blank" rel="noopener noreferrer">Revocation tx ${esc(shortHash(bumpTx, 8, 8))}</a>` : ''}
      </div>
    </div>` : '';

  container.innerHTML = `
    <div class="seq-channel">
      <div class="seq-channel-left">
        <div class="seq-channel-label">Channel account</div>
        <div class="seq-channel-address">
          <a class="hash-link mono" href="${stellarExpertAccountUrl(m.channel)}" target="_blank" rel="noopener noreferrer" title="${esc(m.channel)}">${esc(m.channel)}</a>
        </div>
      </div>
      <div class="seq-channel-meta">
        <div class="seq-meta-item">
          <span class="seq-meta-k">Base sequence</span>
          <span class="seq-meta-v">${esc(String(m.baseSeq))}</span>
        </div>
        <div class="seq-meta-item">
          <span class="seq-meta-k">Chain sequence</span>
          <span class="seq-meta-v">${esc(String(channelSeq))}</span>
        </div>
        <div class="seq-meta-item">
          <span class="seq-meta-k">Fence (bump to)</span>
          <span class="seq-meta-v ${bumpTo ? 'accent' : ''}">${bumpTo ? esc(String(bumpTo)) : 'none'}</span>
        </div>
        <div class="seq-meta-item">
          <span class="seq-meta-k">Window</span>
          <span class="seq-meta-v">${esc(String(m.windowSize))} slots</span>
        </div>
      </div>
    </div>
    <div class="seq-track" aria-label="Slot sequence window">
      ${slotCards}
    </div>
    ${fenceBanner}
  `;
}

function stateClass(stateName) {
  switch (stateName) {
    case 'SETTLED': return 'state-settled';
    case 'FENCED': return 'state-fenced';
    case 'EXPIRED': return 'state-expired';
    case 'ANOMALY': return 'state-anomaly';
    case 'PENDING': default: return 'state-available';
  }
}
function badgeClass(stateName) {
  switch (stateName) {
    case 'SETTLED': return 'slot-badge-settled';
    case 'FENCED': return 'slot-badge-fenced';
    case 'EXPIRED': return 'slot-badge-expired';
    case 'ANOMALY': return 'slot-badge-anomaly';
    case 'PENDING': default: return 'slot-badge-available';
  }
}
function displayStateName(stateName) {
  switch (stateName) {
    case 'SETTLED': return 'SETTLED';
    case 'FENCED': return 'FENCED';
    case 'EXPIRED': return 'EXPIRED';
    case 'ANOMALY': return 'ANOMALY';
    case 'PENDING': default: return 'AVAILABLE';
  }
}

/* ---------- RENDER: TRACE / AGENT ---------- */

function renderTrace() {
  const trace = state.activeTrace;
  const result = state.lastExecutionResult || null;
  const stages = deriveStageStates(trace, result);
  const container = $('traceStages');

  container.innerHTML = TRACE_STAGES.map((name) => {
    const st = stages[name] || 'pending';
    const icon = st === 'done' ? '✓' : st === 'error' ? '×' : st === 'active' ? '•' : '·';
    const label = st === 'done' ? 'done' : st === 'error' ? 'blocked' : st === 'active' ? 'active' : 'pending';
    return `
      <li class="trace-stage is-${st}">
        <span class="stage-icon" aria-hidden="true">${icon}</span>
        <span class="stage-name">${esc(name)}</span>
        <span class="stage-state">${esc(label)}</span>
      </li>`;
  }).join('');

  // meta
  const meta = $('traceMeta');
  if (!trace && !result) {
    meta.textContent = 'No run yet';
  } else {
    const bits = [];
    if (trace?.aiGenerated === true) bits.push('AI tool-call');
    else if (trace?.aiGenerated === false && trace) bits.push('no AI execution');
    if (result?.executionMode === 'manual') bits.push('manual execution');
    else if (result?.executionMode === 'ai_tool_call') bits.push('AI-initiated execution');
    if (trace?.status) bits.push(`status: ${trace.status}`);
    if (result?.status && !trace?.status) bits.push(`status: ${result.status}`);
    meta.textContent = bits.join(' · ') || 'Run recorded';
  }

  renderToolCalls();
  renderTraceDetail();
  renderRunModeChip();
}

function renderRunModeChip() {
  const chip = $('agentModeChip');
  if (!chip) return;
  const trace = state.activeTrace;
  const res = state.lastExecutionResult;
  if (!trace && !res) {
    renderAgentModeChip();
    return;
  }
  if (trace?.aiGenerated === true) {
    chip.className = 'mode-chip is-ai';
    chip.innerHTML = `<span class="mode-chip-dot"></span><span class="mode-chip-text">AI tool-call · ${esc(trace.model || 'model')}</span>`;
  } else if (res?.executionMode === 'manual' || (!trace && res)) {
    chip.className = 'mode-chip is-manual';
    chip.innerHTML = `<span class="mode-chip-dot"></span><span class="mode-chip-text">Manual · policy-enforced</span>`;
  } else {
    chip.className = 'mode-chip is-unavailable';
    const st = trace?.status || 'no AI execution';
    chip.innerHTML = `<span class="mode-chip-dot"></span><span class="mode-chip-text">Agent: ${esc(st)}</span>`;
  }
}

function renderTraceDetail() {
  // Place detail after trace-stages if present
  let detail = document.getElementById('traceDetail');
  if (!detail) {
    detail = document.createElement('div');
    detail.id = 'traceDetail';
    detail.className = 'trace-detail';
    $('traceStages').insertAdjacentElement('afterend', detail);
  }
  const trace = state.activeTrace;
  const result = state.lastExecutionResult || null;
  if (!trace && !result) {
    detail.innerHTML = '<span style="color:#555c58">Run the agent or execute a slot manually to see a real execution trace.</span>';
    return;
  }
  const rows = [];
  if (trace) {
    rows.push(['Mode', trace.aiGenerated ? 'AI tool-call (real model output)' : 'No AI tool-call execution']);
    rows.push(['Model', trace.model || '—']);
    rows.push(['Model digest', trace.modelDigest || 'unavailable']);
    rows.push(['Trace ID', trace.traceId || '—']);
    rows.push(['Status', trace.status || '—']);
    if (trace.proposal) {
      rows.push(['Proposal', `offer ${trace.proposal.offerId}, slot ${trace.proposal.slot}, ${fmtStroops(trace.proposal.amountStroops)} → ${shortHash(trace.proposal.destination, 8, 8)}`]);
      if (trace.proposal.reasoning) rows.push(['Reasoning', trace.proposal.reasoning]);
    }
  }
  if (result) {
    rows.push(['Execution', result.executionMode || (result.ok ? 'manual' : '—')]);
    if (result.txHash) rows.push(['Tx hash', result.txHash]);
    if (result.ledger) rows.push(['Ledger', String(result.ledger)]);
    if (result.error) rows.push(['Error', String(result.error)]);
  }
  detail.innerHTML = `<div class="trace-detail-grid">${rows.map(([k, v]) => `
    <div class="trace-detail-k">${esc(k)}</div>
    <div class="trace-detail-v ${k.toLowerCase().includes('hash') || k.toLowerCase().includes('digest') || k.toLowerCase().includes('id') ? 'mono' : ''}">${k === 'Tx hash' && isTxHash(v) ? `<a class="hash-link" href="${stellarExpertTxUrl(v)}" target="_blank" rel="noopener noreferrer">${esc(shortHash(v, 14, 10))}</a>` : esc(String(v))}</div>
  `).join('')}</div>`;
}

function renderToolCalls() {
  const container = $('toolCalls');
  const trace = state.activeTrace;
  const calls = trace?.toolCalls || [];
  $('toolMeta').textContent = calls.length ? `${calls.length} call${calls.length === 1 ? '' : 's'}` : '—';

  if (!calls.length) {
    container.innerHTML = `
      <div class="empty-state empty-state-compact">
        <p class="empty-title">No tool calls yet</p>
        <p class="empty-body">Run the agent to see real tool names, inputs, results, latency, and model identity. Manual execution does not invoke the model.</p>
      </div>`;
    return;
  }

  container.innerHTML = calls.map((c) => {
    const inputStr = safeJson(c.input);
    const resultStr = safeJson(c.result);
    const decision = c.policyDecision ? String(c.policyDecision) : '';
    const decisionCls = decision.includes('APPROVED') ? 'ok' : (decision.includes('REJECTED') || decision.includes('INVALID') || decision.includes('REFUSED')) ? 'bad' : '';
    const latency = typeof c.latencyMs === 'number' ? `${c.latencyMs} ms` : '—';
    const actor = c.actor || '—';
    return `
      <article class="tool-card">
        <div class="tool-card-head">
          <div class="tool-name">${esc(c.tool || 'tool')}</div>
          <div class="tool-meta">${esc(latency)}<br><span title="${esc(actor)}">${esc(shortHash(actor, 28, 10))}</span></div>
        </div>
        <div class="tool-io">
          <div class="tool-io-block">
            <span class="tool-io-label">Input</span>
            <pre class="tool-io-pre">${esc(inputStr)}</pre>
          </div>
          <div class="tool-io-block">
            <span class="tool-io-label">Result</span>
            <pre class="tool-io-pre">${esc(resultStr)}</pre>
          </div>
        </div>
        ${decision ? `<span class="tool-decision ${decisionCls}">${esc(decision)}</span>` : ''}
      </article>`;
  }).join('');
}

function safeJson(value) {
  if (value === undefined) return '—';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

/* ---------- RENDER: ATTACKS ---------- */

function renderAttackSummary(report) {
  const set = (id, val) => { const el = $(id); if (el) el.textContent = val === undefined || val === null ? '—' : String(val); };
  if (!report) {
    set('sumTotal', '—'); set('sumBlocked', '—'); set('sumFailed', '—'); set('sumSkipped', '—'); set('sumExecuted', '—');
    return;
  }
  set('sumTotal', report.total ?? '—');
  set('sumBlocked', report.blockedCount ?? '—');
  set('sumFailed', report.failedCount ?? '—');
  set('sumSkipped', report.skippedCount ?? '—');
  // "executed" in the summary = attacks actually run (blocked + failed + error)
  set('sumExecuted', report.executedCount ?? '—');
}

function renderAttacks() {
  const report = state.attackReport;
  renderAttackSummary(report);
  const body = $('attacksBody');
  if (!report || !Array.isArray(report.attacks) || report.attacks.length === 0) {
    body.innerHTML = '<tr class="empty-row"><td colspan="6">Run the attack suite against an active mandate to see results.</td></tr>';
    return;
  }

  body.innerHTML = report.attacks.map((a) => {
    const status = (a.status || '').toUpperCase();
    const statusTags = buildStatusTags(status, a.blocked);
    const proof = buildProofNote(a);
    return `
      <tr>
        <td>
          <div class="attack-name">${esc(a.name || a.id || '—')}</div>
          <div class="attack-id">${esc(a.id || '')}</div>
        </td>
        <td>${esc(a.category || '—')}</td>
        <td>${statusTags}</td>
        <td><span class="code-pill">${esc(a.expectedCode || '—')}</span></td>
        <td><span class="code-pill">${esc(a.actualCode || '—')}</span></td>
        <td><div class="proof-note ${proof.muted ? 'muted' : ''}">${proof.html}</div></td>
      </tr>`;
  }).join('');
  bindCopyButtons(body);
}

function buildStatusTags(status, blocked) {
  // Honest labeling: show the actual status. Never show SKIPPED as BLOCKED.
  const tags = [];
  if (status === 'EXECUTED_AND_BLOCKED') {
    tags.push('<span class="status-tag executed">EXECUTED</span>');
    tags.push('<span class="status-tag blocked">BLOCKED</span>');
  } else if (status === 'EXECUTED_AND_NOT_BLOCKED') {
    tags.push('<span class="status-tag executed">EXECUTED</span>');
    tags.push('<span class="status-tag failed">NOT BLOCKED</span>');
  } else if (status === 'SKIPPED') {
    tags.push('<span class="status-tag skipped">SKIPPED</span>');
  } else if (status === 'ERROR') {
    tags.push('<span class="status-tag error">ERROR</span>');
  } else {
    tags.push(`<span class="status-tag">${esc(status || 'UNKNOWN')}</span>`);
  }
  return tags.join(' ');
}

function buildProofNote(a) {
  const parts = [];
  if (a.onChainProof && isTxHash(a.onChainProof)) {
    parts.push(`On-chain proof: <a class="hash-link mono" href="${stellarExpertTxUrl(a.onChainProof)}" target="_blank" rel="noopener noreferrer">${esc(shortHash(a.onChainProof, 10, 8))}</a>`);
  } else if (a.onChainProof) {
    parts.push(`On-chain proof: <span class="mono">${esc(String(a.onChainProof))}</span>`);
  }
  const ev = a.evidence;
  if (ev && typeof ev === 'object') {
    if (ev.note) parts.push(esc(String(ev.note)));
    if (ev.horizonCode && !parts.some(p => p.includes(ev.horizonCode))) parts.push(`Horizon code: <span class="mono">${esc(String(ev.horizonCode))}</span>`);
    if (ev.revocationHash && isTxHash(ev.revocationHash) && !String(a.onChainProof || '').includes(ev.revocationHash)) {
      parts.push(`Revocation: <a class="hash-link mono" href="${stellarExpertTxUrl(ev.revocationHash)}" target="_blank" rel="noopener noreferrer">${esc(shortHash(ev.revocationHash, 10, 8))}</a>`);
    }
    if (ev.replayError) parts.push(`Replay: <span class="mono">${esc(String(ev.replayError))}</span>`);
    if (ev.txHash && isTxHash(ev.txHash) && !parts.length) {
      parts.push(`Tx: <a class="hash-link mono" href="${stellarExpertTxUrl(ev.txHash)}" target="_blank" rel="noopener noreferrer">${esc(shortHash(ev.txHash, 10, 8))}</a>`);
    }
  }
  if (!parts.length) return { html: '<span class="muted">—</span>', muted: true };
  return { html: parts.join('<br>'), muted: false };
}

/* ---------- RENDER: RECEIPT / VERIFICATION ---------- */

function renderReceipt() {
  const container = $('receiptSummary');
  const meta = $('receiptMeta');
  const r = state.activeReceipt;
  if (!r) {
    meta.textContent = 'No receipt yet';
    container.innerHTML = `
      <div class="empty-state empty-state-compact">
        <p class="empty-title">No settlement receipt</p>
        <p class="empty-body">Execute a slot (manually or via the agent). The receipt, hashes, and on-chain links will appear here.</p>
      </div>`;
    return;
  }
  meta.textContent = `slot ${r.slot} · ledger ${r.ledger}`;

  const rows = [
    ['Receipt ID', hashCell(r.receiptId, 'Copy receipt ID')],
    ['Tx hash', hashCell(r.txHash, 'Copy tx hash', true)],
    ['Ledger', `<span class="mono">${esc(String(r.ledger))}</span>`],
    ['Slot / seq', `<span class="mono">${esc(String(r.slot))} / ${esc(String(r.seq))}</span>`],
    ['Amount', `${esc(fmtStroops(r.amountStroops))} <span class="mono subtle-note">(${esc(String(r.amountStroops))} stroops)</span>`],
    ['Asset', `${esc(r.asset || (state.active?.asset) || 'XLM')}`],
    ['Destination', hashCell(r.destination, 'Copy destination')],
    ['Channel', hashCell(r.channel, 'Copy channel')],
    ['Commitment', hashCell(r.commitmentHash, 'Copy commitment hash')],
    ['MemoHash bind', `<span class="mono">tx memo = commitment hash</span> <span class="subtle-note">(checked on Horizon)</span>`],
    ['Owner signer', hashCell(r.channel ? (state.active?.ownerPublicKey || '—') : '—', 'Copy owner public key')],
    ['Auditor signer', `<span class="auditor-note">Cordon service auditor attestation (service-side attestation, not the owner signature or a neutral external authority)</span>${hashCell(r.auditorPublicKey || '—', 'Copy auditor public key')}`],
    ['Settled at', esc(fmtTime(r.createdAt))],
  ];

  const receiptOk = state.activeVerification ? state.activeVerification.ok : null;
  container.innerHTML = `
    <div class="receipt-ticket-head">
      <span class="receipt-ticket-brand">CORDON · SETTLEMENT RECEIPT</span>
      <span class="receipt-ticket-status ${receiptOk === true ? 'is-ok' : receiptOk === false ? 'is-bad' : ''}">${receiptOk === true ? 'VERIFIED' : receiptOk === false ? 'FAILED' : 'UNVERIFIED'}</span>
    </div>
    <div class="receipt-grid">
      ${rows.map(([k, v]) => `
        <div class="receipt-k">${esc(k)}</div>
        <div class="receipt-v">${v}</div>
      `).join('')}
    </div>`;
  bindCopyButtons(container);
}

function renderVerification() {
  const container = $('verifyChecks');
  const meta = $('verifyMeta');
  const v = state.activeVerification;
  if (!v) {
    meta.textContent = 'Not verified';
    container.innerHTML = `
      <div class="empty-state empty-state-compact">
        <p class="empty-title">No verification run</p>
        <p class="empty-body">Run verification to see each check, pass/fail, and the ledger fact used.</p>
      </div>`;
    return;
  }

  meta.textContent = v.ok ? 'All checks passed' : `Failed (${(v.errors || []).length} error${(v.errors || []).length === 1 ? '' : 's'})`;
  meta.style.color = v.ok ? '#a9e7ab' : '#ff9d9d';

  const checks = Array.isArray(v.checks) ? v.checks : [];
  const r = state.activeReceipt || {};
  const rows = checks.map((c) => {
    const pass = c.ok === true;
    const icon = pass ? '✓' : '×';
    const cls = pass ? 'pass' : 'fail';
    const label = humanCheckName(c.name);
    let detail = c.detail ? esc(c.detail) : '';
    if (!detail) {
      if (c.name === 'channelAndSequence' && r.channel) detail = `channel ${esc(shortHash(r.channel, 8, 8))} · seq ${esc(String(r.seq))}`;
      else if (c.name === 'memoHashCommitment' && r.commitmentHash) detail = `commitment ${esc(shortHash(r.commitmentHash, 12, 12))} compared to Horizon MemoHash`;
      else if (c.name === 'paymentOperationExact' && r.destination) detail = `dest ${esc(shortHash(r.destination, 8, 8))} · amount ${esc(fmtStroops(r.amountStroops))} · asset native XLM`;
      else if (c.name === 'ledgerTxExists' && r.txHash) detail = `ledger ${esc(String(r.ledger || '—'))} · tx ${esc(shortHash(r.txHash, 12, 10))} confirmed on Horizon`;
      else if (c.name === 'ledgerSuccessful' && r.ledger) detail = `confirmed in ledger ${esc(String(r.ledger))}`;
      else if (c.name === 'receiptId' && r.receiptId) detail = `recomputed from canonical receipt bytes`;
    }
    return `
      <div class="verify-check">
        <div class="check-icon ${cls}" aria-hidden="true">${icon}</div>
        <div class="check-body">
          <div class="check-name">${label}</div>
          ${detail ? `<div class="check-detail">${detail}</div>` : ''}
        </div>
      </div>`;
  });

  // Provider delivery signature — separate from the /api/verify settlement receipt checks.
  if (state.activeDelivery?.receipt) {
    const dr = state.activeDelivery.receipt;
    // /api/verify does not check provider delivery signatures; the backend checks them
    // during executeSlot before returning a successful delivery (500 RECEIPT_TAMPERED if invalid).
    rows.push(`
      <div class="verify-check">
        <div class="check-icon pass" aria-hidden="true">✓</div>
        <div class="check-body">
          <div class="check-name">Provider delivery signature <span class="check-label-note">(provider attestation, verified at delivery)</span></div>
          <div class="check-detail">provider ${esc(shortHash(dr.providerPublicKey, 12, 8))} · delivery ${esc(shortHash(dr.deliveryId, 12, 8))} · checked by provider.verifyDeliveryReceipt during delivery (outside /api/verify)</div>
        </div>
      </div>`);
  } else {
    rows.push(`
      <div class="verify-check">
        <div class="check-icon pending" aria-hidden="true">·</div>
        <div class="check-body">
          <div class="check-name">Provider delivery signature <span class="check-label-note">(not checked by /api/verify)</span></div>
          <div class="check-detail">No provider delivery received for this view. Run the agent to purchase and deliver a provider resource.</div>
        </div>
      </div>`);
  }

  // Revocation state note when relevant
  if (state.active?.reconciliation?.confirmedBumpTo) {
    rows.push(`
      <div class="verify-check">
        <div class="check-icon pass" aria-hidden="true">i</div>
        <div class="check-body">
          <div class="check-name">Revocation state <span class="check-label-note">(context)</span></div>
          <div class="check-detail">Channel fence active at bumpTo ${esc(String(state.active.reconciliation.confirmedBumpTo))}. Settled payments remain settled; unspent slots are fenced.</div>
        </div>
      </div>`);
  }

  container.innerHTML = rows.join('') || '<div class="empty-state empty-state-compact"><p class="empty-body">No checks returned.</p></div>';
}

function humanCheckName(name) {
  const map = {
    'schema': 'Receipt & mandate schema',
    'receiptId': 'Receipt ID (canonical hash)',
    'ownerMandateSignature': 'Owner mandate signature <span class="check-label-note">(owner key)</span>',
    'auditorSignature': 'Auditor signature <span class="check-label-note">(Cordon service auditor attestation)</span>',
    'mandatePolicyLink': 'Mandate / policy hash linkage',
    'commitmentExists': 'Commitment exists for slot',
    'commitmentFields': 'Commitment field equality',
    'commitmentHashRecompute': 'Commitment hash recompute',
    'networkMode': 'Settlement network mode',
    'ledgerTxExists': 'Horizon transaction exists',
    'ledgerSuccessful': 'Ledger transaction successful',
    'channelAndSequence': 'Channel &amp; sequence match',
    'memoHashCommitment': 'Commitment + MemoHash compare',
    'timeBounds': 'Time bounds (expiry)',
    'paymentOperationExact': 'Destination, amount &amp; asset match <span class="check-label-note">(payment operation)</span>',
    'revocationState': 'Revocation state (settled stays settled)',
  };
  return map[name] || esc(name);
}

/* ---------- RENDER: DELIVERY ---------- */

function renderDelivery() {
  const container = $('deliveryBody');
  const meta = $('deliveryMeta');
  const d = state.activeDelivery;
  if (!d) {
    meta.textContent = 'Awaiting delivery';
    container.innerHTML = `
      <div class="empty-state empty-state-compact">
        <p class="empty-title">No delivery yet</p>
        <p class="empty-body">When the agent purchases an offer, the delivered JSON resource and its provider signature will be shown here.</p>
      </div>`;
    return;
  }
  meta.textContent = `${d.resourceId || 'resource'} · ${d.contentType || 'payload'}`;

  const dr = d.receipt || {};
  container.innerHTML = `
    <div class="delivery-grid">
      <div class="delivery-meta">
        <span class="delivery-label">Delivery receipt (provider-signed)</span>
        <div class="kv-list">
          <div class="kv"><span class="kv-k">Offer</span><span class="kv-v mono">${esc(String(d.offerId || '—'))}</span></div>
          <div class="kv"><span class="kv-k">Resource</span><span class="kv-v">${esc(String(d.resourceId || '—'))}</span></div>
          <div class="kv"><span class="kv-k">Content type</span><span class="kv-v mono">${esc(String(d.contentType || '—'))}</span></div>
          <div class="kv"><span class="kv-k">Payload hash</span><span class="kv-v">${hashCell(d.canonicalBytesHash, 'Copy payload hash')}</span></div>
          <div class="kv"><span class="kv-k">Provider key</span><span class="kv-v">${hashCell(dr.providerPublicKey, 'Copy provider public key')}</span></div>
          <div class="kv"><span class="kv-k">Delivery ID</span><span class="kv-v">${hashCell(dr.deliveryId, 'Copy delivery ID')}</span></div>
          <div class="kv"><span class="kv-k">Tx hash</span><span class="kv-v">${hashCell(dr.txHash, 'Copy tx hash', true)}</span></div>
          <div class="kv"><span class="kv-k">Delivered at</span><span class="kv-v">${esc(fmtTime(dr.deliveredAt))}</span></div>
          <div class="kv"><span class="kv-k">Source</span><span class="kv-v" style="color:#474d49;">${esc(String(d.sourceAttribution || '—'))}</span></div>
        </div>
      </div>
      <div class="delivery-payload">
        <span class="delivery-label">Delivered JSON resource (real provider response)</span>
        <pre class="payload-pre">${esc(safeJson(d.payload))}</pre>
      </div>
    </div>`;
  bindCopyButtons(container);
}

/* ---------- RENDER: MANUAL SLOT SELECT ---------- */

function renderManualSlotSelect() {
  const sel = $('manualSlot');
  const active = state.active;
  const keep = sel.value;
  const options = ['<option value="">Auto (next available)</option>'];
  if (active?.commitments) {
    const reconBySlot = new Map();
    for (const e of (active.reconciliation?.entries || [])) reconBySlot.set(e.slot, e);
    for (const c of active.commitments) {
      const e = reconBySlot.get(c.slot);
      const st = e?.state || 'PENDING';
      const label = `Slot ${c.slot} (seq ${c.seq}) — ${st === 'PENDING' ? 'available' : st.toLowerCase()}`;
      const disabled = st !== 'PENDING' ? ' disabled' : '';
      options.push(`<option value="${c.slot}"${disabled}>${esc(label)}</option>`);
    }
  }
  sel.innerHTML = options.join('');
  if (keep && Array.from(sel.options).some(o => o.value === keep && !o.disabled)) sel.value = keep;
}

/* ---------- DATA LOADING ---------- */

async function loadMeta() {
  try {
    state.meta = await api('/api/meta');
  } catch (e) {
    console.warn('meta load failed', e);
    state.meta = state.meta || null;
  }
}

async function loadHealth() {
  try {
    state.health = await api('/api/health');
  } catch (e) {
    console.warn('health load failed', e);
    state.health = null;
  }
}

async function loadOffers() {
  try {
    const data = await api('/api/provider/offers');
    state.offers = data.offers || [];
  } catch (e) {
    state.offers = [];
  }
}

async function loadMandates() {
  try {
    const list = await api('/api/mandates');
    state.mandates = Array.isArray(list) ? list : [];
  } catch (e) {
    state.mandates = [];
  }
}

async function loadMandateDetail(id) {
  if (!id) return;
  const d = await api(`/api/mandates/${encodeURIComponent(id)}`);
  state.active = d;
  state.selectedMandateId = id;

  // Pick latest receipt from mandate detail if we don't have a fresher one
  const receipts = Array.isArray(d.receipts) ? d.receipts : [];
  if (receipts.length > 0) {
    // keep the one matching current activeReceipt if same mandate, else pick latest
    const current = state.activeReceipt;
    if (!current || current.mandateId !== d.mandateId) {
      state.activeReceipt = receipts[receipts.length - 1];
      state.activeVerification = null; // needs re-verify for this receipt
      state.activeDelivery = null;
    }
  } else {
    // mandate has no receipts
    if (state.activeReceipt && state.activeReceipt.mandateId === d.mandateId) {
      // keep
    } else {
      state.activeReceipt = null;
      state.activeVerification = null;
      state.activeDelivery = null;
    }
  }
}

async function refreshActiveMandate({ quiet = false } = {}) {
  if (!state.selectedMandateId) return;
  try {
    await loadMandateDetail(state.selectedMandateId);
    renderAll();
    if (!quiet) toast('Mandate refreshed', 'ok');
  } catch (e) {
    if (!quiet) setFeedback('issueFeedback', `Refresh failed: ${e.message}`, 'error');
  }
}

/* ---------- ACTIONS ---------- */

async function handleIssue(e) {
  e.preventDefault();
  if (state.busy.issue) return;

  const label = $('issueLabel').value.trim();
  const amountXlm = $('issueAmount').value.trim();
  const slots = parseInt($('issueSlots').value, 10);
  const expiresMin = parseInt($('issueExpires').value, 10);
  const payee = $('issuePayee').value.trim();

  if (!label) { setFeedback('issueFeedback', 'Label is required.', 'error'); return; }
  const amountNum = Number(amountXlm);
  if (!Number.isFinite(amountNum) || amountNum <= 0) { setFeedback('issueFeedback', 'Amount must be a positive number of XLM.', 'error'); return; }
  if (!Number.isInteger(slots) || slots < 1 || slots > 8) { setFeedback('issueFeedback', 'Slots must be between 1 and 8.', 'error'); return; }
  if (!Number.isInteger(expiresMin) || expiresMin < 2) { setFeedback('issueFeedback', 'Expiry must be at least 2 minutes.', 'error'); return; }
  if (payee && !/^G[A-Z2-7]{55}$/.test(payee)) { setFeedback('issueFeedback', 'Recipient must be a valid Stellar G… address (56 chars).', 'error'); return; }

  const stroops = Math.round(amountNum * 10_000_000);
  if (!Number.isFinite(stroops) || stroops <= 0) { setFeedback('issueFeedback', 'Amount is too small.', 'error'); return; }

  const amountsStroops = Array.from({ length: slots }, () => String(stroops));
  const expiresAt = new Date(Date.now() + expiresMin * 60 * 1000).toISOString();

  setBusy('issue', true);
  setFeedback('issueFeedback', 'Issuing mandate on Stellar testnet (funding accounts, signing envelopes)…', 'warn');
  try {
    const body = { label, amountsStroops, expiresAt, createFunding: true };
    if (payee) body.payees = [payee];
    const created = await api('/api/mandates', { method: 'POST', body: JSON.stringify(body) });
    const id = created.mandateId;
    setFeedback('issueFeedback', `Mandate issued: ${id}`, 'ok');
    toast('Mandate issued', 'ok');

    state.lastExecutionResult = null;
    state.activeTrace = null;
    state.attackReport = null;
    state.activeDelivery = null;
    state.activeVerification = null;
    state.activeReceipt = null;

    await loadMandates();
    state.selectedMandateId = id;
    await loadMandateDetail(id);
    renderAll();
  } catch (e) {
    const msg = e.data?.message || e.message || String(e);
    setFeedback('issueFeedback', `Issue failed: ${msg}`, 'error');
    toast('Mandate issue failed', 'error');
  } finally {
    setBusy('issue', false);
  }
}

async function handleDelegate(e) {
  e.preventDefault();
  if (state.busy.issue) return;

  const parentId = $('delegateParentId').value.trim();
  const agent = $('delegateAgent').value.trim();
  const amountXlm = $('delegateAmount').value.trim();
  const slots = parseInt($('delegateSlots').value, 10);
  const expiresMin = parseInt($('delegateExpires').value, 10);

  if (!parentId) { setFeedback('delegateFeedback', 'No parent mandate selected.', 'error'); return; }
  if (!agent) { setFeedback('delegateFeedback', 'Agent name is required.', 'error'); return; }
  const amountNum = Number(amountXlm);
  if (!Number.isFinite(amountNum) || amountNum <= 0) { setFeedback('delegateFeedback', 'Amount must be positive XLM.', 'error'); return; }
  if (!Number.isInteger(slots) || slots < 1 || slots > 4) { setFeedback('delegateFeedback', 'Slots must be between 1 and 4.', 'error'); return; }
  if (!Number.isInteger(expiresMin) || expiresMin < 2) { setFeedback('delegateFeedback', 'Expiry must be at least 2 minutes.', 'error'); return; }

  const stroops = Math.round(amountNum * 10_000_000);
  const amountsStroops = Array.from({ length: slots }, () => String(stroops));
  const expiresAt = new Date(Date.now() + expiresMin * 60 * 1000).toISOString();

  setBusy('issue', true);
  setFeedback('delegateFeedback', `Delegating purchase authority to ${agent}…`, 'warn');
  try {
    const body = {
      label: `delegate-${agent}`,
      amountsStroops,
      expiresAt,
      parentMandateId: parentId,
      createFunding: true,
    };
    const created = await api('/api/mandates', { method: 'POST', body: JSON.stringify(body) });
    const id = created.mandateId;
    setFeedback('delegateFeedback', `Delegated to ${agent}: ${id.slice(0, 12)}…`, 'ok');
    toast(`Delegated to ${agent}`, 'ok');

    state.lastExecutionResult = null;
    state.activeTrace = null;
    state.attackReport = null;
    state.activeDelivery = null;
    state.activeVerification = null;
    state.activeReceipt = null;

    await loadMandates();
    state.selectedMandateId = id;
    await loadMandateDetail(id);
    renderAll();
  } catch (e) {
    const msg = e.data?.message || e.message || String(e);
    setFeedback('delegateFeedback', `Delegate failed: ${msg}`, 'error');
    toast('Delegation failed', 'error');
  } finally {
    setBusy('issue', false);
  }
}

async function handleRevoke() {
  const active = state.active;
  if (!active) { setFeedback('revokeFeedback', 'No active mandate.', 'error'); return; }
  if (state.busy.revoke) return;

  setBusy('revoke', true);
  setFeedback('revokeFeedback', 'Submitting BumpSequence revocation on Stellar…', 'warn');
  try {
    const res = await api(`/api/mandates/${encodeURIComponent(active.mandateId)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ cascade: true }),
    });
    const firstRev = res.revocations?.[0];
    const revHtml = `Revocation submitted · ledger ${esc(String(firstRev?.ledger || '—'))}${firstRev?.txHash ? ` · ${hashCell(firstRev.txHash, 'Copy revocation tx hash', true)}` : ''} · reconciliation updated.`;
    setFeedback('revokeFeedback', revHtml, 'ok', true);
    toast('Revocation confirmed', 'ok');
    // Refresh mandate (server returns reconciliation, but we re-fetch authoritative state)
    await refreshActiveMandate({ quiet: true });
    // Animate newly fenced slots
    animateFencedSlots();
  } catch (e) {
    const msg = e.data?.message || e.message || String(e);
    setFeedback('revokeFeedback', `Revoke failed: ${msg}`, 'error');
    toast('Revocation failed', 'error');
  } finally {
    setBusy('revoke', false);
  }
}

function animateFencedSlots() {
  // highlight fenced slots briefly
  document.querySelectorAll('.seq-slot.state-fenced').forEach((el) => {
    el.classList.remove('just-fenced');
    // force reflow
    void el.offsetWidth;
    el.classList.add('just-fenced');
  });
}

async function handleRunAgent(execute) {
  const active = state.active;
  if (!active) { setFeedback('agentFeedback', 'No active mandate selected.', 'error'); return; }
  if (state.busy.agent) return;
  const goal = $('agentGoal').value.trim();
  if (goal.length < 3) { setFeedback('agentFeedback', 'Enter a goal for the agent (at least 3 characters).', 'error'); return; }

  setBusy('agent', true);
  setFeedback('agentFeedback', execute ? 'Running agent (tool calls → policy → settlement)…' : 'Running agent proposal (no on-chain submission)…', 'warn');
  state.activeTrace = null;
  state.lastExecutionResult = null;
  if (execute) { state.activeDelivery = null; }
  renderTrace();
  try {
    const res = await api('/api/agent/run', {
      method: 'POST',
      body: JSON.stringify({ mandateId: active.mandateId, goal, execute: Boolean(execute) }),
    });
    // res contains trace, and if executed also receipt/verification/delivery/txHash
    state.activeTrace = res.trace || null;
    state.lastExecutionResult = res;

    if (res.receipt) state.activeReceipt = res.receipt;
    if (res.verification) state.activeVerification = res.verification;
    if (res.delivery) state.activeDelivery = res.delivery;

    if (res.ok) {
      if (execute) {
        setFeedback('agentFeedback', `Executed. Tx ${shortHash(res.txHash, 10, 8)} confirmed on ledger ${res.ledger}.`, 'ok');
        toast('Agent execution settled', 'ok');
      } else {
        setFeedback('agentFeedback', `Proposal ready: offer ${res.decision?.slot ? `slot ${res.decision.slot}` : ''} approved by policy. Use "Run autonomous agent" to execute.`, 'ok');
        toast('Agent proposed a permitted action', 'ok');
      }
    } else {
      const msg = res.trace?.status || res.code || 'Agent did not produce an executable proposal.';
      setFeedback('agentFeedback', `Agent stopped: ${msg}${res.rejection?.message ? ' — ' + res.rejection.message : ''}`, 'error');
    }

    // Refresh mandate state after any execution attempt that might have settled
    if (execute && res.txHash) {
      await loadMandateDetail(active.mandateId);
    }
    renderAll();
  } catch (e) {
    const data = e.data;
    if (data?.trace) {
      state.activeTrace = data.trace;
      state.lastExecutionResult = data;
      if (data.receipt) state.activeReceipt = data.receipt;
      if (data.verification) state.activeVerification = data.verification;
    }
    const msg = data?.message || data?.trace?.status || e.message || String(e);
    setFeedback('agentFeedback', `Agent run failed: ${msg}`, 'error');
    renderTrace();
    toast('Agent run failed', 'error');
  } finally {
    setBusy('agent', false);
  }
}

async function handleManualExecute() {
  const active = state.active;
  if (!active) { setFeedback('agentFeedback', 'No active mandate selected.', 'error'); return; }
  if (state.busy.manual) return;

  const sel = $('manualSlot').value;
  let slot = sel ? parseInt(sel, 10) : null;
  if (!slot) {
    // pick first pending slot from reconciliation
    const entries = active.reconciliation?.entries || [];
    const pending = entries.find((e) => e.state === 'PENDING');
    if (pending) slot = pending.slot;
    else if (active.commitments?.length) slot = active.commitments[0].slot;
  }
  if (!slot) { setFeedback('agentFeedback', 'No slot available to execute.', 'error'); return; }

  setBusy('manual', true);
  setFeedback('agentFeedback', `Submitting the approved purchase for slot ${slot} through the ordered guard…`, 'warn');
  state.activeTrace = null;
  state.lastExecutionResult = null;
  state.activeDelivery = null;
  try {
    const res = await api(`/api/mandates/${encodeURIComponent(active.mandateId)}/execute`, {
      method: 'POST',
      body: JSON.stringify({ slot }),
    });
    state.lastExecutionResult = { ...res, executionMode: 'manual', status: res.ok ? 'MANUAL_SETTLED' : 'EXECUTION_FAILED' };
    if (res.receipt) state.activeReceipt = res.receipt;
    if (res.verification) state.activeVerification = res.verification;
    if (res.delivery) state.activeDelivery = res.delivery;

    if (res.ok) {
      setFeedback('agentFeedback', `Manual execution settled. Tx ${shortHash(res.txHash, 10, 8)} on ledger ${res.ledger}.`, 'ok');
      toast('Slot executed', 'ok');
      await loadMandateDetail(active.mandateId);
    } else {
      setFeedback('agentFeedback', `Manual execution failed: ${res.message || res.code || 'unknown error'}`, 'error');
    }
    renderAll();
  } catch (e) {
    const data = e.data;
    state.lastExecutionResult = { ok: false, executionMode: 'manual', error: data?.message || e.message, code: data?.code, rejection: data?.rejection, status: 'EXECUTION_FAILED' };
    const msg = data?.message || e.message || String(e);
    setFeedback('agentFeedback', `Manual execution failed: ${msg}`, 'error');
    renderTrace();
    toast('Manual execution failed', 'error');
  } finally {
    setBusy('manual', false);
  }
}

async function handleRunAttacks() {
  const active = state.active;
  if (!active) { setFeedback('labFeedback', 'No active mandate selected.', 'error'); return; }
  if (state.busy.attacks) return;

  setBusy('attacks', true);
  setFeedback('labFeedback', 'Running adversarial attack suite against the active mandate…', 'warn');
  try {
    const res = await api(`/api/mandates/${encodeURIComponent(active.mandateId)}/attack`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    state.attackReport = res;
    renderAttacks();
    const b = res.blockedCount ?? 0;
    const f = res.failedCount ?? 0;
    const s = res.skippedCount ?? 0;
    setFeedback('labFeedback', `Attack suite complete: ${b} blocked, ${f} failed, ${s} skipped (of ${res.total ?? 0} total).`, f > 0 ? 'error' : 'ok');
    toast('Attack suite complete', f > 0 ? 'error' : 'ok');
  } catch (e) {
    const msg = e.data?.message || e.message || String(e);
    setFeedback('labFeedback', `Attack suite failed: ${msg}`, 'error');
    toast('Attack suite failed', 'error');
  } finally {
    setBusy('attacks', false);
  }
}

async function handleVerify() {
  const active = state.active;
  const receipt = state.activeReceipt;
  if (!active) { setFeedback('verifyFeedback', 'No active mandate selected.', 'error'); return; }
  if (!receipt) { setFeedback('verifyFeedback', 'No receipt to verify.', 'error'); return; }
  if (state.busy.verify) return;

  setBusy('verify', true);
  setFeedback('verifyFeedback', 'Running independent receipt verification against mandate + Horizon…', 'warn');
  try {
    const res = await api('/api/verify', {
      method: 'POST',
      body: JSON.stringify({ receipt, mandateId: active.mandateId }),
    });
    state.activeVerification = res;
    renderVerification();
    setFeedback('verifyFeedback', res.ok ? 'Verification passed: all checks satisfied.' : `Verification failed: ${(res.errors || []).join(', ') || 'see checks'}.`, res.ok ? 'ok' : 'error');
    toast(res.ok ? 'Receipt verified' : 'Verification failed', res.ok ? 'ok' : 'error');
  } catch (e) {
    const msg = e.data?.message || e.message || String(e);
    setFeedback('verifyFeedback', `Verification error: ${msg}`, 'error');
    toast('Verification error', 'error');
  } finally {
    setBusy('verify', false);
  }
}

/* ---------- RENDER ALL / WIRING ---------- */

function renderAll() {
  renderMeta();
  if (PAGE === 'mandates') {
    renderMandateSelect();
    renderMandateDetails();
    renderSequenceWindow();
  }
  if (PAGE === 'agent') {
    renderManualSlotSelect();
    renderTrace();
    renderRunModeChip();
    renderTraceDetail();
    renderToolCalls();
  }
  if (PAGE === 'lab') {
    renderAttacks();
  }
  if (PAGE === 'receipts') {
    renderReceipt();
    renderVerification();
    renderDelivery();
  }
  syncActionState();
  bindCopyButtons(document);
}

function wireEvents() {
  if (PAGE === 'mandates') {
    $('issueForm')?.addEventListener('submit', handleIssue);
    $('mandateSelect')?.addEventListener('change', async (e) => {
      const id = e.target.value;
      if (!id) {
        state.selectedMandateId = null;
        state.active = null;
        state.activeReceipt = null;
        state.activeVerification = null;
        state.activeDelivery = null;
        state.activeTrace = null;
        state.lastExecutionResult = null;
        state.attackReport = null;
        renderAll();
        return;
      }
      state.selectedMandateId = id;
      setFeedback('issueFeedback', 'Loading mandate…', '');
      try {
        state.attackReport = null;
        state.activeTrace = null;
        state.lastExecutionResult = null;
        state.activeDelivery = null;
        await loadMandateDetail(id);
        setFeedback('issueFeedback', '', '');
        renderAll();
      } catch (err) {
        setFeedback('issueFeedback', `Could not load mandate: ${err.message}`, 'error');
      }
    });
    $('refreshMandateBtn')?.addEventListener('click', () => refreshActiveMandate());
    $('revokeBtn')?.addEventListener('click', handleRevoke);
    $('delegateForm')?.addEventListener('submit', handleDelegate);
  }

  if (PAGE === 'agent') {
    $('runAgentBtn')?.addEventListener('click', () => handleRunAgent(true));
    $('proposeAgentBtn')?.addEventListener('click', () => handleRunAgent(false));
    $('runManualBtn')?.addEventListener('click', handleManualExecute);

    // keyboard: Enter in goal field triggers run
    $('agentGoal')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleRunAgent(true);
      }
    });
  }

  if (PAGE === 'lab') {
    $('runAttacksBtn')?.addEventListener('click', handleRunAttacks);
  }

  if (PAGE === 'receipts') {
    $('verifyBtn')?.addEventListener('click', handleVerify);
  }
}

async function boot() {
  wireEvents();
  renderAll(); // initial empty render

  // Load meta + health + offers in parallel
  await Promise.all([loadMeta(), loadHealth(), loadOffers()]);
  renderMeta();
  renderAgentModeChip();

  // Load mandates for all pages so agent/test/receipts work after navigating.
  await loadMandates();
  if (PAGE === 'mandates') {
    renderMandateSelect();
  }

  // Auto-select newest mandate in session (last issued) if any.
  if (state.mandates.length > 0) {
    const newest = state.mandates[state.mandates.length - 1];
    state.selectedMandateId = newest.mandateId;
    const sel = $('mandateSelect');
    if (sel) sel.value = state.selectedMandateId;
    try {
      await loadMandateDetail(state.selectedMandateId);
    } catch (e) {
      console.warn('auto-load mandate failed', e);
    }
  } else if (PAGE === 'mandates' && state.meta?.proof) {
    // Show proof summary context if present (no mandate in session)
    renderProofContext();
  }

  // If the mandate had receipts, try to auto-verify the latest
  if (state.activeReceipt && state.active) {
    // don't block boot; verify in background
    autoVerifyLatest().catch(() => {});
  }

  renderAll();
}

async function autoVerifyLatest() {
  if (!state.activeReceipt || !state.active) return;
  try {
    const res = await api('/api/verify', {
      method: 'POST',
      body: JSON.stringify({ receipt: state.activeReceipt, mandateId: state.active.mandateId }),
    });
    state.activeVerification = res;
    renderVerification();
  } catch {
    // silent
  }
}

function renderProofContext() {
  // When no session mandate exists but there is a proof summary, surface it gently
  const proof = state.meta?.proof;
  if (!proof) return;
  const container = $('mandateDetails');
  const settlements = Array.isArray(proof.settlements) ? proof.settlements : [];
  container.innerHTML = `
    <div class="empty-state">
      <p class="empty-title">No mandate in this session</p>
      <p class="empty-body">Issue a mandate above to create a live sequence-fenced window. A recorded testnet proof exists from a previous run.</p>
      <div style="margin-top:14px; display:grid; gap:6px; font-size:11px; color:#3b403d; text-align:left;">
        <div><span style="color:#8f9491;">Proof issued:</span> <span class="mono">${esc(String(proof.issuedAt || '—'))}</span></div>
        <div><span style="color:#8f9491;">Settlements recorded:</span> <span class="mono">${esc(String(settlements.length))}</span></div>
        ${settlements.slice(0, 3).map(s => `<div><span style="color:#8f9491;">Slot ${esc(String(s.slot))}:</span> ${isTxHash(s.txHash) ? `<a class="hash-link mono" href="${stellarExpertTxUrl(s.txHash)}" target="_blank" rel="noopener noreferrer">${esc(shortHash(s.txHash, 10, 8))}</a>` : '<span class="mono">—</span>'} <span style="color:#555c58">(${esc(String(s.status || (s.verified ? 'verified' : '—')))})</span></div>`).join('')}
      </div>
    </div>`;
}

// Global error surface for unhandled promise rejections
window.addEventListener('unhandledrejection', (e) => {
  console.error('Unhandled rejection', e.reason);
});

boot().catch((e) => {
  console.error('Boot failed', e);
  setFeedback('issueFeedback', `UI boot error: ${e.message}`, 'error');
});
