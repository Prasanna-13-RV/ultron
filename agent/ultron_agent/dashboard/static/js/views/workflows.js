import { $, h, icon, clear, reconcile } from '../dom.js';
import { state, api, sortedApprovals, refresh } from '../state.js';
import { renderApprovals, grantList } from '../components.js';
import { toast } from '../ui.js';

const ICONS = new Set(['table', 'globe', 'mail', 'file', 'chart', 'tool', 'clock']);
let active = null;

function card(w) {
  const params = Array.isArray(w.params) ? w.params : [];
  return h('article', { class: 'card', 'data-id': w.id },
    h('div', { class: 'card-h' },
      h('span', { class: 'tile' }, icon(ICONS.has(w.icon) ? w.icon : 'workflow')),
      h('h3', { text: w.name || w.id })),
    h('p', { class: 'grow', text: w.description || 'No description.' }),
    h('div', { class: 'card-f' },
      h('span', { class: 'hint' }, params.length ? `${params.length} ${params.length === 1 ? 'input' : 'inputs'}` : 'No inputs'),
      h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => openForm(w) }, icon('play'), 'Run')));
}

function field(p, idx) {
  const id = `wf-f-${idx}`;
  const errId = `${id}-err`;
  const label = p.label || p.key;
  let input;
  if (p.type === 'choice') {
    const choices = Array.isArray(p.choices) ? p.choices : [];
    input = h('select', { id, name: p.key, 'aria-describedby': errId },
      p.required ? null : h('option', { value: '' }, '—'),
      choices.map((c) => h('option', { value: String(c), selected: String(c) === String(p.default ?? '') }, String(c))));
    if (p.default) input.value = String(p.default);
  } else {
    input = h('input', {
      id, name: p.key, 'aria-describedby': errId,
      type: p.type === 'number' ? 'number' : 'text', step: p.type === 'number' ? 'any' : null,
      placeholder: p.type === 'folder' ? 'C:\\Users\\you\\Documents' : '', autocomplete: 'off', spellcheck: 'false',
      value: p.default != null ? String(p.default) : '',
    });
  }
  return h('div', { class: 'field', 'data-key': p.key },
    h('label', { for: id }, label, p.required ? null : h('span', { class: 'req' }, '(optional)')),
    input,
    p.type === 'folder' ? h('p', { class: 'help' }, 'Type or paste the full folder path.') : null,
    h('p', { class: 'err', id: errId, hidden: true }));
}

function validate() {
  let first = null;
  for (const p of active.params || []) {
    const f = $(`.field[data-key="${CSS.escape(p.key)}"]`, $('#wf-form'));
    const input = f.querySelector('input, select');
    const err = f.querySelector('.err');
    const v = input.value.trim();
    let msg = '';
    if (p.required && !v) msg = 'This is required.';
    else if (v && p.type === 'number' && !Number.isFinite(Number(v))) msg = 'Enter a number.';
    err.hidden = !msg;
    err.textContent = msg;
    input.setAttribute('aria-invalid', msg ? 'true' : 'false');
    if (msg && !first) first = input;
  }
  if (first) first.focus();
  return !first;
}

function openForm(w) {
  active = { ...w, params: Array.isArray(w.params) ? w.params : [] };
  const dlg = $('#dlg-wf');
  $('#dlg-wf-title').textContent = w.name || w.id;
  $('#dlg-wf-desc').textContent = w.description || '';
  clear($('#dlg-wf-icon')).append(icon(ICONS.has(w.icon) ? w.icon : 'workflow'));
  const fields = clear($('#wf-fields'));
  active.params.forEach((p, i) => fields.append(field(p, i)));
  const grants = Array.isArray(w.grants) ? w.grants : [];
  $('#wf-grants-box').hidden = grants.length === 0;
  clear($('#wf-grants')).replaceWith(Object.assign(grantList(grants), { id: 'wf-grants' }));
  $('#wf-local').checked = w.mode === 'local';
  $('#wf-error').hidden = true;
  $('#wf-run').disabled = false;
  dlg.showModal();
  const firstInput = fields.querySelector('input, select');
  (firstInput || $('#wf-run')).focus();
}

async function submit(ev) {
  ev.preventDefault();
  if (!active || !validate()) return;
  const params = {};
  for (const p of active.params) {
    const v = $(`.field[data-key="${CSS.escape(p.key)}"] input, .field[data-key="${CSS.escape(p.key)}"] select`, $('#wf-form')).value.trim();
    if (v !== '') params[p.key] = v;
  }
  const btn = $('#wf-run');
  const err = $('#wf-error');
  btn.disabled = true;
  err.hidden = true;
  try {
    await api(`workflows/${encodeURIComponent(active.id)}/run`, { method: 'POST', body: { params, mode: $('#wf-local').checked ? 'local' : 'auto' } });
    $('#dlg-wf').close();
    toast(`Started “${active.name || active.id}”. Approve it below when it asks.`, 'ok');
    refresh();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
    btn.disabled = false;
  }
}

export function initWorkflows() {
  $('#wf-form').addEventListener('submit', submit);
  $('#wf-cancel').addEventListener('click', () => $('#dlg-wf').close());
}

export function renderWorkflows() {
  reconcile($('#wf-cards'), state.workflows, { key: (w) => w.id, create: card, sig: (w) => JSON.stringify(w) });
  $('#wf-empty').hidden = state.workflows.length > 0;
  const approvals = sortedApprovals();
  $('#wf-approvals-panel').hidden = approvals.length === 0;
  renderApprovals($('#approvals-wf'), approvals);
}
