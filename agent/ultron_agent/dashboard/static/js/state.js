// Single source of truth for the page: snapshot + live events, the API client and the SSE reader.
import { toast, announce } from './ui.js';

export const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const TOKEN_KEY = 'ultron.dashboard.token';
const MAX_JOBS = 50;
const MAX_ACTIVITY = 150;

export const state = {
  token: '',
  authFailed: false,
  connected: false,
  loaded: false,
  status: { state: 'idle', paused: false, bridge_connected: null, version: '' },
  jobs: new Map(),
  approvals: new Map(),
  devices: [],
  workflows: [],
  voice: { enabled: false, engine: '' },
  models: {},
  caps: { voice_toggle: false },
  activity: [],
};

// ── change notification (batched to one render per frame) ───────────────────
const listeners = new Set();
let queued = false;
export function onChange(fn) { listeners.add(fn); }
export function touch() {
  if (queued) return;
  queued = true;
  const run = () => { queued = false; listeners.forEach((fn) => fn()); };
  if (document.hidden) setTimeout(run, 0); else requestAnimationFrame(run);
}

// ── normalisers: tolerate small differences in how the core names things ────
export function toMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
}

const str = (v, d = '') => (v == null ? d : String(v));

export function normJob(j) {
  const id = str(j.jobId ?? j.job_id ?? j.id);
  return {
    id,
    state: str(j.state, 'queued'),
    title: str(j.title ?? j.text, ''),
    startedAt: toMs(j.startedAt ?? j.started_at ?? j.created),
    finishedAt: toMs(j.finishedAt ?? j.finished_at),
  };
}

export function normApproval(a) {
  const grants = Array.isArray(a.grants) ? a.grants.filter((g) => g && typeof g === 'object') : [];
  const scopes = Array.isArray(a.scopes) && a.scopes.length ? a.scopes.map(String) : ['once'];
  return {
    id: str(a.approvalId ?? a.approval_id ?? a.id),
    jobId: str(a.jobId ?? a.job_id),
    tool: str(a.tool),
    risk: a.risk === 'danger' ? 'danger' : 'write',
    type: ['handoff', 'workflow_start'].includes(a.type) ? a.type : 'approve',
    summary: str(a.summary, 'Approval needed'),
    details: str(a.details),
    expiresAt: toMs(a.expiresAt ?? a.expires_at ?? a.expires),
    scopes,
    grants,
    step: a.step && typeof a.step === 'object' ? a.step : null,
  };
}

export function normAudit(e) {
  return {
    at: toMs(e.at ?? e.ts ?? e.time),
    jobId: str(e.jobId ?? e.job_id),
    kind: str(e.kind ?? e.event ?? e.type),
    text: str(e.detail ?? e.text ?? e.message),
  };
}

export function jobTitle(jobId) {
  const j = state.jobs.get(jobId);
  return (j && j.title) || `Task ${String(jobId).slice(0, 6)}`;
}

export function isActive(job) { return !TERMINAL.has(job.state); }

export function counters() {
  let running = 0;
  let done = 0;
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  for (const j of state.jobs.values()) {
    if (isActive(j) && j.state !== 'awaiting_approval') running++;
    if (j.state === 'done' && (j.finishedAt || j.startedAt) >= midnight.getTime()) done++;
  }
  return { running, waiting: state.approvals.size, done };
}

export function sortedJobs() {
  return Array.from(state.jobs.values()).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

export function sortedApprovals() {
  return Array.from(state.approvals.values()).sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0));
}

// ── API client ──────────────────────────────────────────────────────────────
export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function initToken() {
  const hash = location.hash.slice(1);
  if (hash && !hash.startsWith('/')) {
    try { sessionStorage.setItem(TOKEN_KEY, hash); } catch (_) { /* storage disabled */ }
    history.replaceState(null, '', location.pathname + location.search);
    state.token = hash;
  } else {
    try { state.token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (_) { state.token = ''; }
  }
  if (!state.token) state.authFailed = true;
}

function authHeaders(extra) {
  return { Authorization: `Bearer ${state.token}`, ...extra };
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`/dash/api/${path}`, {
      method,
      headers: authHeaders(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch (_) {
    throw new ApiError(0, 'Cannot reach ULTRON');
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* empty body */ }
  if (res.status === 401) { state.authFailed = true; touch(); }
  if (!res.ok) throw new ApiError(res.status, (data && data.detail) || `Request failed (${res.status})`);
  return data;
}

// ── snapshot ────────────────────────────────────────────────────────────────
let refreshing = null;
export function refresh() {
  if (refreshing) return refreshing;
  refreshing = api('snapshot').then(applySnapshot).catch(() => {}).finally(() => { refreshing = null; });
  return refreshing;
}

function applySnapshot(s) {
  state.status = { ...state.status, ...(s.status || {}) };
  for (const raw of s.jobs || []) {
    const j = normJob(raw);
    if (j.id) state.jobs.set(j.id, { ...(state.jobs.get(j.id) || {}), ...j });
  }
  trimJobs();
  state.approvals = new Map();
  for (const raw of s.approvals || []) {
    const a = normApproval(raw);
    if (a.id) state.approvals.set(a.id, a);
  }
  state.devices = Array.isArray(s.devices) ? s.devices : [];
  state.workflows = Array.isArray(s.workflows) ? s.workflows : [];
  state.voice = { ...state.voice, ...(s.voice || {}) };
  state.models = s.models || {};
  state.caps = { voice_toggle: false, ...(s.dashboard || {}) };
  state.loaded = true;
  touch();
}

function trimJobs() {
  if (state.jobs.size <= MAX_JOBS) return;
  const keep = sortedJobs().slice(0, MAX_JOBS).map((j) => j.id);
  for (const id of Array.from(state.jobs.keys())) if (!keep.includes(id)) state.jobs.delete(id);
}

// ── live events ─────────────────────────────────────────────────────────────
let activityId = 0;
const auditListeners = new Set();
export function onAudit(fn) { auditListeners.add(fn); return () => auditListeners.delete(fn); }

export function pushActivity(entry) {
  state.activity.unshift({ id: ++activityId, ts: Date.now(), ...entry });
  if (state.activity.length > MAX_ACTIVITY) state.activity.length = MAX_ACTIVITY;
}

const STATE_WORDS = {
  queued: 'Task queued', running: 'Task started', awaiting_approval: 'Waiting for your approval',
  done: 'Task finished', failed: 'Task failed', cancelled: 'Task cancelled',
};

export function applyEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  switch (ev.type) {
    case 'hello':
    case 'resync':
      refresh();
      break;
    case 'job': {
      const id = String(ev.jobId ?? '');
      if (!id) break;
      const prev = state.jobs.get(id);
      const next = { ...(prev || { id, startedAt: Date.now(), finishedAt: 0, title: '' }), id, state: String(ev.state || 'running') };
      if (ev.title) next.title = String(ev.title);
      if (TERMINAL.has(next.state) && !next.finishedAt) next.finishedAt = Date.now();
      state.jobs.set(id, next);
      trimJobs();
      if (!prev || prev.state !== next.state) {
        pushActivity({ jobId: id, kind: TERMINAL.has(next.state) ? next.state : 'state', text: STATE_WORDS[next.state] || `Task ${next.state}` });
        if (prev && next.state === 'done') toast(`Finished: ${jobTitle(id)}`, 'ok');
        if (prev && next.state === 'failed') toast(`Failed: ${jobTitle(id)}`, 'error');
        if (prev && next.state === 'cancelled') toast(`Cancelled: ${jobTitle(id)}`, 'info');
      }
      break;
    }
    case 'progress':
      if (ev.text) pushActivity({ jobId: String(ev.jobId ?? ''), kind: String(ev.kind || 'progress'), text: String(ev.text) });
      break;
    case 'approval': {
      const a = normApproval(ev.approval || {});
      if (!a.id) break;
      if (ev.action === 'open') {
        const isNew = !state.approvals.has(a.id);
        state.approvals.set(a.id, a);
        if (isNew) {
          toast(`Approval needed: ${a.summary}`, a.risk === 'danger' ? 'error' : 'warn');
          announce(`Approval needed: ${a.summary}`);
          pushActivity({ jobId: a.jobId, kind: 'approval', text: `Approval requested: ${a.summary}` });
        }
      } else {
        state.approvals.delete(a.id);
      }
      break;
    }
    case 'audit':
      if (ev.entry) { const e = normAudit(ev.entry); auditListeners.forEach((fn) => fn(e)); }
      break;
    case 'status': {
      const was = state.status;
      state.status = { ...was };
      if (typeof ev.paused === 'boolean') state.status.paused = ev.paused;
      if (typeof ev.bridge_connected === 'boolean') state.status.bridge_connected = ev.bridge_connected;
      if (was.paused !== state.status.paused) toast(state.status.paused ? 'ULTRON is paused' : 'ULTRON resumed', state.status.paused ? 'warn' : 'ok');
      if (was.bridge_connected !== state.status.bridge_connected && was.bridge_connected != null) {
        toast(state.status.bridge_connected ? 'Phone bridge connected' : 'Phone bridge disconnected', state.status.bridge_connected ? 'ok' : 'warn');
      }
      break;
    }
    default:
      return;
  }
  touch();
}

// ── Server-Sent Events over fetch (so the token travels as a header, never in the URL) ─────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WATCHDOG_MS = 45000;

function handleFrame(frame) {
  const data = frame.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
  if (!data) return;
  try { applyEvent(JSON.parse(data)); } catch (_) { /* ignore a malformed frame */ }
}

export function setConnected(ok) {
  if (state.connected !== ok) { state.connected = ok; touch(); }
}

export async function runStream() {
  let delay = 1000;
  for (;;) {
    if (state.authFailed && !state.token) return;
    const ctl = new AbortController();
    let dog;
    const arm = () => { clearTimeout(dog); dog = setTimeout(() => ctl.abort(), WATCHDOG_MS); };
    try {
      arm();
      const res = await fetch('/dash/api/events', { headers: authHeaders({ Accept: 'text/event-stream' }), signal: ctl.signal, cache: 'no-store' });
      if (res.status === 401) { state.authFailed = true; setConnected(false); touch(); return; }
      if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
      state.authFailed = false;
      setConnected(true);
      delay = 1000;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
          handleFrame(frame);
        }
      }
    } catch (_) { /* reconnect below */ } finally { clearTimeout(dog); }
    setConnected(false);
    await sleep(delay);
    delay = Math.min(delay * 2, 10000);
  }
}
