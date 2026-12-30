/* ============================================================
   CORDON — deterministic motion-graphics engine (seek(t))
   Pure function of t in [0, 10): no accumulated state, no
   randomness, frame-identical on every replay.
   Also drives the live ticker from /api/meta and scroll reveals.
   ============================================================ */

const LOOP = 10;

function clamp01(x) {
  return Math.max(0, Math.min(1, x));
}
function phase(t, a, b) {
  return clamp01((t - a) / (b - a));
}
function easeOut(x) {
  return 1 - Math.pow(1 - x, 3);
}
function easeInOut(x) {
  return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
}

function startMotionStage() {
  const svg = document.getElementById('motionSvg');
  const clock = document.getElementById('motionClock');
  if (!svg) return;

  const g = (name) => svg.querySelector(`[data-m="${name}"]`);
  const parts = {
    owner: g('owner'),
    rack: g('rack'),
    env1: g('env1'),
    env2: g('env2'),
    env3: g('env3'),
    gate: g('gate'),
    beam: g('beam'),
    agent: g('agent'),
    live: g('live'),
    receipt: g('receipt'),
    fence: g('fence'),
  };
  const foot = document.querySelector('.motion-stage-foot');
  const footSteps = foot ? Array.from(foot.children) : [];

  function seek(t) {
    const s = ((t % LOOP) + LOOP) % LOOP;
    if (clock) clock.textContent = `${s.toFixed(1).padStart(4, '0')}s`;

    // 0.0 - 1.4 : owner vault and envelope rack stamp in
    const ownerIn = easeOut(phase(s, 0.0, 0.55));
    const rackIn = easeOut(phase(s, 0.25, 0.9));
    const e1 = easeOut(phase(s, 0.5, 1.05));
    const e2 = easeOut(phase(s, 0.7, 1.25));
    const e3 = easeOut(phase(s, 0.9, 1.45));

    if (parts.owner) {
      parts.owner.setAttribute('opacity', ownerIn.toFixed(3));
      parts.owner.setAttribute('transform', `translate(${((1 - ownerIn) * -26).toFixed(2)} ${((1 - ownerIn) * 10).toFixed(2)})`);
    }
    if (parts.rack) {
      parts.rack.setAttribute('opacity', rackIn.toFixed(3));
      parts.rack.setAttribute('transform', `translate(0 ${((1 - rackIn) * -16).toFixed(2)})`);
    }
    [[parts.env1, e1], [parts.env2, e2], [parts.env3, e3]].forEach(([el, p]) => {
      if (!el) return;
      el.setAttribute('opacity', p.toFixed(3));
      el.setAttribute('transform', `translate(${((1 - p) * -34).toFixed(2)} 0)`);
    });

    // 1.4 - 3.3 : gate + agent appear, S+1 slides toward the policy gate
    const gateIn = easeOut(phase(s, 1.25, 1.85));
    const agentIn = easeOut(phase(s, 1.45, 2.05));
    if (parts.gate) {
      parts.gate.setAttribute('opacity', gateIn.toFixed(3));
      parts.gate.setAttribute('transform', `translate(${((1 - gateIn) * 24).toFixed(2)} 0)`);
    }
    if (parts.agent) {
      parts.agent.setAttribute('opacity', agentIn.toFixed(3));
      parts.agent.setAttribute('transform', `translate(0 ${((1 - agentIn) * 20).toFixed(2)})`);
    }

    const travel = easeInOut(phase(s, 1.9, 3.2));
    if (parts.live) {
      const active = s >= 1.85 && s <= 4.25;
      parts.live.setAttribute('opacity', active ? '1' : '0');
      if (s <= 3.2) {
        // rack -> gate
        const x = 300 + travel * 176;
        const y = 153 - Math.sin(travel * Math.PI) * 8;
        parts.live.setAttribute('transform', `translate(${x.toFixed(2)} ${y.toFixed(2)})`);
      } else {
        // gate -> agent -> receipt
        const down = easeInOut(phase(s, 3.2, 4.25));
        const x = 476 + down * 56;
        const y = 153 + down * 185;
        parts.live.setAttribute('transform', `translate(${x.toFixed(2)} ${y.toFixed(2)})`);
      }
    }
    if (parts.beam) {
      const beamOn = s >= 1.8 && s <= 3.35;
      parts.beam.setAttribute('opacity', beamOn ? '1' : '0.18');
      parts.beam.setAttribute('stroke-dashoffset', (-(s * 42) % 15).toFixed(2));
    }

    // 3.3 - 4.5 : S+1 settled (acid highlight on envelope 1)
    const settled = easeOut(phase(s, 3.3, 4.1));
    if (parts.env1) {
      const rect = parts.env1.querySelector('rect');
      if (rect) rect.setAttribute('fill', settled > 0.5 ? '#d7ff3f' : '#f4f1e7');
      const label = parts.env1.querySelector('text:nth-of-type(3)');
      if (label) label.textContent = settled > 0.5 ? 'SETTLED · HORIZON ✓' : 'OWNER + PAYER SIGNATURE';
    }
    if (parts.receipt) {
      const rp = easeOut(phase(s, 3.95, 4.5));
      parts.receipt.setAttribute('opacity', rp.toFixed(3));
      parts.receipt.setAttribute('transform', `translate(${((1 - rp) * 18).toFixed(2)} 0) rotate(${((1 - rp) * -4).toFixed(2)} 534 338)`);
    }

    // 5.0 - 7.2 : BumpSequence hazard fence wipes over unspent envelopes
    const fenceP = easeInOut(phase(s, 5.0, 6.4));
    if (parts.fence) {
      parts.fence.setAttribute('opacity', fenceP > 0.01 ? '0.96' : '0');
      parts.fence.setAttribute('clip-path', `inset(0 ${((1 - fenceP) * 100).toFixed(2)}% 0 0)`);
    }
    [[parts.env2, 5.4], [parts.env3, 5.7]].forEach(([el, start]) => {
      if (!el) return;
      const rect = el.querySelector('rect');
      if (rect) rect.setAttribute('fill', s >= start ? '#ffe1db' : '#f4f1e7');
    });

    // 8.6 - 10 : reset (clean hard cut back to blank rack)
    if (s > 8.9) {
      const reset = phase(s, 8.9, 9.5);
      const fade = 1 - reset;
      if (parts.receipt) parts.receipt.setAttribute('opacity', fade.toFixed(3));
      if (parts.fence) parts.fence.setAttribute('opacity', (0.96 * fade).toFixed(3));
      if (parts.env1) {
        const rect = parts.env1.querySelector('rect');
        if (rect) rect.setAttribute('fill', '#f4f1e7');
      }
    }

    // Stage foot step highlight
    const step = s < 1.9 ? 0 : s < 3.3 ? 1 : s < 5.0 ? 2 : s < 8.9 ? 3 : 0;
    footSteps.forEach((el, i) => {
      el.style.color = i === step ? '#d7ff3f' : '#8b928e';
      el.style.textDecoration = i === step ? 'underline' : 'none';
      el.style.textUnderlineOffset = '4px';
    });
  }

  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) {
    seek(7.2);
    return;
  }

  let start = null;
  function frame(now) {
    if (start === null) start = now;
    seek((now - start) / 1000);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

/* ---------- LIVE TICKER (facts only, sourced from /api/meta) ---------- */

async function startTicker() {
  const track = document.getElementById('tickerTrack');
  if (!track) return;
  const facts = [
    'CORDON · SPEND AUTHORITY WITHOUT A SIGNING IDENTITY',
    'STELLAR TESTNET · NO MONETARY VALUE',
    'SEQUENCE-FENCED PRE-AUTHORIZATION',
    'ON-CHAIN REVOCATION VIA BUMPSEQUENCE',
  ];
  try {
    const res = await fetch('/api/meta');
    if (res.ok) {
      const meta = await res.json();
      if (meta?.mode) facts.push(`MODE: ${String(meta.mode).toUpperCase()}`);
      if (meta?.horizon) facts.push(`HORIZON: ${String(meta.horizon)}`);
      if (meta?.agentProvider) {
        facts.push(`AGENT: ${meta.agentProvider.kind}/${meta.agentProvider.model} · ${meta.agentProvider.available ? 'LOCAL DEMO' : 'UNAVAILABLE'}`);
      }
      if (Array.isArray(meta?.policyOrder)) facts.push(`${meta.policyOrder.length} DETERMINISTIC POLICY CHECKS`);
      const proof = meta?.proof;
      if (proof) {
        const n = Array.isArray(proof.settlements) ? proof.settlements.length : 0;
        facts.push(`RECORDED TESTNET PROOF: ${n} SETTLEMENTS · ${String(proof.issuedAt || '').slice(0, 10)}`);
      }
      if (meta?.honestNote) facts.push(String(meta.honestNote));
    }
  } catch {
    // Keep static facts if meta is unreachable.
  }
  // Duplicate once so translateX(-50%) loops seamlessly.
  const html = facts.concat(facts).map((f) => `<span>${escapeHtml(f)}</span>`).join('');
  track.innerHTML = html;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

/* ---------- SCROLL REVEAL ---------- */

function startReveals() {
  const items = document.querySelectorAll('.reveal');
  if (!items.length) return;
  if (!('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('in'));
    return;
  }
  const obs = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        e.target.classList.add('in');
        obs.unobserve(e.target);
      }
    }
  }, { threshold: 0.06, rootMargin: '0px 0px -30px 0px' });
  items.forEach((el) => obs.observe(el));
}

startMotionStage();
startTicker();
startReveals();
