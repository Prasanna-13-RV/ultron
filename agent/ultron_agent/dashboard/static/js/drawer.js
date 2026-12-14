// Task detail drawer with the audit trail (what ULTRON actually did, in plain words).
import { h, icon, clear, $, fmtClock, fmtWhen, fmtDuration } from './dom.js';
import { state, api, normAudit, onAudit } from './state.js';
import { stateBadge } from './components.js';

let current = null;
let opener = null;
let offAudit = null;
let entries = [];

const KINDS = {
  received: ['Task received', ''], job: ['Task received', ''], run: ['Task started', ''], started: ['Task started', ''],
  tool: ['Used a tool', ''], progress: ['Progress', ''], state: ['Status changed', ''],
  approval_request: ['Asked for your approval', 'warn'], approval: ['Approval answered', ''],
  cancel: ['Cancel requested', 'warn'], cancelled: ['Task cancelled', 'warn'], finished: ['Task finished', ''],
  workflow: ['Workflow', ''], pause: ['Paused', 'warn'], resume: ['Resumed', 'ok'],
};

function words(s) {
  const t = String(s || '').replace(/[_.-]+/g, ' ').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : 'Event';
}

export function humanizeAudit(e) {
  const [label, tone] = KINDS[e.kind] || [words(e.kind), ''];
  let text = e.text;
  let outTone = tone;
  let outLabel = label;
  const m = /^(approve|deny)\s*->\s*(\w+)/i.exec(text);
  if (e.kind === 'approval' && m) {
    const approved = m[1].toLowerCase() === 'approve';
    const result = m[2].toLowerCase();
    if (result === 'ok') { outLabel = approved ? 'You approved it' : 'You denied it'; outTone = approved ? 'ok' : 'warn'; text = ''; }
    else if (result === 'expired') { outLabel = 'Approval expired'; outTone = 'warn'; text = 'No answer arrived in time, so it was denied.'; }
    else { outLabel = 'Answer ignored'; text = 'That request was no longer open.'; }
  }
  const f = /^(done|failed|cancelled)\s*:\s*([\s\S]*)$/i.exec(text);
  if (e.kind === 'finished' && f) {
    const s = f[1].toLowerCase();
    outLabel = s === 'done' ? 'Task finished' : s === 'failed' ? 'Task failed' : 'Task cancelled';
    outTone = s === 'done' ? 'ok' : s === 'failed' ? 'bad' : 'warn';
    text = f[2];
  }
  return { label: outLabel, tone: outTone, text };
}

function metaFor(job) {
  const meta = $('#drawer-meta');
  clear(meta);
  if (!job) { meta.append(h('span', { class: 'mono', text: current })); return; }
  const end = job.finishedAt || Date.now();
  meta.append(
    stateBadge(job.state),
    h('span', {}, `Started ${fmtWhen(job.startedAt)}`),
    job.startedAt ? h('span', { class: 'mono' }, fmtDuration(end - job.startedAt)) : null,
    h('span', { class: 'mono', title: 'Task id', text: current.slice(0, 8) }));
}

function renderEntries() {
  const body = $('#drawer-body');
  clear(body);
  if (!entries.length) { body.append(h('p', { class: 'empty' }, icon('clock'), 'No activity recorded for this task yet.')); return; }
  body.append(h('ol', { class: 'timeline' }, entries.map((e) => {
    const x = humanizeAudit(e);
    return h('li', { 'data-tone': x.tone },
      h('div', { class: 'tl-h' }, h('span', { class: 'tl-label', text: x.label }), h('time', { class: 'tl-time', text: e.at ? fmtClock(e.at, true) : '' })),
      x.text ? h('p', { class: 'tl-text', text: x.text }) : null);
  })));
}

async function load() {
  const body = $('#drawer-body');
  clear(body);
  body.append(h('p', { class: 'empty' }, icon('spin'), 'Loading…'));
  try {
    const res = await api(`audit?job_id=${encodeURIComponent(current)}&limit=200`);
    entries = (res.entries || []).map(normAudit).sort((a, b) => a.at - b.at);
    renderEntries();
  } catch (e) {
    clear(body);
    body.append(h('p', { class: 'form-error', role: 'alert' }, `Could not load the audit trail: ${e.message} `),
      h('button', { type: 'button', class: 'btn btn-sm', onclick: load }, 'Try again'));
  }
}

function trap(ev) {
  if (ev.key === 'Escape') { closeDrawer(); return; }
  if (ev.key !== 'Tab') return;
  const focusable = Array.from($('#drawer').querySelectorAll('button, [href], [tabindex]:not([tabindex="-1"])')).filter((el) => !el.disabled);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
}

export function openDrawer(jobId) {
  if (!jobId) return;
  current = String(jobId);
  opener = document.activeElement;
  const job = state.jobs.get(current);
  $('#drawer-title').textContent = (job && job.title) || `Task ${current.slice(0, 6)}`;
  metaFor(job);
  $('#scrim').hidden = false;
  $('#drawer').hidden = false;
  $('#drawer').addEventListener('keydown', trap);
  if (offAudit) offAudit();
  offAudit = onAudit((e) => {
    if (e.jobId === current) { entries.push(e); renderEntries(); }
  });
  $('#drawer-close').focus();
  load();
}

export function refreshDrawer() {
  if (current && !$('#drawer').hidden) metaFor(state.jobs.get(current));
}

export function closeDrawer() {
  if ($('#drawer').hidden) return;
  $('#drawer').hidden = true;
  $('#scrim').hidden = true;
  $('#drawer').removeEventListener('keydown', trap);
  if (offAudit) { offAudit(); offAudit = null; }
  current = null;
  if (opener && opener.isConnected) opener.focus();
  opener = null;
}

export function initDrawer() {
  $('#drawer-close').addEventListener('click', closeDrawer);
  $('#scrim').addEventListener('click', closeDrawer);
}
