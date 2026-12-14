// Tiny DOM toolkit. Everything is built with createElement + textContent, never with markup strings,
// so text that originates from tasks, tools or the network can never become HTML.

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style') continue;
      else if (k.startsWith('on')) { if (typeof v === 'function') el.addEventListener(k.slice(2), v); }
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  add(el, kids);
  return el;
}

export function add(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function $(sel, root = document) { return root.querySelector(sel); }
export function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }

export function icon(name) {
  const t = document.getElementById('i-' + name);
  const svg = t && t.content.firstElementChild;
  return svg ? svg.cloneNode(true) : document.createTextNode('');
}

// Fills <span data-icon="name"> placeholders that are written in index.html.
export function hydrateIcons(root = document) {
  for (const el of $$('[data-icon]', root)) {
    if (!el.firstChild) el.append(icon(el.dataset.icon));
  }
}

/**
 * Keyed list update that keeps existing nodes (and focus) when nothing changed.
 * opts: key(item), create(item) -> Element, sig(item) -> string (re-create only when it changes), update(el, item).
 */
export function reconcile(container, items, opts) {
  const have = container._rec || (container._rec = new Map());
  const seen = new Set();
  let prev = null;
  for (const item of items) {
    const key = opts.key(item);
    seen.add(key);
    const sig = opts.sig ? opts.sig(item) : null;
    let rec = have.get(key);
    if (!rec) {
      rec = { el: opts.create(item), sig };
      have.set(key, rec);
    } else if (opts.sig && rec.sig !== sig) {
      const next = opts.create(item);
      rec.el.replaceWith(next);
      rec.el = next;
      rec.sig = sig;
    } else if (opts.update) {
      opts.update(rec.el, item);
    }
    const want = prev ? prev.nextSibling : container.firstChild;
    if (rec.el !== want) container.insertBefore(rec.el, want);
    prev = rec.el;
  }
  for (const [key, rec] of have) {
    if (!seen.has(key)) { rec.el.remove(); have.delete(key); }
  }
}

// ── time formatting ─────────────────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');

export function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${pad(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

export function fmtCountdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

export function fmtClock(ms, seconds = false) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? ':' + pad(d.getSeconds()) : ''}`;
}

export function fmtWhen(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return `Today ${fmtClock(ms)}`;
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${fmtClock(ms)}`;
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${fmtClock(ms)}`;
}

export function fmtAgo(ms) {
  if (!ms) return 'Never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return fmtWhen(ms);
}
