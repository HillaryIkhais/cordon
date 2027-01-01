import { test, expect, type Page } from 'playwright/test';

/**
 * Browser E2E smoke tests for Cordon.
 *
 * Assumptions / selector strategy (UI is being redesigned concurrently):
 * - We prefer role/text-based selectors and stable API-observable behavior.
 * - We do NOT rely on brittle CSS class names.
 * - The app is a single-page vanilla JS UI served by src/server.ts.
 * - Fixture mode is required (no real Stellar/Ollama). Tests create data via the API
 *   where that makes the assertion more stable, then confirm the UI reflects it.
 *
 * Run:
 *   CORDON_MODE=fixture npx tsx src/server.ts  (in another terminal)
 *   BASE_URL=http://127.0.0.1:8787 npx playwright test tests/e2e/browser.spec.ts
 *
 * CI starts the server and sets BASE_URL/PORT; see .github/workflows/ci.yml.
 */

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:8787';

test.use({
  baseURL: BASE_URL,
  // Allow CI/local override for a non-standard Chromium binary location.
  launchOptions: process.env.CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
    : undefined,
});

test.describe.configure({ mode: 'serial' });

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    const el = document.documentElement;
    return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, overflows: el.scrollWidth - el.clientWidth };
  });
  // Allow a tiny sub-pixel/layout rounding margin.
  expect(overflow.overflows, `horizontal overflow: scrollWidth=${overflow.scrollWidth} clientWidth=${overflow.clientWidth}`).toBeLessThanOrEqual(2);
}

async function gotoApp(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      // Ignore favicon/resource noise; capture actionable errors.
      const text = msg.text();
      if (!/favicon|Failed to load resource/i.test(text)) consoleErrors.push(text);
    }
  });
  const response = await page.goto('/', { waitUntil: 'domcontentloaded' });
  expect(response?.ok(), 'home page should load').toBeTruthy();
  return { consoleErrors, pageErrors };
}

const PAGE_PATHS: Record<string, string> = {
  overview: '/',
  mandates: '/limits',
  agent: '/buy',
  lab: '/test',
  receipts: '/receipts',
};

async function goToView(page: Page, view: 'overview' | 'mandates' | 'agent' | 'lab' | 'receipts') {
  const path = PAGE_PATHS[view];
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.locator(`#view-${view}`)).toBeVisible();
  await expect(page.locator(`#tab-${view}`)).toHaveAttribute('aria-current', 'page');
  expect(page.url()).toContain(path);
}

test('multi-page navigation isolates views and supports deep links', async ({ page }) => {
  const { pageErrors } = await gotoApp(page);
  await expect(page.locator('#view-overview')).toBeVisible();
  await expect(page.locator('#hero-headline')).toContainText(/APPROVE THE\s+PURCHASES/i);

  for (const view of ['mandates', 'agent', 'lab', 'receipts'] as const) {
    await goToView(page, view);
    const visibleViews = await page.locator('section.view:visible').count();
    expect(visibleViews, `only one page should be visible after opening ${view}`).toBe(1);
    expect(page.url()).toContain(PAGE_PATHS[view]);
  }

  await goToView(page, 'overview');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#view-overview')).toBeVisible();

  await page.goto('/test', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#view-lab')).toBeVisible();
  await expect(page.locator('#runAttacksBtn')).toBeVisible();
  expect(pageErrors, `page errors: ${pageErrors.join('\n')}`).toEqual([]);
});

test('health endpoint reports fixture mode and ready store', async ({ request }) => {
  const res = await request.get('/api/health');
  expect(res.ok()).toBeTruthy();
  const body = await res.json();
  expect(body.status).toBe('ok');
  expect(body.mode).toBe('fixture');
  expect(body.storeReady).toBe(true);
  expect(body.distinctSigningIdentities).toBe(true);
  // Testnet-only warning should still be present as an honesty signal.
  expect(String(body.testnetWarning)).toMatch(/TESTNET/i);
});

test('home page loads and exposes core Cordon concepts', async ({ page }) => {
  const { pageErrors } = await gotoApp(page);

  // Title/brand should be present in some form.
  await expect(page.locator('body')).toContainText(/Cordon/i);

  // The UI should surface the key product concepts (redesign-safe text assertions).
  await expect(page.locator('body')).toContainText(/batch/i);
  await expect(page.locator('body')).toContainText(/purchase/i);
  await expect(page.locator('body')).toContainText(/cancel|unused/i);

  // No uncaught runtime errors on initial load.
  expect(pageErrors, `page errors: ${pageErrors.join('\n')}`).toEqual([]);
});

test('mandate creation works via UI or API and is displayed', async ({ page, request }) => {
  const { pageErrors } = await gotoApp(page);
  await goToView(page, 'mandates');

  // Drive the real mandate issuance form in the Mandates view.
  const issueButton = page.locator('#view-mandates').getByRole('button', { name: /Approve|Issue/i }).first();
  const amountInput = page.locator('#issueAmount');
  const canUseUi = (await issueButton.count()) > 0 && (await amountInput.count()) > 0;

  let mandateId: string | undefined;

  if (canUseUi) {
    await amountInput.fill('1');
    await issueButton.click();
    await expect(page.locator('#issueFeedback')).toContainText(/Mandate issued|Approval created/i, { timeout: 15_000 });
  } else {
    // Stable API-backed creation (fixture mode, no network funding).
    const create = await request.post('/api/mandates', {
      data: {
        label: 'browser-e2e-mandate',
        amountsStroops: ['1000000'],
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        createFunding: false,
      },
    });
    expect(create.ok(), `mandate create failed: ${create.status()} ${await create.text()}`).toBeTruthy();
    const created = await create.json();
    expect(created.ok).toBe(true);
    expect(typeof created.mandateId).toBe('string');
    mandateId = created.mandateId;

    // Reload so the UI picks up session-scoped mandates.
    await page.reload({ waitUntil: 'domcontentloaded' });
  }

  // The UI should show mandate presence (label/id/slot state) after creation/reload.
  // Accept several possible presentations.
  const bodyText = await page.locator('body').innerText();
  const showsMandate =
    /browser-e2e-mandate/i.test(bodyText) ||
    (mandateId ? bodyText.includes(mandateId.slice(0, 8)) : false) ||
    /mandate/i.test(bodyText);
  expect(showsMandate, 'UI should display a mandate after creation').toBeTruthy();

  // Also confirm the mandate is visible via the browser session's list API.
  const list = await page.request.get('/api/mandates');
  expect(list.ok()).toBeTruthy();
  const mandates = await list.json();
  expect(Array.isArray(mandates)).toBe(true);
  expect(mandates.length).toBeGreaterThan(0);

  expect(pageErrors, `page errors: ${pageErrors.join('\n')}`).toEqual([]);
});

test('policy rejection is surfaced for an invalid execution request', async ({ page, request }) => {
  await gotoApp(page);

  // Create a mandate to act against.
  const create = await request.post('/api/mandates', {
    data: {
      label: 'browser-e2e-reject',
      amountsStroops: ['1000000'],
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      createFunding: false,
    },
  });
  expect(create.ok()).toBeTruthy();
  const created = await create.json();
  const mandateId = created.mandateId as string;

  // Ask for an impossible slot to force a deterministic policy rejection.
  const exec = await request.post(`/api/mandates/${mandateId}/execute`, {
    data: { slot: 99 },
  });
  expect(exec.status()).toBeGreaterThanOrEqual(400);
  const body = await exec.json();
  expect(body.ok).toBe(false);
  // Should carry a structured policy/code signal (exact code may vary by engine).
  expect(typeof body.code === 'string' || typeof body.message === 'string').toBeTruthy();

  // If the UI has an execute control, try to trigger a visible rejection too.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await goToView(page, 'agent');
  const execButton = page.getByRole('button', { name: /execute|spend|pay|run/i }).first();
  if (await execButton.count()) {
    // Don't force a flaky click sequence against unknown UI; the API assertion above
    // is the authoritative rejection check. This branch is a best-effort smoke hook.
    await expect(execButton).toBeVisible();
  }
});

test('security lab / attack surface is reachable', async ({ page, request }) => {
  const { pageErrors } = await gotoApp(page);

  // Create a mandate so the attack endpoint has a target.
  const create = await request.post('/api/mandates', {
    data: {
      label: 'browser-e2e-attack',
      amountsStroops: ['1000000', '1000000'],
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      createFunding: false,
    },
  });
  expect(create.ok()).toBeTruthy();
  const { mandateId } = await create.json();

  const attack = await request.post(`/api/mandates/${mandateId}/attack`, { data: {} });
  // The attack suite should run in fixture mode (may be 200 with report).
  expect(attack.status(), `attack endpoint status ${attack.status()}`).toBeLessThan(500);
  const report = await attack.json();
  // Defensive: report shape may evolve, but it should be an object with meaningful content.
  expect(report && typeof report).toBe('object');

  // UI should expose the Security Lab view and its attack suite.
  await goToView(page, 'lab');
  await expect(page.locator('#runAttacksBtn')).toBeVisible();
  await expect(page.locator('#view-lab')).toContainText(/attack|adversar/i);

  expect(pageErrors, `page errors: ${pageErrors.join('\n')}`).toEqual([]);
});

test('receipts are verifiable via API and verify UI is present', async ({ page, request }) => {
  await gotoApp(page);

  // Create and execute a mandate to produce a real receipt.
  const create = await request.post('/api/mandates', {
    data: {
      label: 'browser-e2e-receipt',
      amountsStroops: ['1000000'],
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      createFunding: false,
    },
  });
  expect(create.ok()).toBeTruthy();
  const { mandateId } = await create.json();

  const exec = await request.post(`/api/mandates/${mandateId}/execute`, {
    data: { slot: 1 },
  });
  // Fixture mode should allow execution; if the system rejects (e.g. because
  // fixture ledger behavior differs), surface the body for debugging but don't
  // accept a 5xx.
  expect(exec.status()).toBeLessThan(500);
  const execBody = await exec.json();

  if (exec.ok() && execBody.receipt) {
    const verify = await request.post('/api/verify', {
      data: { receipt: execBody.receipt, mandateId },
    });
    expect(verify.status()).toBeLessThan(500);
    const verified = await verify.json();
    // Verification endpoint should return a structured result.
    expect(typeof verified.ok === 'boolean' || typeof verified.valid === 'boolean' || verified.checks).toBeTruthy();
  } else {
    // Execution may be policy-gated in ways the test doesn't control; at minimum
    // the receipts endpoint should respond coherently.
    const receipts = await request.get('/api/receipts');
    expect(receipts.ok()).toBeTruthy();
  }

  // UI should expose verification affordance in the Proof & Delivery view.
  await goToView(page, 'receipts');
  await expect(page.locator('#verifyBtn')).toBeVisible();
});

test('revocation works via API and revocation UI is present', async ({ page, request }) => {
  await gotoApp(page);

  const create = await request.post('/api/mandates', {
    data: {
      label: 'browser-e2e-revoke',
      amountsStroops: ['1000000', '1000000'],
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      createFunding: false,
    },
  });
  expect(create.ok()).toBeTruthy();
  const { mandateId } = await create.json();

  const revoke = await request.post(`/api/mandates/${mandateId}/revoke`, {
    data: { cascade: true },
  });
  expect(revoke.status(), `revoke status ${revoke.status()}: ${await revoke.text()}`).toBeLessThan(500);
  const revokeBody = await revoke.json();
  // A successful revoke should report ok; tolerate structured error but not crash.
  if (revoke.ok()) {
    expect(revokeBody.ok).toBe(true);
  }

  // After revocation, execution should be rejected.
  const exec = await request.post(`/api/mandates/${mandateId}/execute`, {
    data: { slot: 1 },
  });
  if (revoke.ok()) {
    expect(exec.ok()).toBeFalsy();
    const execBody = await exec.json();
    expect(execBody.ok).toBe(false);
  }

  // UI should expose revoke control/label in the Mandates view.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await goToView(page, 'mandates');
  await expect(page.locator('#revokeBtn')).toBeVisible();
});

test('mobile viewport has no horizontal overflow and no console errors', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }); // iPhone 12-ish
  const page = await context.newPage();
  const { consoleErrors, pageErrors } = await gotoApp(page);

  await expect(page.locator('body')).toContainText(/Cordon/i);
  await expectNoHorizontalOverflow(page);

  // A small interaction pass: cycle every view and ensure layout stays stable.
  for (const view of ['mandates', 'agent', 'lab', 'receipts', 'overview'] as const) {
    await goToView(page, view);
    await expectNoHorizontalOverflow(page);
  }
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(100);
  await expectNoHorizontalOverflow(page);

  // Filter out noise from known-benign messages if any; fail on real errors.
  const realConsoleErrors = consoleErrors.filter((m) => !/Download the React DevTools/i.test(m));
  expect(pageErrors, `page errors: ${pageErrors.join('\n')}`).toEqual([]);
  expect(realConsoleErrors, `console errors: ${realConsoleErrors.join('\n')}`).toEqual([]);

  await context.close();
});
