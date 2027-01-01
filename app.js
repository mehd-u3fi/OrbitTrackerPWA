// App shell: tab bar, navigation stack and screen registry.

import { h, Icons, esc } from './js/format.js';
import { Store, Scheduler } from './js/store.js';
import { initStorage, flushStorage, requestPersistentStorage, storagePersisted, storageLoaded } from './js/storage.js';
import { seedCatalogIfNeeded, rescheduleAlerts, onOpenPass } from './js/services.js';
import { registerCatalogScreens } from './js/views.js';
import { registerSkyScreens } from './js/views2.js';

export const Screens = {};
registerCatalogScreens(Screens);
registerSkyScreens(Screens);

const TABS = [
  { id: 'satellites', title: 'Satellites', icon: Icons.satellites },
  { id: 'globe', title: 'Globe', icon: Icons.globe },
  { id: 'point', title: 'Point', icon: Icons.point },
  { id: 'log', title: 'Log', icon: Icons.log },
  { id: 'stations', title: 'Stations', icon: Icons.stations }
];

export const Nav = {
  tab: 'satellites',
  stacks: { satellites: [], globe: [], point: [], log: [], stations: [] },
  current() {
    const stack = Nav.stacks[Nav.tab];
    return stack.length ? stack[stack.length - 1] : { name: Nav.tab, params: {} };
  },
  isBase() {
    return !Nav.stacks[Nav.tab].length;
  },
  push(name, params = {}) {
    const definition = Screens[name];
    if (definition?.fullScreen) {
      // Full-screen stages replace the stack entry so returning pops cleanly.
    }
    Nav.stacks[Nav.tab].push({ name, params });
    renderApp();
  },
  back() {
    Nav.stacks[Nav.tab].pop();
    renderApp();
  },
  switchTab(tab) {
    Nav.tab = tab;
    renderApp();
  },
  refresh() {
    renderApp();
  }
};

let cleanups = [];

function runCleanups() {
  for (const fn of cleanups) {
    try { fn(); } catch { /* ignore */ }
  }
  cleanups = [];
}

function renderTabBar() {
  const bar = h('<div class="tabbar"></div>');
  for (const tab of TABS) {
    const button = h(`<button class="tab ${tab.id === Nav.tab ? 'active' : ''}" data-tab="${tab.id}">${tab.icon}<span>${esc(tab.title)}</span></button>`);
    button.addEventListener('click', () => {
      if (Nav.tab === tab.id && Nav.isBase()) {
        document.querySelector('.content')?.scrollTo({ top: 0 });
        return;
      }
      if (Nav.tab === tab.id) Nav.stacks[tab.id] = [];
      Nav.switchTab(tab.id);
    });
    bar.appendChild(button);
  }
  return bar;
}

function renderApp() {
  runCleanups();
  const screen = Nav.current();
  const definition = Screens[screen.name];
  const app = document.getElementById('app');
  app.innerHTML = '';
  if (!definition) {
    app.appendChild(h(`<div class="empty"><div class="title">Unknown screen</div><div>${esc(screen.name)}</div></div>`));
    return;
  }

  const base = Nav.isBase();
  const topbar = h('<div class="topbar"></div>');
  if (!base) {
    const backButton = h(`<button class="back" data-back aria-label="Back">${Icons.back}</button>`);
    backButton.addEventListener('click', () => Nav.back());
    topbar.appendChild(backButton);
  }

  let titleEl = null;
  const ctx = {
    push: (name, params) => Nav.push(name, params),
    back: () => Nav.back(),
    refresh: () => renderApp(),
    tab: Nav.tab,
    onCleanup: (fn) => cleanups.push(fn),
    setTitle: (value) => { if (titleEl) titleEl.textContent = value; }
  };

  const leadingActions = definition.leadingActions ? definition.leadingActions(screen.params, ctx) : [];
  for (const action of leadingActions) {
    if (!action) continue;
    const button = h(`<button class="icon-btn ${action.dim ? 'dim' : ''}" ${action.disabled ? 'disabled' : ''} aria-label="${esc(action.label || '')}">${action.icon || ''}${action.label ? `<span>${esc(action.label)}</span>` : ''}</button>`);
    button.addEventListener('click', action.handler);
    topbar.appendChild(button);
  }

  titleEl = h(`<h1 class="grow ellipsis">${esc(typeof definition.title === 'function' ? definition.title(screen.params || {}) : (definition.title || ''))}</h1>`);
  topbar.appendChild(titleEl);

  const actions = definition.actions ? definition.actions(screen.params, ctx) : [];
  for (const action of actions) {
    if (!action) continue;
    const button = h(`<button class="icon-btn ${action.dim ? 'dim' : ''}" ${action.disabled ? 'disabled' : ''} aria-label="${esc(action.label || '')}">${action.icon || ''}${action.showLabel ? `<span>${esc(action.label)}</span>` : ''}</button>`);
    button.addEventListener('click', action.handler);
    topbar.appendChild(button);
  }

  const content = h(`<div class="content ${definition.flush ? 'flush' : ''} ${definition.stage ? 'flush' : ''}"></div>`);
  app.append(topbar, content);

  try {
    definition.build(content, screen.params || {}, ctx);
  } catch (error) {
    content.appendChild(h(`<div class="card"><div class="semibold">This screen hit an error</div><div class="caption muted">${esc(error.message || String(error))}</div></div>`));
    console.error(error);
  }

  if (base && definition.showTabs !== false) app.appendChild(renderTabBar());
}

async function boot() {
  try {
    await initStorage();
  } catch (error) {
    console.warn('storage init failed', error);
  }
  try {
    // Only seed when the stored data was actually read, so a throttled read
    // never replaces a saved catalog with the bundled seed.
    if (storageLoaded()) await seedCatalogIfNeeded();
  } catch (error) {
    console.warn('seed failed', error);
  }
  renderApp();

  // Ask the browser to keep the stored data around, without delaying startup.
  storagePersisted().then((persisted) => {
    if (!persisted) requestPersistentStorage();
  }).catch(() => {});

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushStorage();
  });
  window.addEventListener('pagehide', () => { flushStorage(); });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'open-pass') {
        Nav.tab = 'satellites';
        Nav.stacks.satellites = [{ name: 'passAlert', params: { noradID: event.data.noradID, aos: event.data.aos } }];
        renderApp();
      }
    });
  }

  onOpenPass((noradID, aos) => {
    Nav.tab = 'satellites';
    Nav.stacks.satellites = [{ name: 'passAlert', params: { noradID, aos } }];
    renderApp();
  });

  rescheduleAlerts();
  setInterval(() => rescheduleAlerts(), 10 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') rescheduleAlerts();
  });
  window.addEventListener('beforeunload', () => Scheduler.clear());
}

export { Store };
boot();
