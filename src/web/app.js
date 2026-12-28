const BASE = '';
let state = {
  mode: 'stellar-testnet',
  horizon: '',
  mandates: [],
  active: null, // {mandate, reconciliation, receipts, revocations}
  selectedTab: 'overview',
};

const el = (id) => document.getElementById(id);
const root = el('root');

function $html(html) {
  const t = document.createElement('template');
  t.innerHTML = html;
  return t.content.firstElementChild;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function shortHash(h) {
  if (!h) return '—';
  return h.slice(0, 12) + '…' + h.slice(-8);
}

async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    headers: { 'Content-Type': 'application/json', ...opts.headers },
    ...opts,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data.message || data.code || `HTTP ${res.status}`);
  return data;
}

async function loadMeta() {
  try {
    const m = await api('/api/meta');
    state.mode = m.mode;
    state.horizon = m.horizon;
    el('modebar').innerHTML = `<span class="dot"></span> ${m.mode.toUpperCase()} — ${m.honestNote || ''}`;
    el('modebadge').className = 'badge ' + (m.mode === 'fixture' ? 'fixture' : 'testnet');
    el('modebadge').textContent = m.mode === 'fixture' ? 'FIXTURE MODE — OFFLINE' : 'STELLAR TESTNET — REAL HORIZON SETTLEMENT';
  } catch (e) {
    el('modebar').textContent = 'Meta unavailable: ' + esc(String(e));
  }
}

async function loadMandates() {
  try {
    state.mandates = await api('/api/mandates');
  } catch (e) {
    state.mandates = [];
  }
}

async function loadMandate(id) {
  const d = await api(`/api/mandates/${id}`);
  state.active = d;
  render();
}

function render() {
  const mode = state.mode;
  const active = state.active;
  const tab = state.selectedTab;

  root.innerHTML = `
<header>
  <h1>Cordon</h1>
  <p>Sequence-fenced spending mandates for autonomous agents on Stellar · <span id="modebadge" class="badge ${mode === 'fixture' ? 'fixture' : 'testnet'}">${mode === 'fixture' ? 'FIXTURE MODE — OFFLINE' : 'STELLAR TESTNET — REAL HORIZON SETTLEMENT'}</span></p>
</header>
<nav>
  <button class="tab ${tab === 'overview' ? 'active' : ''}" data-tab="overview">Overview</button>
  <button class="tab ${tab === 'issue' ? 'active' : ''}" data-tab="issue">Issue Mandate</button>
  <button class="tab ${tab === 'lab' ? 'active' : ''}" data-tab="lab">Security Lab</button>
  <button class="tab ${tab === 'verify' ? 'active' : ''}" data-tab="verify">Verify &amp; Reconcile</button>
</nav>
<main>
  <div id="modebar" style="margin-bottom:12px;"></div>
  ${renderOverview()}
  ${renderIssue()}
  ${renderLab()}
  ${renderVerify()}
</main>
<footer class="footer">
  Hard invariant: agent receives only signed envelopes. Authority enforced by Stellar consensus — sequence numbers, time bounds, BumpSequence. Never a server flag, never an LLM.
</footer>
`;

  // tab wiring
  root.querySelectorAll('.tab').forEach((b) => {
    b.addEventListener('click', () => {
      state.selectedTab = b.dataset.tab;
      render();
    });
  });

  // active content wiring
  if (tab === 'issue') wireIssue();
  if (tab === 'lab' && active) wireLab();
  if (tab === 'verify' && active) wireVerify();
}

function show(tab) {
  root.querySelectorAll('.panel').forEach((p) => (p.style.display = 'none'));
  const p = root.querySelector('#panel-' + tab);
  if (p) p.style.display = 'block';
}

function renderOverview() {
  const m = state.mandates;
  const total = m.length;
  let settled = 0, fenced = 0, pending = 0;
  for (const x of m) {
    const r = x.reconciliation;
    if (r) {
      settled += r.totals?.SETTLED || 0;
      fenced += r.totals?.FENCED || 0;
      pending += r.totals?.PENDING || 0;
    }
  }
  return `<section class="panel" id="panel-overview" style="display:${state.selectedTab === 'overview' ? 'block' : 'none'}">
  <h2>Overview</h2>
  <div class="grid">
    <div class="stat"><div class="v">${total}</div><div class="l">mandates issued</div></div>
    <div class="stat"><div class="v">${settled}</div><div class="l">settled payments</div></div>
    <div class="stat"><div class="v">${fenced}</div><div class="l">fenced (revoked) slots</div></div>
    <div class="stat"><div class="v">${pending}</div><div class="l">pending slots</div></div>
  </div>
  <h3>Thesis</h3>
  <p class="note">Autonomous agents that pay on Stellar currently need a classic account's secret key — unlimited, permanent authority, revoked only by key rotation. Cordon issues a finite set of <b>pre-signed, sequence-fenced envelopes</b> from a dedicated channel account. The agent gets the envelopes, never a key. One <code>BumpSequence(bumpTo = S+N)</code> transaction fences every unspent envelope on-chain.</p>
  <h3>The closed loop</h3>
  <ol class="note" style="padding-left:18px">
    <li><b>Issue</b> — owner pre-signs N capped payment envelopes; signs a canonical Mandate.</li>
    <li><b>Capability</b> — agent receives <code>{ mode, mandate, envelopes }</code>, zero private keys.</li>
    <li><b>Execute</b> — 11-step deterministic policy engine releases one exact signed envelope or rejects.</li>
    <li><b>Revoke</b> — one <code>BumpSequence</code> tx fences parent + child channels atomically.</li>
    <li><b>Reconcile & verify</b> — every slot classified SETTLED/FENCED/EXPIRED/PENDING/ANOMALY from Horizon; receipts independently verifiable.</li>
  </ol>
  <p class="note" style="margin-top:10px">Mode: <b>${esc(state.mode)}</b> · Horizon: <code class="hash">${esc(state.horizon)}</code></p>
</section>`;
}

function renderIssue() {
  return `<section class="panel" id="panel-issue" style="display:${state.selectedTab === 'issue' ? 'block' : 'none'}">
  <h2>Issue Mandate</h2>
  <form id="issueForm">
    <label>Label</label><input id="issueLabel" value="demo-mandate">
    <label>Budget per slot (XLM)</label><input id="issueAmount" value="0.002">
    <label>Number of slots</label><input id="issueSlots" type="number" value="3" min="1" max="16">
    <label>Payee (optional)</label><input id="issuePayee" placeholder="G address or leave blank">
    <label>Expires in (minutes)</label><input id="issueExpires" value="10">
    <button type="submit">Issue on testnet</button>
    <button type="button" class="secondary" id="issueLoad">Load latest</button>
  </form>
  <div id="issueResult" style="margin-top:14px;"></div>
</section>`;
}

function wireIssue() {
  const form = el('issueForm');
  const result = el('issueResult');
  const loadBtn = el('issueLoad');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = 'Issuing…';
    try {
      const amountXlm = el('issueAmount').value;
      const slots = parseInt(el('issueSlots').value || '1', 10);
      const payee = el('issuePayee').value.trim();
      const mins = parseInt(el('issueExpires').value || '10', 10);
      const stroops = (parseFloat(amountXlm) * 1e7).toFixed(0);
      const amounts = Array(slots).fill(stroops);
      const expiresAt = new Date(Date.now() + mins * 60 * 1000).toISOString();
      const created = await api('/api/mandates', {
        method: 'POST',
        body: JSON.stringify({
          label: el('issueLabel').value || 'untitled',
          amountsStroops: amounts,
          payees: payee ? [payee] : [],
          expiresAt,
          createFunding: true,
        }),
      });
      state.mandates.unshift(created);
      result.innerHTML = `
        <div style="color:var(--accent)">Issued <b>${esc(created.label)}</b></div>
        <div class="hash">mandateId: ${esc(created.mandateId)}</div>
        <div class="hash">channel: ${esc(created.channel)}</div>
        <div class="hash">payer: ${esc(created.payer)}</div>
        <div>slots: ${esc(created.windowSize)} · maxTime: ${esc(created.maxTime)} · mode: ${esc(created.mode)}</div>
        <button class="small secondary" onclick="selectMandate('${esc(created.mandateId)}')">Open in Security Lab &rarr;</button>
      `;
      loadMandates();
    } catch (err) {
      result.innerHTML = `<div style="color:var(--danger)">Error: ${esc(String(err))}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Issue on testnet';
    }
  };
  loadBtn.onclick = async () => {
    await loadMandates();
    const latest = state.mandates[0];
    if (!latest) { result.textContent = 'No mandates issued yet.'; return; }
    result.innerHTML = `<div>Latest: <b>${esc(latest.label)}</b> · <code class="hash">${esc(latest.mandateId)}</code> · <button class="small secondary" onclick="selectMandate('${esc(latest.mandateId)}')">Open &rarr;</button></div>`;
  };
}

window.selectMandate = async (id) => {
  state.selectedTab = 'lab';
  await loadMandate(id);
};

function renderLab() {
  const active = state.active;
  const showing = state.selectedTab === 'lab';
  if (!active) {
    return `<section class="panel" id="panel-lab" style="display:${showing ? 'block' : 'none'}">
    <h2>Security Lab</h2>
    <p class="note">Issue a mandate first, then open it here to run 13 live adversarial attacks and revoke the window on-chain.</p>
    </section>`;
  }
  const m = active.mandate;
  const rec = active.reconciliation || {};
  return `<section class="panel" id="panel-lab" style="display:${showing ? 'block' : 'none'}">
  <h2>Security Lab — ${esc(m.label || 'mandate')}</h2>
  <div class="grid">
    <div class="stat"><div class="v">${m.windowSize}</div><div class="l">slots</div></div>
    <div class="stat"><div class="v">${rec.totals?.SETTLED ?? '—'}</div><div class="l">settled</div></div>
    <div class="stat"><div class="v">${rec.totals?.FENCED ?? '—'}</div><div class="l">fenced</div></div>
    <div class="stat"><div class="v">${rec.totals?.PENDING ?? '—'}</div><div class="l">pending</div></div>
  </div>
  <div style="margin-top:12px">
    <button id="labRun" class="danger">Run attack suite (13 attacks)</button>
    <button id="labRevoke" class="secondary">Revoke remaining window (BumpSequence)</button>
    <button class="secondary" onclick="refreshLab()">Refresh reconciliation</button>
  </div>
  <div id="labReport" style="margin-top:14px;"></div>
  <div id="labRevokeResult" style="margin-top:14px;"></div>
  <h3>Slots</h3>
  <table>
    <thead><tr><th>Slot</th><th>Seq</th><th>Destination</th><th>Amount (stroops)</th><th>State</th><th>Tx</th></tr></thead>
    <tbody>
    ${(m.commitments || []).map((c) => {
      const e = (rec.entries || []).find((x) => x.slot === c.slot);
      const stateCls = e?.state === 'SETTLED' ? 'ok' : e?.state === 'FENCED' ? 'bad' : e?.state === 'EXPIRED' ? 'warn' : '';
      return `<tr><td>${c.slot}</td><td class="hash">${esc(c.seq)}</td><td class="hash">${esc(c.destination)}</td><td>${esc(c.amountStroops)}</td><td class="${stateCls}">${esc(e?.state ?? 'PENDING')}</td><td class="hash">${esc(e?.txHash ?? '—')}</td></tr>`;
    }).join('')}
    </tbody>
  </table>
</section>`;
}

function wireLab() {
  el('labRun').onclick = async () => {
    const btn = el('labRun');
    btn.disabled = true;
    btn.textContent = 'Running…';
    const out = el('labReport');
    out.innerHTML = '';
    try {
      const report = await api(`/api/mandates/${state.active.mandate.mandateId}/attack`, { method: 'POST' });
      out.innerHTML = `<h3>Attack results: <span class="${report.blockedCount === report.total ? 'ok' : 'bad'}">${report.blockedCount}/${report.total} blocked</span></h3>`;
      for (const a of report.attacks) {
        out.insertAdjacentHTML('beforeend', `
          <div class="attack-row">
            <div class="id">${a.id}</div>
            <div style="flex:1">${esc(a.name)} <span style="color:var(--muted);font-size:11px">(${esc(a.category)})</span></div>
            <div>${a.blocked ? '<span class="ok">BLOCKED</span>' : '<span class="bad">NOT BLOCKED</span>'}</div>
            <div class="hash">${esc(a.expectedCode)} → ${esc(a.actualCode)}</div>
          </div>
        `);
      }
      await refreshLab();
    } catch (err) {
      out.innerHTML = `<div style="color:var(--danger)">Attack suite error: ${esc(String(err))}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Run attack suite (13 attacks)';
    }
  };
  el('labRevoke').onclick = async () => {
    const btn = el('labRevoke');
    btn.disabled = true;
    btn.textContent = 'Revoking…';
    const out = el('labRevokeResult');
    try {
      const rev = await api(`/api/mandates/${state.active.mandate.mandateId}/revoke`, { method: 'POST', body: JSON.stringify({ cascade: true }) });
      out.innerHTML = `<div style="color:var(--accent)">Revoked.</div><div class="hash">tx ${esc(rev.revocations?.[0]?.txHash ?? rev.revocations?.[0]?.hash)}</div><div>ledger ${esc(rev.revocations?.[0]?.ledger)}</div>`;
      await refreshLab();
    } catch (err) {
      out.innerHTML = `<div style="color:var(--danger)">Revoke error: ${esc(String(err))}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Revoke remaining window (BumpSequence)';
    }
  };
}

async function refreshLab() {
  if (state.active) await loadMandate(state.active.mandate.mandateId);
}

function renderVerify() {
  const active = state.active;
  const showing = state.selectedTab === 'verify';
  if (!active) {
    return `<section class="panel" id="panel-verify" style="display:${showing ? 'block' : 'none'}">
    <h2>Verify &amp; Reconcile</h2>
    <p class="note">Open a mandate from the Security Lab, then verify a receipt against Horizon.</p>
    </section>`;
  }
  const receipts = active.receipts || [];
  return `<section class="panel" id="panel-verify" style="display:${showing ? 'block' : 'none'}">
  <h2>Verify &amp; Reconcile</h2>
  <div style="margin-bottom:10px">
    <label>Receipt JSON</label><br>
    <textarea id="verifyReceipt" style="width:100%;height:140px;background:#070a0c;border:1px solid var(--line);color:var(--text);border-radius:6px;padding:8px;font-family:monospace;font-size:11px"></textarea>
  </div>
  <button id="verifyBtn">Verify receipt</button>
  <div id="verifyResult" style="margin-top:12px;"></div>
  <h3>Signed receipts for this mandate</h3>
  <table>
    <thead><tr><th>Receipt ID</th><th>Slot</th><th>Destination</th><th>Amount</th><th>Tx hash</th><th>Ledger</th></tr></thead>
    <tbody>
    ${receipts.map((r) => `<tr><td class="hash">${esc(r.receiptId)}</td><td>${esc(r.slot)}</td><td class="hash">${esc(r.destination)}</td><td>${esc(r.amountStroops)}</td><td class="hash">${esc(r.txHash)}</td><td>${esc(r.ledger)}</td></tr>`).join('') || '<tr><td colspan="6" class="note">No signed receipts yet.</td></tr>'}
    </tbody>
  </table>
</section>`;
}

function wireVerify() {
  const active = state.active;
  const receipts = active.receipts || [];
  if (receipts.length) {
    el('verifyReceipt').value = JSON.stringify(receipts[0], null, 2);
  }
  el('verifyBtn').onclick = async () => {
    const btn = el('verifyBtn');
    btn.disabled = true;
    btn.textContent = 'Verifying…';
    const out = el('verifyResult');
    try {
      const text = el('verifyReceipt').value.trim();
      const receipt = JSON.parse(text);
      const result = await api('/api/verify', { method: 'POST', body: JSON.stringify({ receipt, mandateId: active.mandate.mandateId }) });
      const checks = result.checks.map((c) => `<div>${c.ok ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>'} ${esc(c.name)}${c.detail ? ' — ' + esc(c.detail) : ''}</div>`).join('');
      out.innerHTML = `<div style="color:${result.ok ? 'var(--accent)' : 'var(--danger)'}">${result.ok ? 'VERIFIED' : 'FAILED'}</div>${checks}`;
    } catch (err) {
      out.innerHTML = `<div style="color:var(--danger)">Verify error: ${esc(String(err))}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify receipt';
    }
  };
}

window.refreshLab = refreshLab;
window.selectMandate = selectMandate;

// init
loadMeta();
loadMandates();
render();
