// Reusable pieces: state badges, job chips, approval cards, cancel flow.
import { h, icon, fmtCountdown, reconcile } from './dom.js';
import { state, api, ApiError, jobTitle, refresh, touch } from './state.js';
import { toast, confirmDialog } from './ui.js';
import { openDrawer } from './drawer.js';

const JOB_STATES = {
  queued: ['Queued', 'clock', ''],
  running: ['Running', 'spin', 'b-run'],
  awaiting_approval: ['Needs you', 'hand', 'b-warn'],
  done: ['Done', 'ok', 'b-ok'],
  failed: ['Failed', 'fail', 'b-fail'],
  cancelled: ['Cancelled', 'ban', ''],
};

export function stateBadge(st) {
  const [label, ic, cls] = JOB_STATES[st] || [String(st || 'Unknown'), 'dot', ''];
  return h('span', { class: `badge ${cls}` }, icon(ic), label);
}

export function riskBadge(risk) {
  return risk === 'danger'
    ? h('span', { class: 'badge b-danger' }, icon('alert'), 'DANGER')
    : h('span', { class: 'badge b-write' }, icon('shield'), 'WRITE');
}

export function jobChip(jobId) {
  if (!jobId) return null;
  return h('button', { type: 'button', class: 'chip', title: 'Open task details', onclick: () => openDrawer(jobId) }, jobTitle(jobId));
}

const TYPE_TAGS = { handoff: ['hand', 'Your turn'], workflow_start: ['workflow', 'Workflow start'] };

export function approvalCard(a) {
  const tag = TYPE_TAGS[a.type];
  const buttons = [];
  const lock = (on) => buttons.forEach((b) => { b.disabled = on; });

  const decide = async (decision, scope) => {
    lock(true);
    try {
      await api(`approvals/${encodeURIComponent(a.id)}`, { method: 'POST', body: { decision, scope } });
      state.approvals.delete(a.id);
      touch();
      toast(decision === 'approve' ? (a.type === 'handoff' ? 'Continuing' : 'Approved') : (a.type === 'handoff' ? 'Task cancelled' : 'Denied'), decision === 'approve' ? 'ok' : 'info');
    } catch (e) {
      if (e instanceof ApiError && [404, 409, 410].includes(e.status)) {
        toast(e.status === 410 ? 'That request has expired' : 'That request is no longer open', 'warn');
        state.approvals.delete(a.id);
        touch();
        refresh();
      } else {
        toast(`Could not send your answer: ${e.message}`, 'error');
        lock(false);
      }
    }
  };

  const mk = (cls, label, ic, fn) => {
    const b = h('button', { type: 'button', class: `btn ${cls}`, onclick: fn }, icon(ic), label);
    buttons.push(b);
    return b;
  };

  const actions = [];
  if (a.type === 'handoff') {
    actions.push(mk('btn-ok', 'Continue', 'check', () => decide('approve', 'once')));
    actions.push(h('span', { class: 'spacer' }));
    actions.push(mk('btn-ghost', 'Cancel task', 'x', () => decide('deny', 'once')));
  } else {
    const danger = a.risk === 'danger';
    const yes = a.type === 'workflow_start' ? 'Approve & start' : 'Approve';
    actions.push(mk(danger ? 'btn-danger' : 'btn-ok', yes, danger ? 'alert' : 'check', () => decide('approve', 'once')));
    if (a.scopes.includes('job') && !danger) actions.push(mk('btn-warn', 'Approve for this task', 'shield', () => decide('approve', 'job')));
    actions.push(h('span', { class: 'spacer' }));
    actions.push(mk('btn-ghost', 'Deny', 'x', () => decide('deny', 'once')));
  }

  const body = [h('p', { class: 'appr-summary', text: a.summary })];
  if (a.step && (a.step.n || a.step.title)) {
    const of = a.step.of ? ` of ${a.step.of}` : '';
    body.push(h('p', { class: 'appr-step' }, `Step ${a.step.n ?? ''}${of}${a.step.title ? ` — ${a.step.title}` : ''}`));
  }
  if (a.details) body.push(h('pre', { class: 'details', text: a.details, tabindex: '0' }));
  if (a.grants.length) body.push(grantList(a.grants));

  return h('article', { class: `appr appr-${a.risk === 'danger' ? 'danger' : 'warn'}`, 'data-id': a.id },
    h('div', { class: 'appr-h' },
      riskBadge(a.risk),
      tag ? h('span', { class: 'badge' }, icon(tag[0]), tag[1]) : null,
      jobChip(a.jobId),
      a.expiresAt ? h('span', { class: 'appr-time' }, icon('clock'), h('time', { 'data-expires': a.expiresAt }, '')) : null),
    h('div', { class: 'appr-b' }, body),
    h('div', { class: 'appr-f' }, actions));
}

export function grantList(grants) {
  return h('ul', { class: 'grant-list' }, grants.map((g) =>
    h('li', { class: 'grant' },
      h('span', { class: 'g-tool', text: String(g.tool || 'tool') }),
      h('span', { class: 'g-act', text: Array.isArray(g.actions) && g.actions.length ? g.actions.join(', ') : 'all actions' }),
      riskBadge(g.risk),
      g.why ? h('span', { class: 'g-why', text: String(g.why) }) : null)));
}

export function approvalSig(a) {
  return JSON.stringify([a.id, a.risk, a.type, a.summary, a.details, a.scopes, a.grants, a.step, a.expiresAt, a.jobId, jobTitle(a.jobId)]);
}

export function renderApprovals(container, items) {
  reconcile(container, items, { key: (a) => a.id, create: approvalCard, sig: approvalSig });
}

export async function cancelTask(jobId) {
  const ok = await confirmDialog({
    title: 'Cancel this task?', text: `“${jobTitle(jobId)}” will stop and any approval it is waiting on will be withdrawn.`,
    yes: 'Cancel task', no: 'Keep running',
  });
  if (!ok) return;
  try {
    await api(`jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: {} });
    toast('Cancelling…', 'info');
  } catch (e) {
    toast(e.status === 404 ? 'That task has already finished' : `Could not cancel: ${e.message}`, e.status === 404 ? 'info' : 'error');
    refresh();
  }
}

export async function setPaused(paused) {
  try {
    await api('pause', { method: 'POST', body: { paused } });
    state.status = { ...state.status, paused };
    touch();
    toast(paused ? 'ULTRON is paused' : 'ULTRON resumed', paused ? 'warn' : 'ok');
  } catch (e) {
    toast(`Could not ${paused ? 'pause' : 'resume'}: ${e.message}`, 'error');
  }
}

export async function confirmPause(paused) {
  const ok = await confirmDialog(paused
    ? { title: 'Pause ULTRON?', text: 'It will stop starting new tasks and tool calls and refuse risky tools. Running tasks finish their current step.', yes: 'Pause ULTRON', no: 'Keep running' }
    : { title: 'Resume ULTRON?', text: 'It will start accepting tasks and tool calls again.', yes: 'Resume', no: 'Stay paused' });
  if (ok) await setPaused(paused);
}
