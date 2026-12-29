/**
 * Real product screen recording.
 * Every mutating action is triggered through the actual UI button.
 * Read-only GET polling is used only to observe progress and retrieve tx hashes.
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
  const providerAddress = meta.identities.providerStellarAddress;
  console.log('[record] provider address:', providerAddress);

  // ---- 1. Hero + threat framing ----
  mark('open-app');
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await sleep(3200);
  await page.waitForFunction(() => {
    const h = document.getElementById('pillHorizon');
    return h && h.classList.contains('pill-ok');
  }, { timeout: 25000 }).catch(() => console.log('[record] horizon pill not yet ok'));

  // ---- 2. Product facts / architecture panel ----
  mark('product-architecture');
  await page.locator('#sequenceDiagram').scrollIntoViewIfNeeded().catch(() => {});
  await sleep(3500);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(1200);

  // ---- 3. Issue mandate via the real submit button (exactly once) ----
  mark('issue-mandate');
  await page.fill('#issueLabel', 'live-demo-mandate');
  await page.fill('#issueAmount', '0.002');
  await page.fill('#issueSlots', '3');
  await page.fill('#issueExpires', '15');
  await page.fill('#issuePayee', providerAddress);
  await sleep(500);
  await page.click('#issueBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('issueFeedback');
    return f && f.textContent.includes('Mandate issued');
  }, { timeout: 90000 });
  const mandateId = await page.waitForFunction(() => {
    const sel = document.getElementById('mandateSelect');
    return sel && sel.value ? sel.value : null;
  }, { timeout: 15000 }).then((h) => h.jsonValue());
  console.log('[record] mandateId:', mandateId);
  if (!mandateId) throw new Error('No mandate issued');

  let detail = await (await req.get(`${BASE}/api/mandates/${mandateId}`)).json();
  const payee = detail.mandate?.commitments?.[0]?.destination;
  if (payee !== providerAddress) throw new Error(`Mandate payee mismatch: ${payee} != ${providerAddress}`);
  mark('mandate-issued');
  await sleep(1800);

  // ---- 4. Sequence window ----
  mark('sequence-window');
  await page.locator('#sequenceDiagram').scrollIntoViewIfNeeded().catch(() => {});
  await sleep(3500);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(1000);

  // ---- 5. Proposal-only agent run (real UI button, no settlement) ----
  mark('agent-proposal');
  await page.fill('#agentGoal', 'Fetch the live XLM/USD market snapshot using an available offer and permitted slot');
  await sleep(300);
  await page.click('#proposeAgentBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('agentFeedback');
    const b = document.getElementById('proposeAgentBtn');
    return f && b && !b.disabled && (
      f.textContent.includes('Proposal ready') || f.textContent.includes('Agent stopped') || f.textContent.includes('Agent run failed')
    );
  }, { timeout: 150000 });
  console.log('[record] proposal feedback:', await page.locator('#agentFeedback').textContent());
  await sleep(1500);

  // ---- 6. Autonomous execution via the real UI button ----
  mark('run-agent');
  await page.click('#runAgentBtn');
  let settledHash = null;
  let settledLedger = null;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    try {
      detail = await (await req.get(`${BASE}/api/mandates/${mandateId}`)).json();
      const receipt = Array.isArray(detail.receipts) ? detail.receipts[detail.receipts.length - 1] : null;
      if (receipt?.txHash) { settledHash = receipt.txHash; settledLedger = receipt.ledger; }
    } catch { /* transient */ }
    const state = await page.evaluate(() => {
      const f = document.getElementById('agentFeedback');
      const b = document.getElementById('runAgentBtn');
      return { text: f ? f.textContent : '', busy: b ? b.disabled : false };
    });
    if (!state.busy && (state.text.includes('Executed.') || state.text.includes('Agent stopped') || state.text.includes('Agent run failed'))) {
      console.log('[record] agent feedback:', state.text);
      break;
    }
    await sleep(2000);
  }
  if (!settledHash) throw new Error('Agent did not settle a testnet transaction');
  mark(`settled tx=${settledHash} ledger=${settledLedger}`);
  await sleep(2500);

  // ---- 7. Stellar Expert record (testnet) ----
  mark('open-stellar-expert');
  await page.goto(`https://stellar.expert/explorer/testnet/tx/${settledHash}`, { waitUntil: 'networkidle' });
  await sleep(6000);

  // ---- 8. Back to app: adversarial attack suite via real button ----
  mark('attack-suite');
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await sleep(900);
  await page.waitForFunction(() => {
    const sel = document.getElementById('mandateSelect');
    return sel && sel.value === mandateId;
  }, { timeout: 15000 }).catch(() => {});
  await page.click('#runAttacksBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('labFeedback');
    return f && (f.textContent.includes('Attack suite complete') || f.textContent.includes('Attack suite failed'));
  }, { timeout: 120000 });
  mark(`lab: ${await page.locator('#labFeedback').textContent()}`);
  await sleep(3000);

  // ---- 9. Revocation via the real UI button ----
  mark('revoke');
  await page.click('#revokeBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('revokeFeedback');
    return f && (f.textContent.includes('Revocation submitted') || f.textContent.includes('Revoke failed'));
  }, { timeout: 90000 });
  mark(`revoke: ${await page.locator('#revokeFeedback').textContent()}`);
  await page.locator('#sequenceDiagram').scrollIntoViewIfNeeded().catch(() => {});
  await sleep(3000);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(800);

  // ---- 10. Independent receipt verification via the real UI button ----
  mark('verify');
  await page.click('#verifyBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('verifyFeedback');
    return f && (f.textContent.includes('Verification passed') || f.textContent.includes('Verification failed'));
  }, { timeout: 90000 });
  mark(`verify: ${await page.locator('#verifyFeedback').textContent()}`);
  await sleep(3500);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(1800);

  const videoPath = await page.video()?.path();
  await browser.close();
  mark('complete');
  fs.writeFileSync('demo/recording/last-run.json', JSON.stringify({
    mandateId, txHash: settledHash, ledger: settledLedger, providerAddress,
    videoPath, timeline,
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
