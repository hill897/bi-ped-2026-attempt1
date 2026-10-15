// Commands shared by the toolbar, keyboard shortcuts, tree and inspector:
// file I/O, adding / deleting things, and joints.

import { store, blankDoc, uniqueName, topNames, dependents, deleteLink } from '../model/doc.js';
import { kindOf } from '../model/resolve.js';
import { refsOf, formatLen, formatAngle } from '../model/expr.js';
import { eulerOf } from '../model/math3.js';
import { loadYaml, dumpYaml } from '../model/yamlio.js';
import { newShapeDef, reframeShape, translateShape } from '../model/ops.js';
import { takenNames, allItemNames } from '../model/sketch.js';
import { defaultMirror, chainOf, applyMirror } from '../model/mirror.js';
import { el, btn, row, selectField } from './widgets.js';
import { tryEdit, status } from './uistate.js';

/** Filled in by main.js once the 3-D view exists. */
export const hooks = {
  startTool: () => {}, frameSelection: () => {}, hover: () => {},
  enterSketch: () => {}, exitSketch: () => {}, sketchOnPlane: () => {},
};

const hasAnyRef = (v) => refsOf(JSON.stringify(v ?? null)).length > 0;

// --- files ------------------------------------------------------------------------
const DRAFT_KEY = 'prim-editor-draft';
let importedName = null;

export function saveDraft() {
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ doc: store.doc, fileName: store.fileName, dirty: store.dirty })); } catch { /* storage off */ }
}

export function readDraft() {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch { return null; }
}

const okToDiscard = () => !store.dirty || confirm('Discard unsaved changes?');

export function newFile() {
  if (!okToDiscard()) return;
  store.load(blankDoc(), null);
  status('New assembly: one link "body" with a free joint. Add prims from the toolbar.', 'ok');
}

export async function openFile(name) {
  const res = await fetch(`/api/file?name=${encodeURIComponent(name)}`);
  if (!res.ok) throw new Error(`${name}: ${await res.text()}`);
  store.load(loadYaml(await res.text()), name);
  try { localStorage.setItem('prim-editor-last', name); } catch { /* storage off */ }
  hooks.frameSelection();
  status(`opened ${name}`, 'ok');
}

async function listFiles() {
  const res = await fetch('/api/files');
  if (!res.ok) throw new Error('file API not available -- start the editor with `npm run dev`');
  return res.json();
}

export async function openDialog() {
  if (!okToDiscard()) return;
  let files;
  try { files = await listFiles(); } catch (e) { return status(e.message, 'err'); }
  const dlg = document.getElementById('dialog');
  dlg.replaceChildren(
    el('h3', { text: 'Open from 00_Build_Files' }),
    el('div', { class: 'files' }, ...files.map((f) => el('div', {
      class: 'item',
      onclick: async () => { dlg.close(); try { await openFile(f.name); } catch (e) { status(e.message, 'err'); } },
    }, el('span', { class: 'ico', text: '📄' }), f.name, el('span', { class: 'tag', text: new Date(f.mtime).toLocaleString() })))),
    files.length ? null : el('div', { class: 'note', text: 'No .yaml files yet.' }),
    el('div', { class: 'buttons' }, btn('Cancel', () => dlg.close())),
  );
  dlg.showModal();
}

/** Read any YAML from disk (e.g. another project). Save writes it into 00_Build_Files. */
export function importFile() {
  if (!okToDiscard()) return;
  const input = document.getElementById('import-file');
  input.value = '';
  input.onchange = async () => {
    const f = input.files[0];
    if (!f) return;
    try {
      store.load(loadYaml(await f.text()), null);
      importedName = f.name;
      store.dirty = true;
      store.notify('load');
      hooks.frameSelection();
      status(`imported ${f.name} -- Save writes a copy into 00_Build_Files`, 'ok');
    } catch (e) {
      status(`${f.name}: ${e.message}`, 'err');
    }
  };
  input.click();
}

async function writeFile(name) {
  const title = name.replace(/\.ya?ml$/, '');
  const res = await fetch(`/api/file?name=${encodeURIComponent(name)}`, { method: 'POST', body: dumpYaml(store.doc, title) });
  if (!res.ok) throw new Error(await res.text());
  store.fileName = name;
  store.dirty = false;
  try { localStorage.setItem('prim-editor-last', name); } catch { /* storage off */ }
  store.notify('saved');
  const errors = store.problems.filter((p) => p.level === 'error').length;
  status(errors ? `saved ${name} -- with ${errors} problem(s) the loader will reject` : `saved ${name}`, errors ? 'err' : 'ok');
}

export async function save() {
  // the template is mostly comments, which the editor doesn't keep -- never overwrite it in place
  if (!store.fileName || /template/i.test(store.fileName)) return saveAs();
  try { await writeFile(store.fileName); } catch (e) { status(`save failed: ${e.message}`, 'err'); }
}

export async function saveAs() {
  const suggested = store.fileName && !/template/i.test(store.fileName) ? store.fileName : importedName || 'assembly.yaml';
  let name = prompt('Save as (in 00_Build_Files):', suggested);
  if (!name) return;
  name = name.trim();
  if (!/\.ya?ml$/.test(name)) name += '.yaml';
  if (/template/i.test(name)) return status('pick another name -- saving would strip the template\'s comments', 'err');
  try {
    const files = await listFiles();
    if (name !== store.fileName && files.some((f) => f.name === name) && !confirm(`${name} exists. Overwrite? (the old one is kept in 01_3d_Editor/.backups)`)) return;
    await writeFile(name);
  } catch (e) {
    status(`save failed: ${e.message}`, 'err');
  }
}

// --- adding things ------------------------------------------------------------------
/** World x just past everything already placed, so a new link doesn't land inside another. */
function clearSpotX() {
  const r = store.resolved;
  let maxX = null;
  for (const [ln, L] of Object.entries(r.links)) {
    for (const s of Object.values(L.shapes)) {
      if (s.error || !s.aabb) continue;
      for (const c of [0, 1]) for (const y of [0, 1]) for (const z of [0, 1]) {
        const p = [s.aabb[c][0], s.aabb[y][1], s.aabb[z][2]];
        const P = r.poses[ln];
        const wx = P.p[0] + P.R[0][0] * p[0] + P.R[0][1] * p[1] + P.R[0][2] * p[2];
        maxX = maxX === null ? wx : Math.max(maxX, wx);
      }
    }
  }
  return maxX === null ? 0 : Math.ceil(maxX + 2);
}

export function addLink() {
  const name = uniqueName('link', [...topNames(store.doc), ...allItemNames(store.doc)]);
  const x = clearSpotX();
  if (tryEdit((d) => {
    d.links ||= {};
    d.links[name] = { shapes: {}, points: {} };
    d.joints ||= {};
    d.joints[uniqueName(`${name}_free`, topNames(d))] = { type: 'free', parent: 'world', child: name };
    d.scene ||= {};
    d.scene.spawn ||= {};
    d.scene.spawn[name] = { at: [x, 0, 0] };
  })) {
    store.select({ type: 'link', name });
    status(`Added link "${name}". New prims go into the selected link.`, 'ok');
  }
}

/** Mirror the selected link and every link jointed below it (a live copy -- see model/mirror.js). */
export function addMirror(source = store.activeLink()) {
  const doc = store.doc;
  if (!source || !doc.links?.[source]) return status('select the first link of the chain to mirror (e.g. the hip)', 'err');
  if (!Object.values(doc.joints || {}).some((j) => j?.child === source)) return status(`"${source}" has no joint -- attach it first`, 'err');
  const name = uniqueName(`${source}_mirror`, Object.keys(doc.mirrors || {}));
  if (tryEdit((d) => { d.mirrors = { ...d.mirrors, [name]: defaultMirror(source) }; })) {
    store.select({ type: 'mirror', name });
    const n = chainOf(store.doc, source).length;
    status(`Mirrored ${n} link${n > 1 ? 's' : ''} across the parent's y = 0 plane -- adjust it in the inspector`, 'ok');
  }
}

/** Turn a mirror into ordinary links / joints you can edit (numbers; the source stays as it is). */
export function applyMirrorUI(name) {
  if (tryEdit((d) => applyMirror(d, store.resolved, name))) {
    status(`Applied ${name}: the copy is now ordinary links`, 'ok');
  }
}

export function addShape(kind) {
  let link = store.activeLink();
  if (!link) { addLink(); link = store.activeLink(); }
  const shapes = store.doc.links[link].shapes || {};
  const name = uniqueName(kind, takenNames(store.doc, link));
  // drop it beside whatever is already in the link, sitting on z = 0 of the link frame
  const env = store.resolved.links[link]?.check.env;
  const at = env ? [Math.ceil(env[1][0] + 1), 0, 0] : [0, 0, 0];
  if (tryEdit((d) => { d.links[link].shapes ||= {}; d.links[link].shapes[name] = newShapeDef(kind, d, at); })) {
    store.select({ type: 'shape', link, name });
  }
}

// --- shapes -------------------------------------------------------------------------
export function deleteShapeUI(link, name) {
  const deps = dependents(store.doc, link, name);
  const pts = Object.entries(store.doc.links[link].points || {}).filter(([, p]) => p?.center_of === name).map(([n]) => n);
  if ((deps.length || pts.length) && !confirm(`${[...deps, ...pts.map((p) => `point ${p}`)].join(', ')} use "${name}" and will break. Delete anyway?`)) return;
  if (tryEdit((d) => { delete d.links[link].shapes[name]; })) store.select({ type: 'link', name: link });
}

export function duplicateShape(link, name) {
  const doc = store.doc, def = doc.links[link].shapes[name], L = store.resolved.links[link], s = L.shapes[name];
  const n = uniqueName(name.replace(/_\d+$/, ''), Object.keys(doc.links[link].shapes));
  let nd = JSON.parse(JSON.stringify(def));
  if (kindOf(def) !== 'mirror' && !s.error) {
    // place the copy right next to the original along +x
    nd = translateShape(def, [s.aabb[1][0] - s.aabb[0][0], 0, 0], L.ref);
  }
  if (tryEdit((d) => { d.links[link].shapes[n] = nd; })) store.select({ type: 'shape', link, name: n });
}

export function mirrorTwin(link, name) {
  const n = uniqueName(`${name}_mirror`, Object.keys(store.doc.links[link].shapes));
  if (tryEdit((d) => { d.links[link].shapes[n] = { mirror: name, plane: { y: 0 } }; })) {
    store.select({ type: 'shape', link, name: n });
    status('Mirror created about y = 0 -- set the plane in the inspector', 'ok');
  }
}

export function moveShapeToLink(from, name, to) {
  const doc = store.doc, r = store.resolved;
  if (from === to) return;
  const deps = dependents(doc, from, name);
  const pts = Object.entries(doc.links[from].points || {}).filter(([, p]) => p?.center_of === name).map(([n]) => n);
  if (deps.length || pts.length) return status(`can't move: ${[...deps, ...pts].join(', ')} in "${from}" use it`, 'err');
  const def = doc.links[from].shapes[name], s = r.links[from].shapes[name];
  if (s.error) return status('fix the shape first', 'err');
  const Pa = r.poses[from], Pb = r.poses[to];
  const same = JSON.stringify(Pa) === JSON.stringify(Pb);
  const plain = same && !hasAnyRef(def) && kindOf(def) !== 'mirror';
  const nd = plain ? def : reframeShape(def, s, Pa, Pb);
  const n = uniqueName(name, Object.keys(doc.links[to].shapes || {}));
  if (tryEdit((d) => {
    delete d.links[from].shapes[name];
    d.links[to].shapes ||= {};
    d.links[to].shapes[n] = nd;
    if (d.links[from].check?.ignore) d.links[from].check.ignore = d.links[from].check.ignore.filter((x) => x !== name);
  })) {
    store.select({ type: 'shape', link: to, name: n });
    if (!plain) status(`moved to "${to}" -- coordinates re-expressed in its frame as plain numbers`, 'ok');
  }
}

export function deleteSelection() {
  const s = store.selection;
  if (!s) return;
  if (s.type === 'shape') return deleteShapeUI(s.link, s.name);
  if (s.type === 'point') {
    if (tryEdit((d) => { delete d.links[s.link].points[s.name]; })) store.select({ type: 'link', name: s.link });
  } else if (s.type === 'link') {
    if (confirm(`Delete link "${s.name}", its shapes, and joints / bands that use it?`) && tryEdit((d) => deleteLink(d, s.name))) store.select(null);
  } else if (s.type === 'joint') {
    if (tryEdit((d) => { delete d.joints[s.name]; })) store.select(null);
  } else if (s.type === 'band') {
    if (tryEdit((d) => { delete d.bands[s.name]; })) store.select(null);
  }
}

// --- joints ---------------------------------------------------------------------------

/** Give `child` a new parent joint, replacing its current one. */
export function attachLink(child, parent, type) {
  const doc = store.doc, r = store.resolved;
  if (parent === child) return status('a link can\'t be its own parent', 'err');
  // refuse loops: the parent must not hang off the child
  const kids = (l) => Object.values(doc.joints || {}).filter((j) => j?.parent === l).map((j) => j.child);
  const sub = new Set(), todo = [child];
  while (todo.length) for (const k of kids(todo.pop())) if (!sub.has(k)) { sub.add(k); todo.push(k); }
  if (sub.has(parent)) return status(`"${parent}" hangs off "${child}" -- that would make a loop`, 'err');
  const suffix = type === 'free' ? 'free' : type === 'fixed' ? 'fixed' : 'joint';
  const jn = uniqueName(`${child}_${suffix}`, topNames(doc).filter((n) => doc.joints?.[n]?.child !== child));
  const P = r.poses[child];
  if (tryEdit((d) => {
    for (const [n, j] of Object.entries(d.joints || {})) if (j?.child === child) delete d.joints[n];
    d.joints ||= {};
    const j = { type, parent: type === 'free' ? 'world' : parent, child };
    if (type === 'revolute' || type === 'prismatic') j.axis = 'y';
    d.joints[jn] = j;
    d.scene ||= {};
    d.scene.spawn ||= {};
    if (type === 'free') { // keep it where it is in the world
      const sp = { at: P.p.map((x) => formatLen(x)) };
      const e = eulerOf(P.R).map(formatAngle);
      if (e.some((x) => x !== 0)) sp.rotate = e;
      d.scene.spawn[child] = sp;
    } else delete d.scene.spawn[child];
  })) {
    store.select({ type: 'joint', name: jn });
    if (type !== 'free') status('Joint added. Pick the anchor points: the child moves so the two anchors coincide.', 'ok');
  }
}

export function newJointDialog() {
  const links = Object.keys(store.doc.links || {});
  if (!links.length) return status('add a link first', 'err');
  const sel = store.activeLink() || links[0];
  const pick = { child: sel, parent: links.find((l) => l !== sel) || 'world', type: 'revolute' };
  const dlg = document.getElementById('dialog');
  dlg.replaceChildren(
    el('h3', { text: 'Connect two links' }),
    row('Child', selectField(links, pick.child, (v) => { pick.child = v; }, 'nj.c')),
    row('Parent', selectField(['world', ...links], pick.parent, (v) => { pick.parent = v; }, 'nj.p')),
    row('Type', selectField(['revolute', 'prismatic', 'fixed', 'ball', 'd6', 'distance', 'free'], pick.type, (v) => { pick.type = v; }, 'nj.t')),
    el('div', { class: 'note', text: 'Replaces the child\'s current joint. Then set the anchors (points) and the axis in the inspector.' }),
    el('div', { class: 'buttons' }, btn('Cancel', () => dlg.close()), btn('Create', () => { dlg.close(); attachLink(pick.child, pick.parent, pick.type); })),
  );
  dlg.showModal();
}
