// Joints tab: a preview slider for every joint in the scene (view only -- never saved).
// Mirror copies are listed too; their joints follow the source joint, mirror-image.

import { store } from '../model/doc.js';
import { evalExpr } from '../model/expr.js';
import { unitInfo } from '../model/ops.js';
import { el, btn } from './widgets.js';
import { linkColor } from '../view/meshes.js';

const MOVING = ['revolute', 'prismatic'];

/** Slider range for a joint: its limits when it has them, else ±180° / ±1 ft. */
export function jointRange(doc, j) {
  let lo, hi;
  try { lo = evalExpr(j.limit_lower); hi = evalExpr(j.limit_upper); } catch { lo = undefined; }
  if (lo === undefined || !(hi > lo)) {
    const span = j.type === 'revolute' ? 180 : unitInfo(doc).inch * 12;
    return [-span, span];
  }
  return [lo, hi];
}

/** The joint's start value (what the view shows with no preview). */
export function jointStart(j) {
  try { return evalExpr(j.start ?? 0); } catch { return 0; }
}

export function setupJointsPane(container) {
  const sliders = new Map(); // joint -> {range, num}

  function build() {
    sliders.clear();
    const doc = store.doc;
    const moving = Object.entries(doc.joints || {}).filter(([, j]) => MOVING.includes(j?.type));
    const nPreview = Object.keys(store.preview).length;
    const head = el('div', { class: 'refs-head' },
      el('div', { class: 'title-row' },
        el('div', { class: 'title' }, 'Joint preview'),
        btn('Reset all', () => { for (const k of Object.keys(store.preview)) delete store.preview[k]; store.notify('preview'); },
          { title: 'Every joint back to its start value', disabled: !nPreview })),
      el('div', { class: 'note', text: 'Drag to pose the assembly. View only -- nothing is saved; a joint\'s "Use as start" button (inspector) writes it into the file.' }));

    const rows = moving.map(([jn, j]) => {
      const [lo, hi] = jointRange(doc, j);
      const unit = j.type === 'revolute' ? '°' : ` ${doc.units?.length || 'in'}`;
      const cur = store.preview[jn] ?? jointStart(j);
      const range = el('input', { type: 'range', min: lo, max: hi, step: (hi - lo) / 400, value: cur, 'data-key': `jp.${jn}` });
      const num = el('input', { type: 'number', class: 'jnum', value: +cur.toFixed(2), step: j.type === 'revolute' ? 1 : 0.0625, 'data-key': `jpn.${jn}` });
      range.addEventListener('input', () => { num.value = (+range.value).toFixed(2); store.setPreview(jn, +range.value); });
      num.addEventListener('change', () => { if (num.value !== '' && Number.isFinite(+num.value)) store.setPreview(jn, +num.value); });
      num.addEventListener('keydown', (e) => e.stopPropagation());
      sliders.set(jn, { range, num, j });
      const sel = store.selection?.type === 'joint' && store.selection.name === jn;
      return el('div', { class: `jrow${sel ? ' sel' : ''}` },
        el('div', { class: 'jhead' },
          el('span', { class: 'swatch', style: `background:${linkColor(doc, j.child)}` }),
          el('a', { class: 'jname', text: jn, title: `${jn}: ${j.parent} → ${j.child} (click to select)`, onclick: () => store.select({ type: 'joint', name: jn }) }),
          el('span', { class: 'tag', text: `${j.type}${unit === '°' ? '' : ''}` }),
          btn('↺', () => store.setPreview(jn, null), { title: `back to start (${jointStart(j)}${unit})` })),
        el('div', { class: 'jctl' }, range, num, el('span', { class: 'unit', text: unit.trim() })));
    });

    // mirror copies: read-only, they follow their source joint
    const g = store.resolved.ghost, ghosts = [];
    for (const [cp, src] of Object.entries(g?.jointSource || {})) {
      const j = doc.joints?.[src];
      if (!MOVING.includes(j?.type)) continue;
      const v = store.preview[src] ?? jointStart(j);
      ghosts.push(el('div', { class: 'jrow ghost', title: 'Mirror copy: moves with its source, mirror-image' },
        el('div', { class: 'jhead' }, el('span', { class: 'jname', text: cp }), el('span', { class: 'tag', text: `follows ${src}` })),
        el('div', { class: 'jctl' }, el('span', { class: 'readout', 'data-ghost': src, text: `${v.toFixed(2)}${j.type === 'revolute' ? '°' : ''}` }))));
    }

    const body = el('div', { class: 'refs-body jbody' },
      ...(rows.length ? rows : [el('div', { class: 'note', text: 'No revolute or prismatic joints yet.' })]),
      ghosts.length ? el('div', { class: 'tree-head' }, 'Mirror copies') : null, ...ghosts);
    return [head, body];
  }

  /** Preview changed (here, the inspector, or the footer chip): move the sliders, don't rebuild under the mouse. */
  function sync() {
    for (const [jn, { range, num, j }] of sliders) {
      const v = store.preview[jn] ?? jointStart(j);
      if (document.activeElement !== range && +range.value !== v) range.value = v;
      if (document.activeElement !== num) num.value = +(+v).toFixed(2);
    }
    for (const r of container.querySelectorAll('[data-ghost]')) {
      const j = store.doc.joints?.[r.dataset.ghost];
      if (j) r.textContent = `${(store.preview[r.dataset.ghost] ?? jointStart(j)).toFixed(2)}${j.type === 'revolute' ? '°' : ''}`;
    }
    const reset = container.querySelector('.refs-head .btn');
    if (reset) reset.disabled = !Object.keys(store.preview).length;
  }

  let queued = false;
  const render = () => {
    queued = false;
    const scroll = container.querySelector('.jbody')?.scrollTop ?? 0;
    container.replaceChildren(...build());
    const b = container.querySelector('.jbody');
    if (b) b.scrollTop = scroll;
  };
  store.subscribe((why) => {
    if (why === 'preview') return sync();
    if (!queued) { queued = true; requestAnimationFrame(render); }
  });
  render();
}
