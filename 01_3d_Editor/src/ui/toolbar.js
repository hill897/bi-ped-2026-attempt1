// Top toolbar and the footer (problems list + status line).

import { store } from '../model/doc.js';
import { unitInfo } from '../model/ops.js';
import { showLen } from '../model/expr.js';
import { el, btn, rerender } from './widgets.js';
import { ui } from './uistate.js';
import {
  hooks, newFile, openDialog, importFile, save, saveAs, addLink, addShape, newJointDialog,
} from './actions.js';

const tb = (label, onclick, { on = false, title = '', key = '', disabled = false } = {}) =>
  el('button', { class: `btn ${on ? 'on' : ''}`, onclick, title: title || label, disabled }, label, key ? el('kbd', { text: key }) : null);

export function setupToolbar(container) {
  function build() {
    const info = unitInfo(store.doc);
    const snapSel = el('select', { title: 'Snap step for move / size / new points', 'data-key': 'snap' },
      el('option', { value: 0, text: 'off', selected: ui.snap === 0 }),
      ...info.snaps.map((s) => el('option', { value: s, text: `${showLen(s)} ${store.doc.units?.length || ''}`, selected: Math.abs(s - ui.snap) < 1e-12 })));
    snapSel.addEventListener('change', () => ui.set({ snap: +snapSel.value }));
    const rotSel = el('select', { title: 'Rotation snap', 'data-key': 'rsnap' },
      ...[0, 5, 15, 45, 90].map((d) => el('option', { value: d, text: d ? `${d}°` : 'off', selected: d === ui.rotSnap })));
    rotSel.addEventListener('change', () => ui.set({ rotSnap: +rotSel.value }));

    const sk = ui.sketch;
    const sketchGroup = sk
      ? el('div', { class: 'group sketching' },
        el('span', { class: 'file' }, '✎ ', el('b', { text: sk.name })),
        tb('Point', () => hooks.startTool('sk-point'), { key: 'P', on: ui.tool === 'sk-point' }),
        tb('Line', () => hooks.startTool('sk-line'), { key: 'L', on: ui.tool === 'sk-line' }),
        tb('Dimension', () => hooks.startTool('sk-dim1'), { key: 'D', on: ui.tool.startsWith('sk-dim') }),
        tb('Finish', () => hooks.exitSketch(), { key: 'Esc' }))
      : null;
    return [
      el('div', { class: 'brand', title: 'Prim Assembly Editor' }, el('i', { class: 'gem' }), el('span', { text: 'Prim Editor' })),
      sketchGroup,
      el('div', { class: 'group' },
        tb('New', newFile), tb('Open…', openDialog, { title: 'Open a YAML from 00_Build_Files' }),
        tb('Import…', importFile, { title: 'Read a YAML from anywhere (e.g. another project); Save writes it into 00_Build_Files' }),
        tb('Save', save, { key: 'Ctrl+S' }), tb('Save as…', saveAs),
        el('span', { class: 'file' }, el('b', { text: store.fileName || '(unsaved)' }), store.dirty ? el('span', { class: 'dirty', text: ' ●', title: 'unsaved changes' }) : '')),
      el('div', { class: 'group' },
        tb('+ Link', addLink),
        ...['box', 'sphere', 'cylinder', 'capsule', 'ellipsoid'].map((k) => tb(k[0].toUpperCase() + k.slice(1), () => addShape(k), { title: `Add a ${k} to the selected link` }))),
      el('div', { class: 'group' },
        tb('Sketch', () => hooks.startTool('sketchFace'), { key: 'K', on: ui.tool === 'sketchFace', title: 'Click a flat face to draw on it (or use Sketch on XY / XZ / YZ on a link)' }),
        tb('Point', () => hooks.startTool('point'), { key: 'P', on: ui.tool === 'point', title: 'Click a shape surface to add a datum point' }),
        tb('Joint', newJointDialog, { title: 'Connect two links' }),
        tb('Band', () => hooks.startTool('band1'), { key: 'B', on: ui.tool.startsWith('band'), title: 'Click two points to add a rubber band / rope' })),
      el('div', { class: 'group' },
        tb('Move', () => ui.set({ gizmo: 'translate' }), { key: 'W', on: ui.gizmo === 'translate' }),
        tb('Rotate', () => ui.set({ gizmo: 'rotate' }), { key: 'E', on: ui.gizmo === 'rotate' }),
        tb('Size', () => ui.set({ gizmo: 'scale' }), { key: 'R', on: ui.gizmo === 'scale' }),
        tb('Align', () => hooks.startTool('align1'), { key: 'A', on: ui.tool.startsWith('align'), title: 'Make a face of the selected shape flush with / centered on another shape (writes refs)' })),
      el('div', { class: 'group' }, 'Snap', snapSel, rotSel),
      el('div', { class: 'group' },
        tb('X-ray', () => ui.set({ xray: !ui.xray }), { on: ui.xray }),
        tb('Labels', () => ui.set({ labels: !ui.labels }), { on: ui.labels }),
        tb('Refs', () => ui.set({ showRefs: !ui.showRefs }), { on: ui.showRefs, title: 'Show / hide the References / Joints panel' }),
        tb('Frame', () => hooks.frameSelection(), { key: 'F' })),
      el('div', { class: 'group' },
        tb('↶', () => store.undo(), { title: 'Undo (Ctrl+Z)', disabled: !store.undoStack.length }),
        tb('↷', () => store.redo(), { title: 'Redo (Ctrl+Y)', disabled: !store.redoStack.length })),
    ];
  }
  let queued = false;
  const render = () => { queued = false; rerender(container, build); };
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(render); } };
  store.subscribe((why) => { if (why !== 'preview') schedule(); });
  ui.subscribe(schedule);
  render();
}

export function setupFooter(problemsEl, statusEl) {
  const chip = el('button', { class: 'btn small on', title: 'Joint preview values are view-only; click to put every joint back at its start value', onclick: () => { for (const j of Object.keys(store.preview)) delete store.preview[j]; store.notify('preview'); } });
  statusEl.replaceChildren(el('span', { class: 'msg' }), chip, el('span', { class: 'right' }));
  function render() {
    const ps = store.problems;
    problemsEl.replaceChildren(...ps.map((p) => el('div', { class: 'p', onclick: () => p.sel && store.select(p.sel) },
      el('span', { class: `lvl ${p.level}`, text: p.level }), el('span', { text: p.msg }))));
    const n = Object.keys(store.preview).length;
    chip.style.display = n ? '' : 'none';
    chip.textContent = `previewing ${n} joint${n > 1 ? 's' : ''} ✕`;
    const errs = ps.filter((p) => p.level === 'error').length;
    const d = store.doc;
    statusEl.querySelector('.right').textContent =
      `${Object.keys(d.links || {}).length} links · ${Object.keys(d.joints || {}).length} joints · ${errs ? `${errs} error${errs > 1 ? 's' : ''}` : 'no errors'} · ${d.units?.length || '?'}, Z up`;
  }
  store.subscribe((why) => { if (why !== 'select') render(); });
  render();
}
