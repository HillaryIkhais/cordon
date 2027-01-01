/**
 * Real product screen recording.
 * Every mutating action is triggered through the actual UI button — the purchase
 * is executed by clicking #runAgentBtn (the autonomous agent button).
 * Read-only GET polling is used only to observe progress and retrieve tx status.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';

const PORT = 8787;
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = 'demo/recording';
const CHROME = '/Users/ikhaisoshuare/Library/Caches/ms-playwright/chromium-1260/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const timeline = [];
function mark(name) {
  const t = Number(((Date.now() - T0) / 1000).toFixed(2));
  timeline.push({ name, t });
  console.log(`[record] t=${t}s ${name}`);
}

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: CHROME });
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    recordVideo: { dir: OUT, size: { width: 1920, height: 1080 } },
  });
  const page = await context.newPage();
  const req = page.request;

  const meta = await (await req.get(`${BASE}/api/meta`)).json();
  const providerAddress = meta.identities?.providerStellarAddress || meta.providerAddress;
  console.log('[record] provider address:', providerAddress);

  // ---- 1. Hero + threat framing ----
  mark('open-app');
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await sleep(2000);
  mark('product-architecture');
  await sleep(3000);

  // ---- 2. Set limits / issue mandate ----
  mark('issue-mandate');
  await page.goto(`${BASE}/limits`, { waitUntil: 'networkidle' });
  await page.fill('#issueLabel', 'live-demo-mandate');
  await page.fill('#issueAmount', '0.002');
  await page.fill('#issueSlots', '3');
  await page.fill('#issueExpires', '15');
  if (providerAddress) await page.fill('#issuePayee', providerAddress);
  await sleep(500);
  await page.click('#issueBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('issueFeedback');
    return f && f.textContent.includes('Mandate issued');
  }, null, { timeout: 90000 });
  mark('mandate-issued');

  // ---- 2b. Delegate child mandate to specialist agent ----
  mark('delegate');
  await page.waitForFunction(() => {
    const b = document.getElementById('delegateBlock');
    return b && getComputedStyle(b).display !== 'none';
  }, null, { timeout: 30000 });
  await page.locator('#delegateBlock').scrollIntoViewIfNeeded().catch(() => {});
  await page.fill('#delegateAgent', 'research-agent-1');
  await page.fill('#delegateAmount', '0.001');
  await page.fill('#delegateSlots', '2');
  await page.fill('#delegateExpires', '15');
  await sleep(500);
  await page.click('#delegateBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('delegateFeedback');
    return f && f.textContent.includes('Delegated to');
  }, null, { timeout: 90000 });
  const delegateFeedback = await page.locator('#delegateFeedback').textContent();
  console.log('[record] delegate:', delegateFeedback);
  if (!delegateFeedback.includes('Delegated to')) throw new Error(`Delegation failed: ${delegateFeedback}`);

  // ---- 3. Sequence window visual ----
  mark('sequence-window');
  await page.locator('#sequenceDiagram').scrollIntoViewIfNeeded().catch(() => {});
  await sleep(3000);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(1000);

  // ---- 4a. Proposal-only agent run (real Ollama tool calls, no settlement) ----
  mark('agent-proposal');
  await page.goto(`${BASE}/buy`, { waitUntil: 'networkidle' });
  await page.fill('#agentGoal', 'Fetch the live XLM/USD market snapshot using an available offer and permitted slot');
  await sleep(400);
  await page.click('#proposeAgentBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('agentFeedback');
    return f && (f.textContent.includes('Proposal ready') || f.textContent.includes('Agent stopped') || f.textContent.includes('Agent run failed'));
  }, null, { timeout: 120000 });
  const proposalFeedback = await page.locator('#agentFeedback').textContent();
  console.log('[record] proposal:', proposalFeedback);
  if (!proposalFeedback.includes('Proposal ready')) throw new Error(`Agent proposal failed: ${proposalFeedback}`);
  await sleep(1200);

  // ---- 4b. Autonomous purchase via the actual #runAgentBtn ----
  mark('run-agent');
  await page.click('#runAgentBtn');

  let settledHash = null;
  let settledLedger = null;
  const deadline = Date.now() + 180000;
  let lastLog = 0;
  while (Date.now() < deadline) {
    try {
      const detail = await (await req.get(`${BASE}/api/mandates`)).json();
      const latest = detail.find((m) => m.reconciliation?.entries?.some((e) => e.state === 'SETTLED'));
      if (latest) {
        const entry = latest.reconciliation.entries.find((e) => e.state === 'SETTLED');
        settledHash = entry?.txHash;
      }
    } catch {}
    const state = await page.evaluate(() => {
      const f = document.getElementById('agentFeedback');
      const b = document.getElementById('runAgentBtn');
      return { text: f ? f.textContent : '', busy: b ? b.disabled : false };
    });
    if (!settledLedger) {
      const m = state.text.match(/ledger\s+(\d+)/i);
      if (m) settledLedger = Number(m[1]);
    }
    if (Date.now() - lastLog > 15000) {
      lastLog = Date.now();
      console.log('[record] agent state:', state.text || '(waiting)');
    }
    if (state.text.includes('Agent stopped') || state.text.includes('Agent run failed')) {
      throw new Error(`Agent execution failed: ${state.text}`);
    }
    if (settledHash && settledLedger && !state.busy) break;
    await sleep(1500);
  }
  if (!settledHash) throw new Error('Settlement not found after #runAgentBtn');
  if (!settledLedger) {
    const tx = await (await req.get(`https://horizon-testnet.stellar.org/transactions/${settledHash}`)).json();
    settledLedger = tx.ledger;
  }
  mark(`settled tx=${settledHash} ledger=${settledLedger}`);
  await sleep(2000);

  // ---- 5. Stellar Expert review ----
  mark('open-stellar-expert');
  await page.goto(`https://stellar.expert/explorer/testnet/tx/${settledHash}`, { waitUntil: 'networkidle' });
  await sleep(4000);

  // ---- 6. Try to break it ----
  mark('attack-suite');
  await page.goto(`${BASE}/test`, { waitUntil: 'networkidle' });
  await sleep(800);
  await page.click('#runAttacksBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('labFeedback');
    return f && f.textContent.includes('Attack suite complete');
  }, null, { timeout: 120000 });
  mark(`lab: ${await page.locator('#labFeedback').textContent()}`);
  await sleep(2000);

  // ---- 7. Stop the rest ----
  mark('revoke');
  await page.goto(`${BASE}/limits`, { waitUntil: 'networkidle' });
  await page.click('#revokeBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('revokeFeedback');
    return f && f.textContent.includes('Revocation submitted');
  }, null, { timeout: 60000 });
  mark(`revoke: ${await page.locator('#revokeFeedback').textContent()}`);
  await sleep(2000);

  // ---- 8. Check receipt ----
  mark('verify');
  await page.goto(`${BASE}/receipts`, { waitUntil: 'networkidle' });
  await page.click('#verifyBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('verifyFeedback');
    return f && f.textContent.includes('Verification passed');
  }, null, { timeout: 60000 });
  mark(`verify: ${await page.locator('#verifyFeedback').textContent()}`);
  await sleep(2000);

  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(1000);

  const videoPath = await page.video()?.path();
  const mandateId = await page.evaluate(() => {
    const sel = document.getElementById('mandateSelect');
    return sel && sel.value;
  });
  await browser.close();
  mark('complete');
  fs.writeFileSync('demo/recording/last-run.json', JSON.stringify({
    mandateId, txHash: settledHash, ledger: settledLedger, providerAddress,
    videoPath, timeline,
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
