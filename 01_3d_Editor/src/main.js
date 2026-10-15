// Prim assembly editor: wires the model (store), the 3-D view, and the panels.

import '@fontsource-variable/nunito'; // bundled locally, works offline
import * as THREE from 'three';
import { store } from './model/doc.js';
import { loadYaml } from './model/yamlio.js';
import { unitInfo } from './model/ops.js';
import { createViewport } from './view/viewport.js';
import { buildContent, keyOf } from './view/meshes.js';
import { setupTools } from './view/tools.js';
import { setupInspector } from './ui/inspector.js';
import { setupOutliner } from './ui/outliner.js';
import { setupToolbar, setupFooter } from './ui/toolbar.js';
import { setupSidePane } from './ui/sidepane.js';
import { ui, status } from './ui/uistate.js';
import {
  hooks, save, saveDraft, readDraft, openFile, deleteSelection, duplicateShape,
} from './ui/actions.js';

const view = createViewport(document.getElementById('viewport'));
let built = { pickables: [], objects: new Map() };
const tools = setupTools(view, () => built);

// --- keep the 3-D view in sync with the doc -------------------------------------------
let units = null;
function rebuild() {
  const u = store.doc.units?.length;
  if (u !== units) {
    units = u;
    const info = unitInfo(store.doc);
    view.setUnits(info);
    if (ui.snap && !info.snaps.includes(ui.snap)) ui.snap = info.snap;
  }
  // leave sketch mode if its sketch went away (deleted, undone, another file)
  if (ui.sketch && !store.resolved.links[ui.sketch.link]?.sketches[ui.sketch.name]) ui.sketch = null;
  built = buildContent(view, store, ui, {
    editDim: (info, labelEl) => {
      const r = labelEl.getBoundingClientRect();
      tools.sketch.editDim(info, [r.left + r.width / 2, r.top + r.height / 2]);
    },
  });
  tools.attach();
  document.getElementById('refs').hidden = !ui.showRefs;
}

let draftTimer = null;
store.subscribe((why) => {
  rebuild();
  document.title = `${store.dirty ? '• ' : ''}${store.fileName || 'unsaved'} — Prim Assembly Editor`;
  if (why !== 'select' && why !== 'preview') {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 400);
  }
});
ui.subscribe(rebuild);

// --- framing ------------------------------------------------------------------------
function frameSelection() {
  const box = new THREE.Box3();
  const obj = built.objects.get(keyOf(store.selection));
  if (obj) box.setFromObject(obj);
  else box.setFromObject(view.content);
  if (box.isEmpty()) box.set(new THREE.Vector3(-6, -6, 0), new THREE.Vector3(6, 6, 6).multiplyScalar(unitInfo(store.doc).inch));
  const inch = unitInfo(store.doc).inch;
  box.expandByScalar(inch * 0.5);
  view.frame(box);
}

hooks.startTool = tools.startTool;
hooks.frameSelection = frameSelection;
hooks.hover = (ref) => {
  if (JSON.stringify(ref) === JSON.stringify(ui.hoverRef)) return;
  ui.hoverRef = ref; // not ui.set(): hovering must not re-render the panels
  rebuild();
};
hooks.enterSketch = tools.sketch.enter;
hooks.exitSketch = tools.sketch.exit;
hooks.sketchOnPlane = tools.sketch.createOnPlane;

// --- panels -------------------------------------------------------------------------
setupToolbar(document.getElementById('toolbar'));
setupOutliner(document.getElementById('outliner'));
setupInspector(document.getElementById('inspector'));
setupSidePane(document.getElementById('refs'), hooks);
setupFooter(document.getElementById('problems'), document.getElementById('status'));

// --- keyboard -------------------------------------------------------------------------
window.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return;
  if (document.querySelector('dialog[open]')) return;
  const k = e.key.toLowerCase();
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && k === 's') { e.preventDefault(); save(); return; }
  if (ctrl && k === 'z' && !e.shiftKey) { e.preventDefault(); store.undo(); return; }
  if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); store.redo(); return; }
  if (ctrl && k === 'd') {
    e.preventDefault();
    if (store.selection?.type === 'shape') duplicateShape(store.selection.link, store.selection.name);
    return;
  }
  if (ctrl) return;
  if (ui.sketch) { // sketch mode keys
    const sk = { p: 'sk-point', l: 'sk-line', d: 'sk-dim1' }[k];
    if (sk) { tools.startTool(sk); e.preventDefault(); return; }
  }
  switch (k) {
    case 'w': ui.set({ gizmo: 'translate' }); break;
    case 'e': ui.set({ gizmo: 'rotate' }); break;
    case 'r': ui.set({ gizmo: 'scale' }); break;
    case 'a': tools.startTool('align1'); break;
    case 'p': tools.startTool('point'); break;
    case 'b': tools.startTool('band1'); break;
    case 'k': tools.startTool('sketchFace'); break;
    case 'f': frameSelection(); break;
    case 'delete': case 'backspace': deleteSelection(); break;
    case 'escape':
      tools.sketch.closePopup();
      tools.sketch.hidePreview();
      if (ui.tool !== 'select') ui.set({ tool: 'select', toolData: null });
      else if (ui.sketch) tools.sketch.exit();
      else store.select(null);
      break;
    default: return;
  }
  e.preventDefault();
});

window.addEventListener('beforeunload', (e) => {
  if (store.dirty) { saveDraft(); e.preventDefault(); }
});

// --- startup: unsaved draft > last opened file > blank ---------------------------------
async function start() {
  const draft = readDraft();
  let last = null;
  try { last = localStorage.getItem('prim-editor-last'); } catch { /* storage off */ }
  if (draft?.dirty && confirm(`Restore unsaved changes${draft.fileName ? ` to ${draft.fileName}` : ''} from last session?`)) {
    store.load(draft.doc, draft.fileName);
    store.dirty = true;
    store.notify('load');
    status('restored unsaved draft', 'ok');
  } else if (last) {
    try { await openFile(last); } catch { store.notify('load'); }
  } else {
    store.notify('load');
  }
  frameSelection();
}
start();

// handy in the browser console
Object.assign(window, { store, loadYaml, view });
