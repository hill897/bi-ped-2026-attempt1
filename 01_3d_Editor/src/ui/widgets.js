// Small DOM helpers and input widgets for the inspector.
// Every input carries a data-key so focus survives the inspector being rebuilt.

import { parse as parseYamlScalar } from 'yaml';
import { evalExpr, fieldText, parseField, hasRef, showLen } from '../model/expr.js';

/** el('div', {class: 'x', onclick}, child, 'text', ...) */
export function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : String(c));
  return e;
}

export const row = (label, ...ctl) => el('div', { class: 'row' }, el('label', { text: label, title: label }), el('div', { class: 'ctl' }, ...ctl));
export const line = (...kids) => el('div', { class: 'line' }, ...kids);
export const btn = (text, onclick, extra = {}) => el('button', { class: `btn small ${extra.class || ''}`, onclick, title: extra.title, disabled: extra.disabled }, text);
export const section = (title, ...kids) => el('div', { class: 'sec' }, el('div', { class: 'h' }, ...(Array.isArray(title) ? title : [title])), ...kids);

/**
 * Commit on Enter or blur, revert on Escape. (Not the 'change' event: browsers skip it when
 * the text was put there by script -- e.g. a References-panel insert -- so do it ourselves.)
 */
function wire(input, original, commit) {
  let done = false;
  const finish = () => {
    if (done || input.value === original) return;
    done = true;
    commit(input.value);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { finish(); input.blur(); }
    if (e.key === 'Escape') { input.value = original; input.blur(); }
    e.stopPropagation(); // don't trigger editor shortcuts while typing
  });
  input.addEventListener('blur', finish);
}

export function textField(value, onCommit, key, placeholder = '') {
  const input = el('input', { type: 'text', value: value ?? '', 'data-key': key, placeholder });
  wire(input, value ?? '', onCommit);
  return input;
}

/**
 * Number / expression input in a shaded box, with a small header ABOVE it: the axis label
 * (opts.label: x / y / z / u / v), the evaluated value, and the 🔗 menu.
 * opts.ref = shape-ref lookup for this link; opts.refOptions = ["plate.z_max", ...]
 * for the 🔗 menu; opts.onLink(refText) is called when one is chosen.
 * opts.link = the link whose refs this field may use (the References panel inserts into it).
 */
export function exprField(value, onCommit, key, opts = {}) {
  const input = el('input', {
    type: 'text', value: fieldText(value), 'data-key': key, placeholder: opts.placeholder || '',
    'data-expr': '1', 'data-link': opts.link,
  });
  const val = el('div', { class: 'val' });
  if (opts.label) val.append(el('span', { class: `ax ax-${opts.label}`, text: opts.label }));
  const shown = el('span', { class: 'shown' });
  val.append(shown);
  if (value !== undefined && value !== '') {
    try {
      const x = evalExpr(value, opts.ref);
      shown.textContent = typeof value === 'number' || !hasRef(value) && String(value) === showLen(x) ? '' : `= ${showLen(x)}`;
      if (hasRef(value)) input.classList.add('ref');
    } catch (e) {
      input.classList.add('bad');
      input.title = e.message;
      shown.textContent = e.message;
    }
  }
  if (opts.refOptions?.length && opts.onLink) {
    const pick = el('select', { class: 'lnk', title: 'Link this value to a face of another shape (keeps its current value as an offset)', 'data-key': `${key}#lnk` },
      el('option', { value: '', text: '🔗' }),
      ...opts.refOptions.map((r) => el('option', { value: r, text: r })));
    Object.assign(pick.style, { background: 'none', border: 'none', padding: 0, width: '22px', color: '#58a9b0', cursor: 'pointer', fontSize: '11px' });
    pick.addEventListener('change', () => { if (pick.value) opts.onLink(pick.value); });
    val.append(pick);
  }
  wire(input, fieldText(value), (text) => onCommit(text.trim() === '' && opts.allowEmpty ? undefined : parseField(text)));
  // header only when it has something to say (a plain "Length: 2" field stays one line)
  const hasHeader = opts.label || shown.textContent || val.querySelector('select');
  return el('div', { class: `f${input.classList.contains('bad') ? ' bad' : ''}` }, hasHeader ? val : null, input);
}

/**
 * [x, y, z] (or [u, v] with opts.n = 2) of expression fields.
 * opts.refOptions(axisIndex) -> list, opts.onLink(i, refText), opts.link as for exprField.
 */
export function vecField(arr, onCommit, key, opts = {}) {
  const n = opts.n || 3;
  const v = Array.isArray(arr) ? arr : Array(n).fill(0);
  // expressions get one full-width row per axis; short numbers sit side by side
  const tall = v.some((x) => typeof x === 'string' && x.length > 7);
  const wrap = el('div', { class: `vec${tall ? ' tall' : ''}${n === 2 ? ' uv' : ''}` }, ...[...Array(n).keys()].map((i) => exprField(v[i], (x) => {
    const next = [...v];
    next[i] = x;
    onCommit(next);
  }, `${key}.${i}`, {
    label: (n === 2 ? 'uv' : 'xyz')[i],
    ref: opts.ref,
    link: opts.link,
    refOptions: opts.refOptions?.(i),
    onLink: opts.onLink && ((r) => opts.onLink(i, r)),
  })));
  wrap.vecSet = (all) => onCommit(all); // the References panel's "xyz" chip fills all three at once
  return wrap;
}

export function selectField(options, value, onChange, key) {
  const s = el('select', { 'data-key': key });
  for (const o of options) {
    const [v, label] = Array.isArray(o) ? o : [o, o];
    s.append(el('option', { value: v, text: label, selected: String(v) === String(value) }));
  }
  s.addEventListener('change', () => onChange(s.value));
  s.addEventListener('keydown', (e) => e.stopPropagation());
  return s;
}

export function checkField(checked, onChange, labelText, key) {
  const c = el('input', { type: 'checkbox', checked: !!checked, 'data-key': key });
  c.addEventListener('change', () => onChange(c.checked));
  return el('label', { style: 'display:flex;gap:5px;align-items:center' }, c, labelText);
}

/** YAML scalar text -> value: "0.5" -> 0.5, "false" -> false, "3/4" -> "3/4". */
export function parseScalarText(text) {
  const t = text.trim();
  if (t === '') return '';
  try {
    const v = parseYamlScalar(t);
    return v !== null && typeof v === 'object' ? t : v;
  } catch {
    return t;
  }
}

/** Editable key/value table for cfg maps (values are YAML scalars). */
export function kvField(obj, onCommit, key, suggestions = []) {
  const o = obj || {};
  const wrap = el('div', { class: 'kv' });
  for (const [k, v] of Object.entries(o)) {
    wrap.append(
      textField(k, (nk) => {
        nk = nk.trim();
        if (!nk) return;
        const out = {};
        for (const [kk, vv] of Object.entries(o)) out[kk === k ? nk : kk] = vv;
        onCommit(out);
      }, `${key}.${k}.k`),
      textField(typeof v === 'string' ? v : JSON.stringify(v), (t) => onCommit({ ...o, [k]: parseScalarText(t) }), `${key}.${k}.v`),
      btn('✕', () => { const out = { ...o }; delete out[k]; onCommit(out); }, { class: 'danger', title: `remove ${k}` }),
    );
  }
  const newKey = el('input', { type: 'text', placeholder: 'add key…', list: `${key}-dl`, 'data-key': `${key}.new` });
  const dl = el('datalist', { id: `${key}-dl` }, ...suggestions.filter((s) => !(s in o)).map((s) => el('option', { value: s })));
  newKey.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && newKey.value.trim()) onCommit({ ...o, [newKey.value.trim()]: 0 });
  });
  newKey.addEventListener('change', () => { if (newKey.value.trim() && suggestions.includes(newKey.value.trim())) onCommit({ ...o, [newKey.value.trim()]: 0 }); });
  wrap.append(newKey, dl, el('span'), el('span'));
  return wrap;
}

/** Re-render a container while keeping focus / caret in the same logical field. */
export function rerender(container, build) {
  const a = document.activeElement;
  const key = a && container.contains(a) ? a.dataset?.key : null;
  const caret = key && a.selectionStart !== undefined ? [a.selectionStart, a.selectionEnd] : null;
  const scroll = container.scrollTop;
  container.replaceChildren(...[].concat(build()).filter((x) => x !== null && x !== undefined && x !== false));
  container.scrollTop = scroll;
  if (key) {
    const n = container.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (n) {
      n.focus();
      if (caret && n.setSelectionRange) try { n.setSelectionRange(...caret); } catch { /* not a text input */ }
    }
  }
}
