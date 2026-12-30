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
  const providerAddress = meta.identities?.providerStellarAddress || meta.providerAddress;
  console.log('[record] provider address:', providerAddress);

  // ---- 1. Hero + threat framing ----
  mark('open-app');
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await sleep(2000);

  // ---- 2. Set limits / issue mandate ----
  mark('set-limits');
  await page.click('#tab-mandates');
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
  console.log('[record] mandate issued');
  console.log('[record] mandateId:', await page.evaluate(() => {
    const sel = document.getElementById('mandateSelect');
    return sel && sel.value;
  }));

  // ---- 3. Sequence window visual ----
  mark('limits-visual');
  await page.locator('#sequenceDiagram').scrollIntoViewIfNeeded().catch(() => {});
  await sleep(3000);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(1000);

  // ---- 4. Let agent buy or manual execution ----
  mark('let-buy');
  await page.click('#tab-agent');
  await page.fill('#agentGoal', 'Buy the cheapest available market-data offer that fits this mandate');
  await sleep(300);
  
  // Use manual execution for reliability (doesn't depend on Ollama)
  await page.click('#runManualBtn');
  let settledHash = null;
  let settledLedger = null;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const detail = await (await req.get(`${BASE}/api/mandates`)).json();
      const latest = detail.find((m: any) => m.reconciliation?.entries?.some((e: any) => e.state === 'SETTLED'));
      if (latest) {
        const entry = latest.reconciliation.entries.find((e: any) => e.state === 'SETTLED');
        settledHash = entry?.txHash;
        settledLedger = entry?.ledger;
      }
    } catch {}
    const state = await page.evaluate(() => {
      const f = document.getElementById('agentFeedback');
      const b = document.getElementById('runManualBtn');
      return { text: f ? f.textContent : '', busy: b ? b.disabled : false };
    });
    if (settledHash && settledLedger) break;
    await sleep(2000);
  }
  if (!settledHash) throw new Error('Settlement not found');
  mark(`settled tx=${settledHash} ledger=${settledLedger}`);
  await sleep(2000);

  // ---- 5. Stellar Expert review ----
  mark('public-record');
  await page.goto(`https://stellar.expert/explorer/testnet/tx/${settledHash}`, { waitUntil: 'networkidle' });
  await sleep(4000);

  // ---- 6. Try to break it ----
  mark('try-break-it');
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await sleep(800);
  await page.click('#tab-lab');
  await page.click('#runAttacksBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('labFeedback');
    return f && f.textContent.includes('Attack suite complete');
  }, null, { timeout: 120000 });
  mark(`lab: ${await page.locator('#labFeedback').textContent()}`);
  await sleep(2000);

  // ---- 7. Stop the rest ----
  mark('stop-rest');
  await page.click('#tab-mandates');
  await page.click('#revokeBtn');
  await page.waitForFunction(() => {
    const f = document.getElementById('revokeFeedback');
    return f && f.textContent.includes('Revocation submitted');
  }, null, { timeout: 60000 });
  mark(`revoke: ${await page.locator('#revokeFeedback').textContent()}`);
  await sleep(2000);

  // ---- 8. Check receipt ----
  mark('check-receipt');
  await page.click('#tab-receipts');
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