import { $, $$, h, icon, hydrateIcons, fmtClock, fmtDuration, fmtCountdown, fmtAgo } from './dom.js';
import { state, onChange, initToken, refresh, runStream } from './state.js';
import { initDrawer, refreshDrawer, closeDrawer } from './drawer.js';
import { renderCommand, health } from './views/command.js';
import { renderTasks, initTasks } from './views/tasks.js';
import { renderWorkflows, initWorkflows } from './views/workflows.js';
import { renderDevices, initDevices } from './views/devices.js';
import { renderSystem, initSystem } from './views/system.js';

const ROUTES = ['command', 'tasks', 'workflows', 'devices', 'system'];
const RENDER = { command: renderCommand, tasks: renderTasks, workflows: renderWorkflows, devices: renderDevices, system: renderSystem };
let route = 'command';

function routeFromHash() {
  const m = /^#\/(\w+)/.exec(location.hash);
  return m && ROUTES.includes(m[1]) ? m[1] : 'command';
}

function show(next, focus) {
  route = next;
  for (const name of ROUTES) $(`#view-${name}`).hidden = name !== route;
  for (const a of $$('.nav a')) {
    if (a.dataset.route === route) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  $('#crumb').textContent = $(`#view-${route}`).dataset.title;
  render();
  if (focus) $('#main').focus({ preventScroll: true });
  $('#main').scrollTop = 0;
}

function renderChrome() {
  const hl = health();
  const st = $('#top-state');
  st.dataset.tone = hl.tone;
  st.replaceChildren(h('span', { class: 'dot' }), hl.label);

  const bridge = state.status.bridge_connected;
  const br = $('#top-bridge');
  br.hidden = !state.connected;
  br.dataset.tone = bridge === false ? 'warn' : bridge ? 'ok' : 'off';
  br.replaceChildren(h('span', { class: 'dot' }), bridge === false ? 'Phone bridge off' : bridge ? 'Phone bridge on' : 'Phone bridge ?');

  const n = state.approvals.size;
  const top = $('#top-appr');
  top.hidden = n === 0;
  top.replaceChildren(icon('hand'), `${n} waiting for you`);
  const nav = $('#nav-appr');
  nav.hidden = n === 0;
  nav.textContent = n;
  document.title = n ? `(${n}) ULTRON` : 'ULTRON';
  $('#rail-version').textContent = state.status.version || '—';

  const banner = $('#banner');
  if (state.authFailed && !state.token) {
    banner.dataset.tone = 'error';
    banner.replaceChildren(icon('alert'), 'This window has no access key. Open the dashboard from the link ULTRON prints when it starts.');
    banner.hidden = false;
  } else if (state.authFailed) {
    banner.dataset.tone = 'error';
    banner.replaceChildren(icon('alert'), 'ULTRON was restarted or this key is no longer valid. Open the dashboard again from the new link.');
    banner.hidden = false;
  } else if (!state.connected) {
    banner.dataset.tone = 'warn';
    banner.replaceChildren(icon('offline'), state.loaded ? 'Connection to ULTRON lost. Reconnecting automatically…' : 'Connecting to ULTRON…');
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

function render() {
  renderChrome();
  RENDER[route]();
  refreshDrawer();
  tick();
}

// Updates countdowns and elapsed timers in place; runs once a second without touching the rest of the DOM.
function tick() {
  const now = Date.now();
  $('#clock').textContent = fmtClock(now);
  for (const el of $$('[data-expires]')) {
    const left = Number(el.dataset.expires) - now;
    el.textContent = left > 0 ? `${fmtCountdown(left)} left` : 'expired';
    el.parentElement.classList.toggle('urgent', left < 30000);
  }
  for (const el of $$('[data-since]')) {
    const since = Number(el.dataset.since);
    el.textContent = since ? fmtDuration(now - since) : '';
  }
  for (const el of $$('[data-ago]')) el.textContent = fmtAgo(Number(el.dataset.ago));
}

function boot() {
  hydrateIcons();
  initToken();
  initDrawer();
  initTasks();
  initWorkflows();
  initDevices();
  initSystem();
  onChange(render);
  window.addEventListener('hashchange', () => { closeDrawer(); show(routeFromHash(), true); });
  $('#top-appr').addEventListener('click', () => { location.hash = '#/command'; });
  document.addEventListener('keydown', (ev) => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.target.closest?.('input, select, textarea, dialog, #drawer')) return;
    const i = Number(ev.key) - 1;
    if (i >= 0 && i < ROUTES.length) location.hash = `#/${ROUTES[i]}`;
  });
  show(routeFromHash(), false);
  setInterval(tick, 1000);
  if (state.token) {
    refresh();
    runStream();
  }
}

boot();
