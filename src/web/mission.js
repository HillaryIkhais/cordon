/* Mission page controller — one continuous run across Scout / Buyer / Auditor.
 * Reads only real backend state; never fabricates hashes, AI calls or deliveries. */

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (v, a = 10, b = 6) => { const s = String(v ?? ''); return s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s; };

const STEP_LABELS = [
  ['01_SCOUT_DISCOVERS_NEED', '01', 'Need identified', 'Scout reads the live provider catalog and picks one exact offer via local tool calls.'],
  ['02_CORDON_ISSUES_BOUNDED_AUTHORITY', '02', 'Owner approves finite slots', 'Owner signs exact destination, amount and sequence-fenced slots. No agent signing identity.'],
  ['03_BUYER_SETTLES_PROVIDER_DELIVERS_AUDITOR_VERIFIES', '03', 'Keyless purchase & verified delivery', 'Buyer binds one slot; host submits to Stellar; provider verifies payment and delivers signed data; Auditor checks everything.'],
  ['04_OVER_MANDATE_ATTEMPT_REJECTED', '04', 'Overrun blocked', 'A second attempt above the pre-authorized amount is rejected by policy before submission.'],
  ['05_REVOKE_AND_LEDGER_REPLAY_DENIAL', '05', 'Revoke + replay denied', 'One on-chain BumpSequence kills unused slots; Horizon rejects replay with tx_bad_seq.'],
];

const state = { mission: null, steps: [], traces: [], busy: false, offers: [], catalogProviders: [] };

async function api(path, init = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    ...init,
  });
  let body;
  try { body = await res.json(); } catch { body = {}; }
  if (!res.ok || body.ok === false) {
    const err = new Error(body.message || body.error?.message || `HTTP ${res.status}`);
    err.data = body;
    err.status = res.status;
    throw err;
  }
  return body;
}

function feedback(msg, kind = '') {
  const el = $('missionFeedback');
  el.className = `inline-feedback ${kind ? 'is-' + kind : ''}`.trim();
  el.textContent = msg;
}

function setBusy(busy) {
  state.busy = busy;
  const ids = ['missionRunBtn', 'missionStartBtn', 'missionAuthorizeBtn', 'missionPurchaseBtn', 'missionOverrunBtn', 'missionRevokeBtn'];
  for (const id of ids) { const el = $(id); if (el) el.disabled = busy; }
}

function statusOf(m) {
  if (!m) return 'NO MISSION';
  return String(m.status || 'UNKNOWN');
}

function stateRows(m) {
  if (!m) return '<div class="empty-state-compact">No mission state yet.</div>';
  const rows = [
    ['Goal', m.goal],
    ['Status', m.status],
    ['Selected offer', m.selectedOfferTitle || m.selectedOfferId || '—'],
    ['Scout trace', m.scoutTraceStatus || '—'],
    ['Buyer trace', m.buyerTraceStatus || '—'],
    ['Mandate', m.mandateId || '—'],
    ['Settlement tx', m.settlement?.txHash || '—'],
    ['Ledger / slot', m.settlement ? `${m.settlement.ledger} / ${m.settlement.slot}` : '—'],
    ['Delivery digest', m.delivery?.digest || '—'],
    ['Source', m.delivery?.sourceAttribution || '—'],
    ['Audit', m.audit ? (m.audit.ok ? `PASS (${m.audit.checks.length} checks)` : `FAIL (${(m.audit.errors || []).join(', ')})`) : '—'],
    ['Overrun attempt', m.overrunAttempt ? `${m.overrunAttempt.code} (HTTP ${m.overrunAttempt.status})` : '—'],
    ['Revocation tx', m.revocation?.txHash || '—'],
    ['Bump / replay', m.revocation ? `${m.revocation.bumpTo} / ${m.revocation.replayCode || '—'}` : '—'],
    ['Errors', m.errors?.length ? m.errors.join(' · ') : 'none'],
  ];
  const mono = new Set(['Mandate', 'Settlement tx', 'Delivery digest', 'Revocation tx', 'Bump / replay']);
  return rows.map(([k, v]) => `<div class="detail-row"><span class="detail-k">${esc(k)}</span><span class="detail-v ${mono.has(k) ? 'mono' : ''}">${esc(v)}</span></div>`).join('');
}

function renderSteps() {
  const m = state.mission;
  const byKey = new Map(state.steps.map((s) => [s.step, s]));
  const derived = new Map();
  if (m) {
    if (m.selectedOfferId) derived.set(STEP_LABELS[0][0], `Selected ${m.selectedOfferTitle || m.selectedOfferId}`);
    if (m.mandateId) derived.set(STEP_LABELS[1][0], `Mandate ${short(m.mandateId)}`);
    if (m.settlement) derived.set(STEP_LABELS[2][0], `Ledger ${m.settlement.ledger} · ${short(m.settlement.txHash)} · ${m.delivery?.sourceAttribution ?? ''}`);
    if (m.overrunAttempt) derived.set(STEP_LABELS[3][0], `${m.overrunAttempt.code} blocked (HTTP ${m.overrunAttempt.status})`);
    if (m.revocation) derived.set(STEP_LABELS[4][0], `Bump ${m.revocation.bumpTo} · replay ${m.revocation.replayCode}`);
  }
  const el = $('missionSteps');
  el.innerHTML = STEP_LABELS.map(([key, num, title, desc]) => {
    const s = byKey.get(key);
    const ok = s ? s.ok : derived.has(key);
    const detail = (s && s.detail) || derived.get(key) || 'Waiting';
    const cls = ok ? 'summary-num-ok' : s ? 'summary-num-bad' : 'summary-num-muted';
    return `<div class="detail-row mission-step">
      <span class="mission-step-num ${cls} mono">${ok ? '✓' : s ? '✕' : num}</span>
      <span class="mission-step-body"><strong>${esc(title)}</strong><span class="check-detail">${esc(desc)}</span><span class="mission-step-detail mono">${esc(detail)}</span></span>
    </div>`;
  }).join('');
}

function renderTraces() {
  const el = $('missionTraces');
  if (!state.traces.length) {
    el.innerHTML = '<div class="empty-state-compact">Role traces appear when the fleet runs.</div>';
    return;
  }
  el.innerHTML = state.traces.map((t) => {
    const role = String(t.intent || '').startsWith('[BUYER]') ? 'BUYER' : String(t.intent || '').startsWith('[SCOUT]') ? 'SCOUT' : 'AGENT';
    const calls = (t.toolCalls || []).map((c) => `<div class="tool-card">
      <div class="tool-card-head"><span class="tool-name mono">${esc(c.tool)}</span><span class="tool-decision">${esc(c.policyDecision || 'ok')}</span></div>
      <div class="tool-io-block"><span class="tool-io-label">INPUT</span><pre class="tool-io-pre mono">${esc(JSON.stringify(c.input ?? {}, null, 2))}</pre></div>
      <div class="tool-io-block"><span class="tool-io-label">RESULT</span><pre class="tool-io-pre mono">${esc(JSON.stringify(c.result ?? {}, null, 2))}</pre></div>
    </div>`).join('');
    return `<div class="sidecar-block">
      <div class="block-head"><span class="brief-tag">${esc(role)}</span><span class="status-tag">${esc(t.status)}</span></div>
      <div class="detail-row"><span class="detail-k">Model</span><span class="detail-v mono">${esc(t.model || '—')}</span></div>
      <div class="detail-row"><span class="detail-k">Digest</span><span class="detail-v mono">${esc(t.modelDigest || '—')}</span></div>
      <div class="detail-row"><span class="detail-k">AI generated</span><span class="detail-v mono">${esc(String(t.aiGenerated))}</span></div>
      <div class="detail-row"><span class="detail-k">Intent</span><span class="detail-v">${esc(String(t.intent || '').replace(/^\[[A-Z]+\]\s*/, ''))}</span></div>
      <div class="tool-calls">${calls || '<div class="empty-state-compact">No tool calls recorded.</div>'}</div>
    </div>`;
  }).join('');
}

function renderAudit() {
  const a = state.mission?.audit;
  $('missionAuditCard').hidden = !a;
  if (!a) return;
  $('missionAuditChecks').innerHTML = (a.checks || []).map((c) => `<div class="verify-check ${c.ok ? 'is-ok' : 'is-bad'}">
    <span class="check-icon">${c.ok ? '✓' : '✕'}</span>
    <span><span class="check-name mono">${esc(c.name)}</span>${c.detail ? `<span class="check-detail">${esc(c.detail)}</span>` : ''}</span>
  </div>`).join('');
}

function renderDelivery() {
  const d = state.mission?.delivery;
  $('missionDeliveryCard').hidden = !d;
  if (!d) return;
  $('missionDelivery').textContent = JSON.stringify({ resourceId: d.resourceId, digest: d.digest, sourceAttribution: d.sourceAttribution, payload: d.payload }, null, 2);
}

function renderCatalog() {
  $('missionCatalog').innerHTML = state.offers.length
    ? `<div class="mission-catalog-title mono">LIVE CATALOG · ${state.catalogProviders.length} DISTINCT PROVIDER IDENTITIES</div>
       <div class="mission-catalog-list">${state.offers.map((o) => `<div class="detail-row"><span class="detail-k mono">${esc(o.offerId)}</span><span class="detail-v">${esc(o.title)} · ${esc(o.amountStroops)} stroops · ${esc(o.sourceAttribution || o.resourceKind)}</span></div>`).join('')}</div>`
    : '';
}

function renderHistory(missions) {
  const el = $('missionHistory');
  if (!missions.length) { el.innerHTML = '<div class="empty-state-compact">No missions in this session.</div>'; return; }
  el.innerHTML = missions.map((m) => `<button class="btn btn-ghost mission-history-item" type="button" data-mission="${esc(m.missionId)}">
    <span class="mono">${esc(String(m.status))}</span><span>${esc(m.selectedOfferTitle || m.goal)}</span>
  </button>`).join('');
  el.querySelectorAll('[data-mission]').forEach((b) => b.addEventListener('click', () => loadMission(b.dataset.mission)));
}

function render() {
  const m = state.mission;
  $('missionStatusTag').textContent = statusOf(m);
  $('missionIdLabel').textContent = m ? m.missionId : '—';
  $('missionState').innerHTML = stateRows(m);
  renderSteps();
  renderTraces();
  renderDelivery();
  renderAudit();
  state.mission?.mandateId ? ($('missionAuthorizeBtn').disabled = false) : undefined;
}

async function loadMission(id) {
  const res = await api(`/api/mission/${encodeURIComponent(id)}`);
  state.mission = res.mission;
  state.traces = res.traces || [];
  state.steps = [];
  render();
}

async function refreshHistory() {
  try {
    const res = await api('/api/missions');
    renderHistory(res.missions || []);
  } catch {}
}

async function run(path, btnLabel) {
  if (state.busy) return;
  setBusy(true);
  feedback(`${btnLabel}…`, 'warn');
  try {
    const goal = $('missionGoal').value.trim();
    const body = path === '/api/mission/run' || path === '/api/mission/start' ? { goal } : {};
    const res = await api(path, { method: 'POST', body: JSON.stringify(body) });
    state.mission = res.mission;
    state.traces = res.traces || [];
    state.steps = res.steps || [];
    render();
    await refreshHistory();
    if (res.error) {
      feedback(`${btnLabel} stopped: ${res.error.code} — ${res.error.message}`, 'error');
    } else if (path === '/api/mission/run') {
      feedback('Full mission complete: real settlement, signed delivery, independent audit, overrun blocked, revocation + replay denial.', 'ok');
    } else {
      feedback(`${btnLabel} complete.`, 'ok');
    }
  } catch (e) {
    const code = e.data?.error?.code || e.data?.code || '';
    const msg = e.data?.error?.message || e.data?.message || e.message;
    feedback(`${btnLabel} failed${code ? ` (${code})` : ''}: ${msg}`, 'error');
    if (e.data?.mission) {
      state.mission = e.data.mission;
      state.traces = e.data.traces || state.traces;
      render();
      await refreshHistory();
    }
  } finally {
    setBusy(false);
  }
}

function wire() {
  $('missionRunBtn').addEventListener('click', () => run('/api/mission/run', 'Running full mission'));
  $('missionStartBtn').addEventListener('click', () => run('/api/mission/start', 'Scout discovering catalog'));
  $('missionAuthorizeBtn').addEventListener('click', () => run(`/api/mission/${state.mission?.missionId}/authorize`, 'Owner authorizing bounded slots'));
  $('missionPurchaseBtn').addEventListener('click', () => run(`/api/mission/${state.mission?.missionId}/purchase`, 'Buyer settling + provider delivering + Auditor verifying'));
  $('missionOverrunBtn').addEventListener('click', () => run(`/api/mission/${state.mission?.missionId}/overrun`, 'Testing over-mandate attempt'));
  $('missionRevokeBtn').addEventListener('click', () => run(`/api/mission/${state.mission?.missionId}/revoke`, 'Revoking unused slots + replaying'));
}

async function boot() {
  wire();
  try {
    const offers = await api('/api/provider/offers');
    state.offers = offers.offers || [];
    state.catalogProviders = offers.providers || [];
    renderCatalog();
  } catch {}
  await refreshHistory();
  render();
}

boot().catch((e) => feedback(`Mission UI boot error: ${e.message}`, 'error'));
