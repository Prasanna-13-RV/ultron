// Toasts, screen-reader announcements and the confirm dialog.
import { h, icon, $ } from './dom.js';

const TONE_ICON = { ok: 'ok', warn: 'alert', error: 'fail', info: 'info' };
const MAX_TOASTS = 4;

export function toast(text, tone = 'info', ms) {
  const host = $('#toasts');
  if (!host) return;
  const el = h('div', { class: 'toast', 'data-tone': tone, role: tone === 'error' ? 'alert' : 'status' },
    icon(TONE_ICON[tone] || 'info'),
    h('p', { text }),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Dismiss', onclick: () => el.remove() }, icon('x')));
  host.append(el);
  while (host.children.length > MAX_TOASTS) host.firstElementChild.remove();
  setTimeout(() => el.remove(), ms || (tone === 'error' ? 9000 : 5500));
}

export function announce(text) {
  const el = $('#announce');
  if (!el) return;
  el.textContent = '';
  setTimeout(() => { el.textContent = text; }, 30);
}

/** Resolves true when the user confirms. */
export function confirmDialog({ title, text, yes = 'Confirm', no = 'Not now' }) {
  const dlg = $('#dlg-confirm');
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  $('#confirm-yes').textContent = yes;
  $('#confirm-no').textContent = no;
  return new Promise((resolve) => {
    const done = (value) => {
      $('#confirm-yes').removeEventListener('click', onYes);
      $('#confirm-no').removeEventListener('click', onNo);
      dlg.removeEventListener('close', onClose);
      if (dlg.open) dlg.close();
      resolve(value);
    };
    const onYes = () => done(true);
    const onNo = () => done(false);
    const onClose = () => done(false);
    $('#confirm-yes').addEventListener('click', onYes);
    $('#confirm-no').addEventListener('click', onNo);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    $('#confirm-no').focus();
  });
}
