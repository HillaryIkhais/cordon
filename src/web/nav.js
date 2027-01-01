/**
 * Cordon page navigation (real routes, one document per page).
 *
 * Each page is a separate HTML document with its own URL:
 *   /        Overview
 *   /limits  Approve a finite batch of purchases
 *   /buy     Let the agent buy from the batch
 *   /test    Try to break the batch (security lab)
 *   /receipts Check what was bought and what got cancelled
 *   /mission  Run one continuous autonomous purchasing mission
 *
 * Native anchor navigation handles view switching. This module only marks the
 * current page's tab as active and keeps the nav caption in sync.
 */

const PAGES = {
  '/': 'overview',
  '/limits': 'mandates',
  '/buy': 'agent',
  '/test': 'lab',
  '/receipts': 'receipts',
  '/mission': 'mission',
};

const TITLES = {
  overview: 'Cordon — Approve the purchases. Cancel everything unused.',
  mandates: 'Approve batch — Cordon',
  agent: 'Let it buy — Cordon',
  lab: 'Test limits — Cordon',
  receipts: 'Check receipt — Cordon',
  mission: 'Autonomous fleet — Cordon',
};

function currentPage() {
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  return PAGES[path] || 'overview';
}

function activate(page) {
  const target = PAGES[window.location.pathname.replace(/\/$/, '') || '/'] || 'overview';

  // Mark the current page's tab active; all others inactive.
  for (const [path, name] of Object.entries(PAGES)) {
    const tab = document.getElementById(`tab-${name}`);
    const active = name === target;
    if (tab) {
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-current', active ? 'page' : 'false');
      tab.tabIndex = active ? 0 : -1;
    }
  }

  document.title = TITLES[target];
}

function bindNav() {
  // [data-go] buttons are now native <a href> links; no JS interception needed.
  // The browser handles navigation; this module only reflects the active state.
  activate(currentPage());
}

bindNav();
