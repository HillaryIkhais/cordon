/**
 * Cordon multi-view router.
 *
 * Each view is a distinct panel in the app shell (not one long scroll page).
 * Routing uses URL hashes so views are deep-linkable and browser Back works.
 * All existing DOM IDs stay mounted so app.js / motion.js state is preserved
 * across view switches (an in-flight agent run keeps running in the background).
 */
const VIEWS = ['overview', 'mandates', 'agent', 'lab', 'receipts'];

const TITLES = {
  overview: 'Cordon — Spend authority without handing over a key',
  mandates: 'Mandates & sequence windows — Cordon',
  agent: 'Agent execution — Cordon',
  lab: 'Security lab — Cordon',
  receipts: 'Receipts & delivery — Cordon',
};

function currentView() {
  const hash = window.location.hash.replace(/^#/, '').trim();
  return VIEWS.includes(hash) ? hash : 'overview';
}

function activate(view, { focus = false, pushHash = true } = {}) {
  const target = VIEWS.includes(view) ? view : 'overview';

  for (const name of VIEWS) {
    const section = document.getElementById(`view-${name}`);
    const tab = document.getElementById(`tab-${name}`);
    const active = name === target;
    if (section) {
      section.hidden = !active;
      section.classList.toggle('is-active', active);
      if (active) {
        // Reveal animations for views that were hidden when the observer ran.
        section.querySelectorAll('.reveal').forEach((el) => el.classList.add('in'));
      }
    }
    if (tab) {
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
    }
  }

  document.title = TITLES[target];
  if (pushHash && window.location.hash !== `#${target}`) {
    history.pushState(null, '', `#${target}`);
  }
  const main = document.getElementById('main');
  if (focus && main) {
    main.focus({ preventScroll: true });
  }
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
}

function bindNav() {
  const tabs = Array.from(document.querySelectorAll('.nav-tab[data-view]'));
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => activate(tab.dataset.view));
  });

  // WAI-ARIA tablist keyboard behavior.
  const tablist = document.querySelector('.nav-tabs');
  if (tablist) {
    tablist.addEventListener('keydown', (ev) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx < 0) return;
      let next = null;
      if (ev.key === 'ArrowRight') next = (idx + 1) % tabs.length;
      else if (ev.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = tabs.length - 1;
      if (next !== null) {
        ev.preventDefault();
        tabs[next].focus();
        activate(tabs[next].dataset.view);
      }
    });
  }

  // Overview jump buttons switch views via data-go.
  document.querySelectorAll('[data-go]').forEach((btn) => {
    btn.addEventListener('click', () => activate(btn.dataset.go, { focus: true }));
  });

  window.addEventListener('popstate', () => activate(currentView(), { pushHash: false }));
  window.addEventListener('hashchange', () => activate(currentView(), { pushHash: false }));

  activate(currentView(), { pushHash: false });
}

bindNav();
