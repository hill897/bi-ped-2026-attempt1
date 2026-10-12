// References panel: every value a field can refer to, grouped link > shape / sketch.
// Click a chip while editing a number field to insert the ref at the cursor
// (Alt+click inserts the number instead). Hover a chip to see it in the 3-D view.
// Values from another link get the link name in front ("pelvis.hip_plate.z_min") and are
// shown measured in the frame of the field's link -- the value the ref will really give.

import { store } from '../model/doc.js';
import { showLen, formatLen } from '../model/expr.js';
import { el, rerender } from './widgets.js';
import { status } from './uistate.js';
import { linkColor } from '../view/meshes.js';

const ICON = { box: '▣', sphere: '●', cylinder: '▮', capsule: '⬭', ellipsoid: '⬮', mesh: '△' };

/** The number field being edited (tracked so a click in this panel can insert into it). */
let lastField = null; // {el, key}

document.addEventListener('focusin', (e) => {
  const t = e.target;
  if (t instanceof HTMLInputElement && t.dataset.expr) lastField = { el: t, key: t.dataset.key };
});

function targetField() {
  const a = document.activeElement;
  if (a instanceof HTMLInputElement && a.dataset.expr) return a;
  if (!lastField) return null;
  if (lastField.el.isConnected) return lastField.el;
  return lastField.key ? document.querySelector(`input[data-expr][data-key="${CSS.escape(lastField.key)}"]`) : null;
}

/** Put `text` into the field being edited. chip = {text, value, link, xyz?} */
function insert(chip, alt) {
  const f = targetField();
  if (!f) {
    navigator.clipboard?.writeText(chip.text).catch(() => {});
    return status(`copied ${chip.text} -- click into a number field first to insert it there`);
  }
  const fieldLink = f.dataset.link;
  const prefix = fieldLink && fieldLink !== chip.link ? `${chip.link}.` : ''; // cross-link ref
  if (chip.xyz && !alt && fieldLink) {
    const vec = f.closest('.vec');
    if (vec?.vecSet) { vec.vecSet(chip.xyz.map((t) => prefix + t)); return status(`set x, y, z to ${prefix}${chip.text}`, 'ok'); }
  }
  let text = prefix + (chip.xyz ? `${chip.text}.x` : chip.text);
  if (alt || !fieldLink) {
    text = String(formatLen(chip.xyz ? chip.value[0] : chip.value));
    if (!alt) status('this field can\'t use refs (it isn\'t inside a link) -- inserted the number', 'ok');
  }
  f.focus();
  // a field holding just a number is replaced; otherwise insert at the cursor
  const plain = /^\s*-?[\d./\s-]*$/.test(f.value);
  if (plain && f.selectionStart === f.selectionEnd) {
    f.value = text;
    f.setSelectionRange(text.length, text.length);
  } else {
    f.setRangeText(text, f.selectionStart, f.selectionEnd, 'end');
  }
  f.dispatchEvent(new Event('input', { bubbles: true }));
  f.classList.add('typing');
}

export function setupRefs(container, hooks) {
  const open = new Set();   // expanded group keys
  const closed = new Set(); // groups the user collapsed (beats the defaults)
  let filter = '';

  let ctx = {}; // {fieldLink, r} for the build in progress
  /** What the ref gives when used from the field's link (other links: measured in its frame). */
  const seen = (text, value, link) => {
    if (!ctx.fieldLink || ctx.fieldLink === link || !ctx.r.links[ctx.fieldLink]) return value;
    const L = ctx.r.links[ctx.fieldLink];
    try {
      return Array.isArray(value) ? ['x', 'y', 'z'].map((a) => L.ref(`${link}.${text}.${a}`)) : L.ref(`${link}.${text}`);
    } catch { return NaN; }
  };
  const chip = (label, text, value0, link, extra = {}) => { const value = seen(text, value0, link); return el('span', {
    class: 'chip', title: `${text} = ${Array.isArray(value) ? value.map(showLen).join(', ') : showLen(value)}${extra.xyz ? '  (fills x, y, z)' : ''}`,
    'data-ref': text, 'data-link': link, 'data-i': chips.push({ text, value, link, ...extra }) - 1,
  }, el('span', { class: 'k', text: label }), extra.xyz ? null : el('b', { text: Number.isNaN(value) ? '↻' : extra.deg ? `${showLen(value)}°` : showLen(value) })); };
  let chips = [];

  function group(key, head, kids, defaultOpen) {
    const isOpen = filter ? true : closed.has(key) ? false : open.has(key) || defaultOpen;
    if (!kids.length) return null;
    return el('div', { class: 'rg' },
      el('div', { class: 'rh', onclick: () => { if (isOpen) { closed.add(key); open.delete(key); } else { open.add(key); closed.delete(key); } render(); } },
        el('span', { class: 'tw', text: isOpen ? '▾' : '▸' }), ...head),
      isOpen ? el('div', { class: 'rb' }, ...kids) : null);
  }

  const visible = (text) => !filter || text.toLowerCase().includes(filter);
  const rowOf = (...cs) => { const k = cs.filter((c) => visible(c.dataset.ref)); return k.length ? el('div', { class: 'rr' }, ...k) : null; };

  function build() {
    chips = [];
    const r = store.resolved, doc = store.doc;
    const f = targetField();
    const fieldLink = f?.dataset.link;
    ctx = { fieldLink, r };
    const sel = store.selection;
    const activeLink = fieldLink || sel?.link || (sel?.type === 'link' ? sel.name : null) || Object.keys(doc.links || {})[0];

    const head = el('div', { class: 'refs-head' },
      el('div', { class: 'title' }, 'References'),
      (() => {
        const inp = el('input', { type: 'text', placeholder: 'filter… (e.g. x_max, hole)', value: filter, 'data-key': 'ref-filter' });
        inp.addEventListener('input', () => { filter = inp.value.trim().toLowerCase(); render(); });
        inp.addEventListener('keydown', (e) => e.stopPropagation());
        return inp;
      })(),
      el('div', { class: 'note' }, f
        ? el('span', {}, 'Inserting into ', el('b', { text: f.dataset.key || 'field' }), fieldLink ? ` (link ${fieldLink})` : ' (numbers only)')
        : 'Click into a number field, then click a value to insert its ref -- any link. Alt+click = the number.'));

    const body = [];
    for (const [ln, L] of Object.entries(r.links)) {
      const groups = [];
      const items = Object.keys(L.shapes).length + Object.keys(L.sketches).length;
      for (const [sn, s] of Object.entries(L.shapes)) {
        if (s.error || s.kind === 'mesh') continue;
        const rows = ['x', 'y', 'z'].map((a) => rowOf(...['min', 'mid', 'max', 'size'].map((fc) => chip(`${a}_${fc}`, `${sn}.${a}_${fc}`, L.ref(`${sn}.${a}_${fc}`), ln))));
        const dims = [];
        if (s.r !== undefined) dims.push(chip('diameter', `${sn}.diameter`, 2 * s.r, ln));
        if (s.length !== undefined) dims.push(chip('length', `${sn}.length`, s.length, ln));
        if (dims.length) rows.push(rowOf(...dims));
        groups.push(group(`${ln}/${sn}`, [el('span', { class: 'ico', text: ICON[s.kind] || '?' }), sn, el('span', { class: 'tag', text: s.mirrorOf ? 'mirror' : s.kind })], rows.filter(Boolean), items <= 6));
      }
      for (const [kn, K] of Object.entries(L.sketches)) {
        if (K.error) continue;
        const rows = [];
        if (K.ext) for (const a of ['u', 'v']) rows.push(rowOf(...['min', 'mid', 'max'].map((fc) => chip(`${a}_${fc}`, `${kn}.${a}_${fc}`, L.ref(`${kn}.${a}_${fc}`), ln))));
        for (const [pn, P] of Object.entries(K.points)) {
          if (P.error) continue;
          const cs = [
            ...['u', 'v'].map((a) => chip(a, `${kn}.${pn}.${a}`, a === 'u' ? P.u : P.v, ln)),
            ...['x', 'y', 'z'].map((a, i) => chip(a, `${kn}.${pn}.${a}`, P.p[i], ln)),
            chip('xyz', `${kn}.${pn}`, P.p, ln, { xyz: ['x', 'y', 'z'].map((a) => `${kn}.${pn}.${a}`) }),
          ];
          const row = rowOf(...cs);
          if (row) { row.prepend(el('span', { class: 'rn', text: `· ${pn}` })); rows.push(row); }
        }
        for (const [n, l] of Object.entries(K.lines)) {
          if (l.error) continue;
          const row = rowOf(chip('length', `${kn}.${n}.length`, l.length, ln), chip('angle', `${kn}.${n}.angle`, l.angle, ln, { deg: true }));
          if (row) { row.prepend(el('span', { class: 'rn', text: `╱ ${n}` })); rows.push(row); }
        }
        const def = doc.links[ln].sketches[kn];
        const where = def.shape !== undefined ? `on ${def.shape} ${def.face}` : `${def.plane} plane`;
        groups.push(group(`${ln}/#${kn}`, [el('span', { class: 'ico', text: '✎' }), kn, el('span', { class: 'tag', text: where })], rows.filter(Boolean), true));
      }
      const g = group(ln, [el('span', { class: 'swatch', style: `background:${linkColor(doc, ln)}` }), el('b', { text: ln }),
        ln === fieldLink ? el('span', { class: 'tag here', text: 'this field' })
          : fieldLink ? el('span', { class: 'tag', text: `in ${fieldLink}'s frame`, title: `Values from this link, measured in ${fieldLink}'s frame (rest pose). Click inserts "${ln}.<ref>".` }) : null],
        groups.filter(Boolean), ln === activeLink);
      if (g) body.push(g);
    }
    if (!body.length) body.push(el('div', { class: 'note', text: filter ? 'Nothing matches.' : 'Add shapes to see their references here.' }));
    return [head, el('div', { class: 'refs-body' }, ...body)];
  }

  // one set of listeners on the container; chips are rebuilt freely
  container.addEventListener('mousedown', (e) => { if (e.target.closest('.chip')) e.preventDefault(); }); // keep the field focused
  container.addEventListener('click', (e) => {
    const c = e.target.closest('.chip');
    if (c) insert(chips[+c.dataset.i], e.altKey);
  });
  container.addEventListener('mouseover', (e) => {
    const c = e.target.closest('.chip');
    hooks.hover(c ? { link: c.dataset.link, text: c.dataset.ref } : null);
  });
  container.addEventListener('mouseleave', () => hooks.hover(null));

  let queued = false;
  const render = () => {
    queued = false;
    const body = container.querySelector('.refs-body');
    const scroll = body ? body.scrollTop : 0;
    rerender(container, build);
    const nb = container.querySelector('.refs-body');
    if (nb) nb.scrollTop = scroll;
  };
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(render); } };
  store.subscribe((why) => { if (why !== 'preview') schedule(); });
  document.addEventListener('focusin', (e) => { if (!container.contains(e.target)) schedule(); });
  render();
}
