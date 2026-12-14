import { $, h, icon, reconcile, fmtClock } from '../dom.js';
import { state, counters, sortedJobs, sortedApprovals, isActive, jobTitle } from '../state.js';
import { stateBadge, renderApprovals, jobChip, cancelTask, confirmPause } from '../components.js';
import { openDrawer } from '../drawer.js';

/** One place that decides what the eye and the status pills say. */
export function health() {
  if (!state.connected) {
    if (!state.loaded && !state.authFailed) return { key: 'offline', label: 'CONNECTING', tone: 'off', sub: 'Reaching the ULTRON core…' };
    return { key: 'offline', label: 'OFFLINE', tone: 'off', sub: state.authFailed
      ? 'This window is not authorised. Close it and open the dashboard again from ULTRON.'
      : 'Cannot reach the ULTRON core. Reconnecting automatically…' };
  }
  if (state.status.paused) {
    return { key: 'paused', label: 'PAUSED', tone: 'warn', sub: 'No new tasks or tool calls will start until you resume.' };
  }
  if (state.status.bridge_connected === false) {
    return { key: 'bridge', label: 'BRIDGE OFFLINE', tone: 'warn', sub: 'ULTRON is running, but the phone bridge is not connected. Tasks from your phone will wait.' };
  }
  return { key: 'online', label: 'ONLINE', tone: 'ok', sub: 'Ready. Send a task from your phone and approvals will appear here.' };
}

const KIND_ICON = { tool: 'tool', approval: 'shield', done: 'ok', failed: 'fail', cancelled: 'ban', state: 'dot', progress: 'dot' };

function taskRow(j) {
  return h('div', { class: 'task', 'data-id': j.id },
    h('button', { type: 'button', class: 'link t-title', title: j.title || j.id, onclick: () => openDrawer(j.id) }, j.title || `Task ${j.id.slice(0, 6)}`),
    stateBadge(j.state),
    h('time', { class: 't-time', 'data-since': j.startedAt || '' }, ''),
    h('button', { type: 'button', class: 'btn btn-sm btn-ghost', onclick: () => cancelTask(j.id) }, icon('x'), 'Cancel'));
}

function feedItem(a) {
  return h('li', { 'data-kind': a.kind },
    h('time', { class: 'f-time' }, fmtClock(a.ts, true)),
    h('span', { class: 'f-ic' }, icon(KIND_ICON[a.kind] || 'dot')),
    h('div', { class: 'f-text' }, a.jobId ? h('span', { class: 'f-chip' }, jobChip(a.jobId)) : null, a.text));
}

export function renderCommand() {
  const c = counters();
  $('#stat-running').textContent = c.running;
  $('#stat-waiting').textContent = c.waiting;
  $('#stat-waiting').closest('.stat').classList.toggle('hot', c.waiting > 0);
  $('#stat-done').textContent = c.done;

  const hl = health();
  $('#eye').dataset.state = hl.key;
  $('#hero-state').textContent = hl.label;
  $('#hero-sub').textContent = hl.sub;
  const pb = $('#hero-pause');
  const paused = state.status.paused;
  pb.replaceChildren(icon(paused ? 'play' : 'pause'), paused ? 'Resume' : 'Pause ULTRON');
  pb.disabled = !state.connected;
  pb.onclick = () => confirmPause(!paused);

  const approvals = sortedApprovals();
  renderApprovals($('#approvals'), approvals);
  $('#appr-empty').hidden = approvals.length > 0;
  $('#appr-count').textContent = approvals.length || '';

  const active = sortedJobs().filter(isActive);
  reconcile($('#active'), active, {
    key: (j) => j.id,
    create: taskRow,
    sig: (j) => `${j.id}|${j.title}|${j.state}`,
  });
  $('#active-empty').hidden = active.length > 0;
  $('#active-count').textContent = active.length || '';

  reconcile($('#activity'), state.activity, { key: (a) => a.id, create: feedItem, sig: (a) => `${a.id}|${jobTitle(a.jobId)}` });
  $('#activity-empty').hidden = state.activity.length > 0;
}
