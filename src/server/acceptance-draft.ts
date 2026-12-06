import { createHash } from "node:crypto";

/** This static script never sends a request. Only an explicit form submission can record an answer. */
const script = `(() => {
  let store;
  try { store = window.sessionStorage; } catch { return; }
  const prefix = 'utp:acceptance-draft:';
  const remove = key => { try { store.removeItem(key); } catch {} };
  const read = key => {
    try {
      const raw = store.getItem(key);
      if (raw === null) return null;
      const value = JSON.parse(raw);
      if (value && Number.isFinite(value.expires) && value.expires > Date.now()) return value;
    } catch {}
    remove(key);
    return null;
  };
  try {
    for (const key of Object.keys(store)) if (key.startsWith(prefix)) read(key);
  } catch { return; }
  const clear = document.querySelector('[data-clear-draft]');
  if (clear) { remove(prefix + clear.dataset.clearDraft); return; }
  const form = document.querySelector('form[data-draft-scope]');
  if (!form) return;
  const key = prefix + form.dataset.draftScope;
  const expires = Number(form.dataset.draftExpires);
  const controls = Array.from(form.querySelectorAll('[data-draft-card] input, [data-draft-card] textarea'))
    .filter(field => /^(item-\\d+-\\d+|reply-\\d+|choice-\\d+|feedback-\\d+|sureness-\\d+|action-\\d+)$/.test(field.name));
  const label = form.querySelector('[data-draft-status]');
  const reset = form.querySelector('[data-discard-draft]');
  const identity = field => field.closest('[data-draft-card]').dataset.draftCard + '/' + field.name;
  const values = () => {
    const fields = {};
    for (const field of controls) {
      if ((field.tagName === 'TEXTAREA' || field.checked) && field.value) fields[identity(field)] = field.value;
    }
    return fields;
  };
  const posted = form.hasAttribute('data-server-values') ? values() : null;
  const same = (a, b) => a === b || (a && b && Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every(k => a[k] === b[k]));
  const preview = document.querySelector('.combined-summary');
  const save = form.querySelector('.form-actions button[type=submit]:last-child');
  const update = () => {
    const fields = values();
    const active = Object.keys(fields).length > 0 && expires > Date.now();
    const changed = posted !== null && !same(posted, fields);
    if (preview && save) {
      preview.hidden = changed;
      save.textContent = changed ? 'Save answers' : 'Confirm and save';
    }
    try {
      if ((active || changed) && expires > Date.now()) store.setItem(key, JSON.stringify({expires, fields, posted}));
      else remove(key);
      label.hidden = reset.hidden = !active;
    } catch { label.hidden = reset.hidden = true; }
  };
  const prior = read(key);
  // Keep text from in-progress drafts created before the reply fields were combined.
  for (const snapshot of [prior?.fields, prior?.posted]) {
    if (!snapshot) continue;
    for (const field of controls.filter(f => f.name.startsWith('reply-'))) {
      const id = identity(field);
      const custom = id.replace('/reply-', '/custom-');
      const note = id.replace('/reply-', '/note-');
      const previous = [snapshot[custom], snapshot[note]].filter(Boolean);
      if (!(id in snapshot) && previous.length) snapshot[id] = previous.join('\\n\\n');
      delete snapshot[custom];
      delete snapshot[note];
    }
  }
  // A repeated POST can render an older preview. A different submitted snapshot remains authoritative.
  if (prior?.fields && prior.expires === expires && (!posted || same(posted, prior.posted))) {
    for (const field of controls) {
      const value = prior.fields[identity(field)];
      if (field.tagName !== 'TEXTAREA') field.checked = field.value === value;
      else field.value = typeof value === 'string' ? value : '';
      const extras = field.closest('[data-review-extras]');
      if (extras && field.checked && value) extras.open = true;
    }
  }
  update();
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  reset.addEventListener('click', () => {
    for (const field of controls) {
      if (field.tagName !== 'TEXTAREA') field.checked = false;
      else field.value = '';
    }
    update();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
})();`;

export const acceptanceDraftTag = `<script>${script}</script>`;
export const acceptanceDraftHash = createHash("sha256").update(script).digest("base64");

export function clearAcceptanceDraft(scope: string): string {
  return `<span hidden data-clear-draft="${scope}"></span>${acceptanceDraftTag}`;
}
