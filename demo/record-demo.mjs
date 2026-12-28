import { chromium } from 'playwright';

const PORT = 8788;
const BASE = `http://127.0.0.1:${PORT}`;

async function main() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    recordVideo: { dir: 'demo/recording', size: { width: 1280, height: 720 } },
  });
  const page = await context.newPage();

  // 1. Open the app
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await page.screenshot({ path: 'demo/01-home.png', fullPage: true });

  // 2. Click Issue Mandate tab
  await page.click('button[data-tab="issue"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'demo/02-issue-tab.png', fullPage: true });

  // 3. Fill the form
  await page.fill('input#issueLabel', 'demo-mandate');
  await page.fill('input#issueAmount', '0.002');
  await page.fill('input#issueSlots', '3');
  await page.fill('input#issueExpires', '10');
  await page.screenshot({ path: 'demo/03-issue-form.png', fullPage: true });

  // 4. Issue the mandate
  await page.click('button[type="submit"]');
  await page.waitForTimeout(3000);
  await page.screenshot({ path: 'demo-04-issued.png', fullPage: true });

  // Get the mandate ID from the result
  const mandateId = await page.evaluate(() => {
    const result = document.getElementById('issueResult');
    return result?.textContent?.match(/mandateId:\s*([^\s]+)/)?.[1] || '';
  });
  console.log('Mandate ID:', mandateId);

  // 5. Click Security Lab tab
  await page.click('button[data-tab="lab"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'demo-05-lab-tab.png', fullPage: true });

  // 6. Open the mandate in the lab
  await page.evaluate((id) => {
    window.selectMandate(id);
  }, mandateId);
  await page.waitForTimeout(2000);
  await page.screenshot({ path: 'demo-06-lab-mandate.png', fullPage: true });

  // 7. Run attack suite
  await page.click('#labRun');
  await page.waitForTimeout(5000);
  await page.screenshot({ path: 'demo-07-attacks.png', fullPage: true });

  // 8. Revoke
  await page.click('#labRevoke');
  await page.waitForTimeout(3000);
  await page.screenshot({ path: 'demo-08-revoked.png', fullPage: true });

  // 9. Click Verify tab
  await page.click('button[data-tab="verify"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'demo-09-verify-tab.png', fullPage: true });

  await browser.close();
  console.log('Demo recording complete.');
}

main().catch(console.error);
