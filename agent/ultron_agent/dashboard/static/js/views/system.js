import { $, h, icon, clear } from '../dom.js';
import { state, api, touch } from '../state.js';
import { toast } from '../ui.js';
import { confirmPause } from '../components.js';

let connections = null;
let loading = false;

async function loadConnections() {
  try {
    connections = await api('connections');
    touch();
  } catch (e) {
    toast(`Could not load AI connections: ${e.message}`, 'error');
  }
}

async function testConnection(id) {
  loading = true;
  touch();
  try {
    const result = await api(`connections/${id}/test`, { method: 'POST', body: {} });
    toast(result.detail, result.ok ? 'ok' : 'error');
    await loadConnections();
  } catch (e) {
    toast(`Connection test failed: ${e.message}`, 'error');
  } finally {
    loading = false;
    touch();
  }
}

export function initSystem() {
  if (state.token) loadConnections();
  $('#engine-select').addEventListener('change', async (event) => {
    const select = event.target;
    select.disabled = true;
    try {
      connections = await api('connections', { method: 'POST', body: { preferred: select.value } });
      toast('Model preference saved', 'ok');
    } catch (e) {
      toast(`Could not save model preference: ${e.message}`, 'error');
    } finally {
      select.disabled = false;
      touch();
    }
  });
  $('#pause-btn').addEventListener('click', () => confirmPause(!state.status.paused));
  $('#voice-switch').addEventListener('click', async () => {
    const sw = $('#voice-switch');
    const next = sw.getAttribute('aria-checked') !== 'true';
    sw.disabled = true;
    try {
      await api('voice', { method: 'POST', body: { enabled: next } });
      state.voice = { ...state.voice, enabled: next };
      touch();
      toast(next ? 'Spoken replies on' : 'Spoken replies off', 'ok', 3000);
    } catch (e) {
      toast(`Could not change voice: ${e.message}`, 'error');
    } finally {
      sw.disabled = false;
    }
  });
}

export function renderSystem() {
  const paused = !!state.status.paused;
  const ps = clear($('#pause-state'));
  ps.append(icon(paused ? 'pause' : 'play'), paused ? 'ULTRON is paused' : 'ULTRON is running');
  $('#pause-help').textContent = paused
    ? 'Nothing new will start and risky tools are refused. Resume to carry on.'
    : 'Pausing stops new tasks and tool calls straight away. Running tasks finish their current step.';
  const btn = $('#pause-btn');
  btn.className = `btn btn-big ${paused ? 'btn-ok' : 'btn-warn'}`;
  btn.replaceChildren(icon(paused ? 'play' : 'pause'), paused ? 'Resume ULTRON' : 'Pause ULTRON');
  btn.disabled = !state.connected;

  const select = $('#engine-select');
  select.value = connections?.preferred || 'auto';
  select.disabled = !connections || loading;
  const rows = clear($('#model-rows'));
  for (const engine of connections?.engines || []) {
    const result = engine.last_test;
    const sub = result ? result.detail : engine.configured ? 'Configured; not tested yet.' : engine.hint;
    const button = h('button', { type: 'button', class: 'btn btn-ghost btn-sm',
      onclick: () => testConnection(engine.id) }, loading ? 'Testing…' : 'Test');
    button.disabled = loading;
    rows.append(h('li', {},
      h('span', { class: 'tile' }, icon(engine.id === 'copilot' ? 'bolt' : 'cloud')),
      h('div', { class: 'r-name' }, engine.label, h('div', { class: 'r-sub', text: sub })),
      button));
  }

  const sw = $('#voice-switch');
  const badge = $('#voice-badge');
  const engine = state.voice.engine ? ` · ${state.voice.engine}` : '';
  if (state.caps.voice_toggle) {
    sw.hidden = false;
    badge.hidden = true;
    sw.setAttribute('aria-checked', String(!!state.voice.enabled));
    $('#voice-hint').textContent = `ULTRON reads important updates aloud${engine}.`;
  } else {
    sw.hidden = true;
    badge.hidden = false;
    badge.className = `badge ${state.voice.enabled ? 'b-ok' : ''}`;
    badge.replaceChildren(icon('mic'), state.voice.enabled ? 'On' : 'Off');
    $('#voice-hint').textContent = `Voice${engine} is set when ULTRON starts and can’t be changed from this window.`;
  }

  const bridge = state.status.bridge_connected;
  const kv = clear($('#about-kv'));
  const row = (k, v) => kv.append(h('dt', { text: k }), h('dd', { text: v }));
  row('Version', state.status.version || '—');
  row('Core', location.host);
  row('Phone bridge', bridge == null ? 'Unknown' : bridge ? 'Connected' : 'Not connected');
  row('Paired phones', String(state.devices.length));
}
