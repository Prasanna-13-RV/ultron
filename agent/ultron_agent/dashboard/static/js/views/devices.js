import { $, h, icon, reconcile, fmtAgo } from '../dom.js';
import { state, api, refresh, toMs } from '../state.js';
import { toast, confirmDialog } from '../ui.js';

async function revoke(d) {
  const ok = await confirmDialog({
    title: 'Remove this phone?',
    text: `${d.label || 'Phone'} will no longer be able to send commands or approvals. Already accepted tasks are not cancelled; cancel them separately if needed.`,
    yes: 'Remove phone', no: 'Keep phone',
  });
  if (!ok) return;
  try {
    await api(`devices/${encodeURIComponent(d.id)}/revoke`, { method: 'POST', body: {} });
    await refresh();
    toast('Phone removed', 'ok');
  } catch (e) {
    toast(`Could not remove phone: ${e.message}`, 'error');
  }
}

function device(d) {
  const active = String(d.status) === 'active';
  const seen = toMs(d.last_seen ?? d.lastSeen);
  return h('article', { class: 'device', 'data-id': d.id },
    h('span', { class: 'tile' }, icon('phone')),
    h('div', {},
      h('p', { class: 'd-name', text: String(d.label || 'Phone') }),
      h('p', { class: 'd-seen' }, 'Last seen ', h('time', { 'data-ago': seen || '' }, fmtAgo(seen)))),
    active
      ? h('span', { class: 'badge b-ok' }, icon('check'), 'Paired')
      : h('span', { class: 'badge b-warn' }, icon('clock'), 'Waiting to pair'),
    h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => revoke(d) }, 'Remove'));
}

export function initDevices() {
  $('#pair-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#pair-cmd').textContent);
      toast('Command copied', 'ok', 2500);
    } catch (_) {
      toast('Select the command and press Ctrl+C', 'info', 4000);
    }
  });
}

export function renderDevices() {
  reconcile($('#device-list'), state.devices, { key: (d) => d.id || d.label, create: device, sig: (d) => JSON.stringify([d.label, d.status, d.last_seen ?? d.lastSeen]) });
  $('#device-empty').hidden = state.devices.length > 0;
}
