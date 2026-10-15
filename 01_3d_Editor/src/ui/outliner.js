// Left-hand tree: settings, scene, links (shapes + points), joints, bands.
// Drag a shape onto another link to move it there.

import { store } from '../model/doc.js';
import { el, btn, rerender } from './widgets.js';
import { linkColor, keyOf } from '../view/meshes.js';
import { addLink, addMirror, moveShapeToLink, newJointDialog, hooks } from './actions.js';
import { ui } from './uistate.js';

export function setupOutliner(container) {
  const collapsed = new Set();
  const expanded = new Set(); // sketches the user opened

  function item(label, sel, { ico = '', level = 0, tag = '', bad = false, swatch = null, drag = null, drop = null, ghost = false } = {}) {
    const it = el('div', {
      class: `item l${level}${ghost ? ' ghost' : keyOf(store.selection) === keyOf(sel) ? ' sel' : ''}`,
      onclick: () => store.select(sel),
      ondblclick: () => hooks.frameSelection(),
      draggable: drag ? 'true' : undefined,
      title: label,
    },
    swatch ? el('span', { class: 'swatch', style: `background:${swatch}` }) : ico ? el('span', { class: 'ico', text: ico }) : null,
    el('span', { text: label }),
    bad ? el('span', { class: 'bad', text: '!' }) : null,
    tag ? el('span', { class: 'tag', text: tag }) : null);
    if (drag) it.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/x-shape', JSON.stringify(drag)); });
    if (drop) {
      it.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('text/x-shape')) { e.preventDefault(); it.classList.add('drop'); } });
      it.addEventListener('dragleave', () => it.classList.remove('drop'));
      it.addEventListener('drop', (e) => {
        e.preventDefault();
        it.classList.remove('drop');
        drop(JSON.parse(e.dataTransfer.getData('text/x-shape')));
      });
    }
    return it;
  }

  function build() {
    const { doc, problems } = store;
    const badKeys = new Set(problems.filter((p) => p.level === 'error' && p.sel).map((p) => keyOf(p.sel)));
    const out = [
      item('Assembly settings', { type: 'settings' }, { ico: '⚙', bad: badKeys.has(keyOf({ type: 'settings' })), tag: doc.units?.length }),
      item('Scene', { type: 'scene' }, { ico: '🌐', bad: badKeys.has(keyOf({ type: 'scene' })) }),
      el('div', { class: 'tree-head' }, 'Links', btn('+ link', addLink, { title: 'New link (with a free joint)' })),
    ];
    for (const [ln, L] of Object.entries(doc.links || {})) {
      const j = Object.values(doc.joints || {}).find((jj) => jj?.child === ln);
      const open = !collapsed.has(ln);
      const head = item(ln, { type: 'link', name: ln }, {
        swatch: linkColor(doc, ln), tag: j ? `${j.type}${j.type === 'free' ? '' : ' ← ' + j.parent}` : 'no joint',
        bad: badKeys.has(keyOf({ type: 'link', name: ln })),
        drop: (d) => moveShapeToLink(d.link, d.name, ln),
      });
      const tw = el('span', { class: 'ico', text: open ? '▾' : '▸', style: 'cursor:pointer', onclick: (e) => { e.stopPropagation(); if (open) collapsed.add(ln); else collapsed.delete(ln); render(); } });
      head.prepend(tw);
      out.push(head);
      if (!open) continue;
      for (const [sn, sd] of Object.entries(L.shapes || {})) {
        const sel = { type: 'shape', link: ln, name: sn };
        const visual = sd?.cfg?.has_shape_collision === false;
        out.push(item(sn, sel, { level: 1, bad: badKeys.has(keyOf(sel)), tag: visual ? 'visual' : '', drag: { link: ln, name: sn } }));
      }
      for (const [kn, K] of Object.entries(L.sketches || {})) {
        const sel = { type: 'sketch', link: ln, name: kn };
        const key = `${ln}/#${kn}`;
        const editing = ui.sketch?.link === ln && ui.sketch.name === kn;
        const inside = store.selection?.link === ln && store.selection?.sketch === kn;
        const kopen = editing || inside || expanded.has(key);
        const where = K?.shape !== undefined ? `${K.shape} ${K.face}` : `${K?.plane} plane`;
        const row = item(kn, sel, { ico: '✎', level: 1, bad: badKeys.has(keyOf(sel)), tag: editing ? 'editing' : where });
        row.querySelector('.ico').after(el('span', { class: 'ico', text: kopen ? '▾' : '▸', style: 'cursor:pointer', onclick: (e) => { e.stopPropagation(); if (expanded.has(key)) expanded.delete(key); else expanded.add(key); render(); } }));
        row.ondblclick = (e) => { e.stopPropagation(); hooks.enterSketch(ln, kn); };
        row.title = `${kn} -- double-click to edit`;
        out.push(row);
        if (!kopen) continue;
        for (const pn of Object.keys(K?.points || {})) {
          const ps = { type: 'skpoint', link: ln, sketch: kn, name: pn };
          out.push(item(pn, ps, { ico: '·', level: 2, bad: badKeys.has(keyOf(ps)) }));
        }
        for (const n of Object.keys(K?.lines || {})) {
          const ls = { type: 'skline', link: ln, sketch: kn, name: n };
          out.push(item(n, ls, { ico: '╱', level: 2, bad: badKeys.has(keyOf(ls)) }));
        }
      }
      for (const pn of Object.keys(L.points || {})) {
        const sel = { type: 'point', link: ln, name: pn };
        out.push(item(pn, sel, { ico: '·', level: 1, bad: badKeys.has(keyOf(sel)), tag: 'point' }));
      }
    }
    out.push(el('div', { class: 'tree-head' }, 'Joints', btn('+ joint', () => newJointDialog(), { title: 'Connect two links' })));
    for (const [jn, j] of Object.entries(doc.joints || {})) {
      const sel = { type: 'joint', name: jn };
      out.push(item(jn, sel, { ico: '◆', bad: badKeys.has(keyOf(sel)), tag: `${j?.type} ${j?.parent}→${j?.child}` }));
    }
    out.push(el('div', { class: 'tree-head' }, 'Bands', btn('+ band', () => hooks.startTool('band1'), { title: 'Click two points' })));
    for (const bn of Object.keys(doc.bands || {})) {
      const sel = { type: 'band', name: bn };
      out.push(item(bn, sel, { ico: '〰', bad: badKeys.has(keyOf(sel)) }));
    }
    out.push(el('div', { class: 'tree-head' }, 'Mirrors', btn('+ mirror', addMirror, { title: 'Mirror the selected link and every link jointed below it (a live, grey copy)' })));
    for (const [mn, m] of Object.entries(doc.mirrors || {})) {
      const sel = { type: 'mirror', name: mn };
      out.push(item(mn, sel, { ico: '⇋', bad: badKeys.has(keyOf(sel)), tag: `of ${m?.source}` }));
      for (const gl of Object.values(store.resolved.ghost?.names[mn]?.links || {})) out.push(item(gl, sel, { level: 1, ghost: true, tag: 'copy' }));
    }
    return out;
  }

  let queued = false;
  const render = () => { queued = false; rerender(container, build); };
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(render); } };
  store.subscribe((why) => { if (why !== 'preview') schedule(); });
  ui.subscribe(schedule);
  render();
}
