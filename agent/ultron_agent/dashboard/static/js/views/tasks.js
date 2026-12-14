import { $, $$, h, reconcile, fmtWhen, fmtDuration } from '../dom.js';
import { state, sortedJobs, isActive } from '../state.js';
import { stateBadge } from '../components.js';
import { openDrawer } from '../drawer.js';

let filter = 'all';
const MAX_ROWS = 50;

const FILTERS = {
  all: () => true,
  active: (j) => isActive(j),
  done: (j) => j.state === 'done',
  problem: (j) => j.state === 'failed' || j.state === 'cancelled',
};

function row(j) {
  const open = () => openDrawer(j.id);
  const tr = h('tr', { 'data-id': j.id, onclick: open },
    h('td', { class: 't-cell' }, h('button', { type: 'button', class: 'link', title: j.title, onclick: (e) => { e.stopPropagation(); open(); } }, j.title || `Task ${j.id.slice(0, 6)}`)),
    h('td', {}, stateBadge(j.state)),
    h('td', { class: 'when' }, fmtWhen(j.startedAt)),
    h('td', { class: 'num', 'data-dur': isActive(j) ? '' : '1' }, ''));
  const dur = tr.lastElementChild;
  if (isActive(j)) { dur.dataset.since = j.startedAt || ''; } else if (j.startedAt) dur.textContent = fmtDuration((j.finishedAt || j.startedAt) - j.startedAt);
  else dur.textContent = '—';
  return tr;
}

export function initTasks() {
  for (const b of $$('#task-filter button')) {
    b.addEventListener('click', () => {
      filter = b.dataset.f;
      for (const x of $$('#task-filter button')) x.setAttribute('aria-pressed', String(x === b));
      renderTasks();
    });
  }
}

export function renderTasks() {
  const jobs = sortedJobs().slice(0, MAX_ROWS).filter(FILTERS[filter]);
  reconcile($('#task-rows'), jobs, { key: (j) => j.id, create: row, sig: (j) => `${j.id}|${j.title}|${j.state}|${j.finishedAt}` });
  const empty = $('#tasks-empty');
  empty.hidden = jobs.length > 0;
  empty.lastChild.textContent = state.jobs.size ? 'No tasks match this filter.' : 'No tasks yet.';
}
