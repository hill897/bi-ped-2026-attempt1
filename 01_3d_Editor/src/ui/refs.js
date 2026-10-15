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
  let allKeys = [];         // every group key in the last build (for "collapse all")
  let filter = '';
  let showValues = false;   // numbers on the chips; off keeps the panel calm (the tooltip always has it)
  try { showValues = localStorage.getItem('prim-refs-values') === '1'; } catch { /* storage off */ }

  let ctx = {}; // {fieldLink, r} for the build in progress
  /** What the ref gives when used from the field's link (other links: measured in its frame). */
  let why = ''; // why the last seen() value couldn't be worked out
  const seen = (text, value, link) => {
    why = '';
    if (!ctx.fieldLink || ctx.fieldLink === link || !ctx.r.links[ctx.fieldLink]) return value;
    const L = ctx.r.links[ctx.fieldLink];
    try {
      return Array.isArray(value) ? ['x', 'y', 'z'].map((ax) => L.ref(`${link}.${text}.${ax}`)) : L.ref(`${link}.${text}`);
    } catch (e) { why = e.message; return NaN; }
  };
  const fmt = (v, deg) => (Number.isNaN(v) ? '↻' : deg ? `${showLen(v)}°` : showLen(v));
  let chips = [];
  const chip = (label, text, value0, link, extra = {}) => {
    const value = seen(text, value0, link);
    const shown = Array.isArray(value) ? value.map((v) => fmt(v)).join(', ') : fmt(value, extra.deg);
    return el('span', {
      class: `chip${extra.xyz ? ' xyz' : ''}`,
      title: why ? `${text}: can't be measured from ${ctx.fieldLink} -- ${why}` : `${text} = ${shown}${extra.xyz ? '  (fills x, y, z)' : ''}`,
      'data-ref': text, 'data-link': link, 'data-i': chips.push({ text, value, link, ...extra }) - 1,
    }, el('span', { class: 'k', text: label }), showValues && !extra.xyz ? el('b', { text: fmt(value, extra.deg) }) : null);
  };

  function group(key, head, kids, defaultOpen) {
    allKeys.push(key);
    const isOpen = filter ? true : closed.has(key) ? false : open.has(key) || defaultOpen;
    if (!kids.length) return null;
    return el('div', { class: 'rg' },
      el('div', { class: 'rh', onclick: () => { if (isOpen) { closed.add(key); open.delete(key); } else { open.add(key); closed.delete(key); } render(); } },
        el('span', { class: 'tw', text: isOpen ? '▾' : '▸' }), ...head),
      isOpen ? el('div', { class: 'rb' }, ...kids) : null);
  }

  const visible = (text) => !filter || text.toLowerCase().includes(filter);
  /** Chips in a 3-column grid (x | y | z), keeping their slots so columns line up; null if all filtered out. */
  const grid = (cells) => {
    if (!cells.some((c) => c && visible(c.dataset.ref))) return null;
    return el('div', { class: 'rgrid' }, ...cells.map((c) => (c && visible(c.dataset.ref) ? c : el('span', { class: 'gap' }))));
  };
  /** A named item (sketch point / line) with its grid underneath. */
  const item = (name, cells) => {
    const g = grid(cells);
    return g ? el('div', { class: 'ritem' }, el('div', { class: 'rn', text: name }), g) : null;
  };

  function build() {
    chips = [];
    allKeys = [];
    const r = store.resolved, doc = store.doc;
    const f = targetField();
    const fieldLink = f?.dataset.link;
    ctx = { fieldLink, r };
    const sel = store.selection;
    const activeLink = fieldLink || sel?.link || (sel?.type === 'link' ? sel.name : null) || Object.keys(doc.links || {})[0];

    const head = el('div', { class: 'refs-head' },
      el('div', { class: 'title-row' },
        el('div', { class: 'title' }), // the tab above says References
        el('button', {
          class: `btn small${showValues ? ' on' : ''}`, title: 'Show the current value on every chip',
          onclick: () => { showValues = !showValues; try { localStorage.setItem('prim-refs-values', showValues ? '1' : '0'); } catch { /* storage off */ } render(); },
        }, showValues ? 'Values ✓' : 'Values'),
        el('button', {
          class: 'btn small', title: 'Collapse every group',
          onclick: () => { for (const k of allKeys) { closed.add(k); open.delete(k); } render(); },
        }, 'Collapse all')),
      (() => {
        const inp = el('input', { type: 'text', placeholder: 'filter… (e.g. x_max, hole)', value: filter, 'data-key': 'ref-filter' });
        inp.addEventListener('input', () => { filter = inp.value.trim().toLowerCase(); render(); });
        inp.addEventListener('keydown', (e) => e.stopPropagation());
        return inp;
      })(),
      el('div', { class: 'note' }, f
        ? el('span', {}, 'Inserting into ', el('b', { text: f.dataset.key || 'field' }), fieldLink ? ` (link ${fieldLink})` : ' (numbers only)')
        : 'Click into a number field, then click a chip to insert its ref -- any link. Alt+click = the number.'));

    const body = [];
    for (const [ln, L] of Object.entries(r.links)) {
      const groups = [];
      const items = Object.keys(L.shapes).length + Object.keys(L.sketches).length;
      for (const [sn, s] of Object.entries(L.shapes)) {
        if (s.error || s.kind === 'mesh') continue;
        // rows min / mid / max / size, columns x / y / z
        const cells = ['min', 'mid', 'max', 'size'].flatMap((fc) => ['x', 'y', 'z'].map((ax) => chip(`${ax}_${fc}`, `${sn}.${ax}_${fc}`, L.ref(`${sn}.${ax}_${fc}`), ln)));
        if (s.r !== undefined) cells.push(chip('diameter', `${sn}.diameter`, 2 * s.r, ln));
        if (s.length !== undefined) cells.push(chip('length', `${sn}.length`, s.length, ln));
        const g = grid(cells);
        groups.push(group(`${ln}/${sn}`, [sn, el('span', { class: 'tag', text: s.mirrorOf ? 'mirror' : s.kind })], g ? [g] : [], items <= 6));
      }
      for (const [kn, K] of Object.entries(L.sketches)) {
        if (K.error) continue;
        const kids = [];
        if (K.ext) kids.push(item('face edges', ['u', 'v'].flatMap((ax) => ['min', 'mid', 'max'].map((fc) => chip(`${ax}_${fc}`, `${kn}.${ax}_${fc}`, L.ref(`${kn}.${ax}_${fc}`), ln)))));
        for (const [pn, P] of Object.entries(K.points)) {
          if (P.error) continue;
          kids.push(item(`· ${pn}`, [
            ...['x', 'y', 'z'].map((ax, i) => chip(ax, `${kn}.${pn}.${ax}`, P.p[i], ln)),
            ...['u', 'v'].map((ax) => chip(ax, `${kn}.${pn}.${ax}`, ax === 'u' ? P.u : P.v, ln)),
            chip('xyz', `${kn}.${pn}`, P.p, ln, { xyz: ['x', 'y', 'z'].map((ax) => `${kn}.${pn}.${ax}`) }),
          ]));
        }
        for (const [n, l] of Object.entries(K.lines)) {
          if (l.error) continue;
          kids.push(item(`╱ ${n}`, [chip('length', `${kn}.${n}.length`, l.length, ln), chip('angle', `${kn}.${n}.angle`, l.angle, ln, { deg: true })]));
        }
        const def = doc.links[ln].sketches[kn];
        const where = def.shape !== undefined ? `on ${def.shape} ${def.face}` : `${def.plane} plane`;
        groups.push(group(`${ln}/#${kn}`, [el('span', { class: 'ico', text: '✎' }), kn, el('span', { class: 'tag', text: where })], kids.filter(Boolean), true));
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
