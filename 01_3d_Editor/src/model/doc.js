// The editor's single source of truth: the assembly doc (a plain object that
// mirrors the YAML), undo/redo, the current selection, and validation.
// Every change goes through `store.edit(fn)`; listeners re-render from scratch.

import { resolveAssembly, kindOf } from './resolve.js';
import { renameRef, renamePath, refsOf, evalExpr } from './expr.js';
import { mirrorOutputs } from './mirror.js';

export const LENGTH_UNITS = ['in', 'mm', 'ft'];          // what the Python loader's TO_M knows
export const FORCE_UNITS = ['N', 'lbf'];
export const JOINT_TYPES = ['free', 'fixed', 'revolute', 'prismatic', 'ball', 'd6', 'distance'];

/** A fresh one-link assembly. */
export function blankDoc() {
  return {
    schema_version: 2,
    units: { length: 'in', angle: 'deg' },
    defaults: { cfg: {} },
    materials: {},
    links: { body: { shapes: {}, points: {} } },
    joints: { body_free: { type: 'free', parent: 'world', child: 'body' } },
    scene: { ground_plane: true, spawn: { body: { at: [0, 0, 0] } } },
  };
}

const clone = (o) => JSON.parse(JSON.stringify(o));

export function uniqueName(base, taken) {
  const set = new Set(taken);
  if (!set.has(base)) return base;
  for (let i = 2; ; i++) if (!set.has(`${base}_${i}`)) return `${base}_${i}`;
}

class Store {
  constructor() {
    this.doc = blankDoc();
    this.fileName = null;      // e.g. "biped.yaml" in 00_Build_Files
    this.dirty = false;
    this.undoStack = [];
    this.redoStack = [];
    this.lastMerge = null;
    this.selection = null;     // {type: 'shape'|'point'|'link'|'joint'|'band'|'scene'|'settings', link?, name?}
    this.preview = {};         // joint name -> preview value (view only)
    this.listeners = new Set();
    this.resolved = resolveAssembly(this.doc);
    this.problems = validate(this.doc, this.resolved);
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  notify(why) {
    this.resolved = resolveAssembly(this.doc, this.preview);
    this.problems = validate(this.doc, this.resolved);
    for (const fn of this.listeners) fn(why);
  }

  /**
   * Change the doc. `merge`: consecutive edits with the same key collapse into one
   * undo step (used while dragging the gizmo or a slider).
   */
  edit(fn, { merge = null } = {}) {
    const before = JSON.stringify(this.doc);
    try {
      fn(this.doc);
    } catch (e) {
      this.doc = JSON.parse(before);
      throw e;
    }
    if (JSON.stringify(this.doc) === before) return;
    if (!(merge && merge === this.lastMerge)) {
      this.undoStack.push(before);
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack = [];
    }
    this.lastMerge = merge;
    this.dirty = true;
    this.fixSelection();
    this.notify('edit');
  }

  /** Break a merge run (call at the end of a drag). */
  endMerge() { this.lastMerge = null; }

  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(JSON.stringify(this.doc));
    this.doc = JSON.parse(this.undoStack.pop());
    this.lastMerge = null;
    this.dirty = true;
    this.fixSelection();
    this.notify('undo');
  }

  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(JSON.stringify(this.doc));
    this.doc = JSON.parse(this.redoStack.pop());
    this.lastMerge = null;
    this.dirty = true;
    this.fixSelection();
    this.notify('redo');
  }

  load(doc, fileName) {
    this.doc = doc;
    this.fileName = fileName;
    this.undoStack = [];
    this.redoStack = [];
    this.preview = {};
    this.dirty = false;
    this.selection = null;
    this.notify('load');
  }

  select(sel) {
    this.selection = sel;
    for (const fn of this.listeners) fn('select');
  }

  setPreview(joint, value) {
    if (value === null) delete this.preview[joint];
    else this.preview[joint] = value;
    this.notify('preview');
  }

  /** Drop the selection if what it points at no longer exists. */
  fixSelection() {
    const s = this.selection, d = this.doc;
    if (!s) return;
    const ok = {
      shape: () => d.links?.[s.link]?.shapes?.[s.name] !== undefined,
      point: () => d.links?.[s.link]?.points?.[s.name] !== undefined,
      sketch: () => d.links?.[s.link]?.sketches?.[s.name] !== undefined,
      skpoint: () => d.links?.[s.link]?.sketches?.[s.sketch]?.points?.[s.name] !== undefined,
      skline: () => d.links?.[s.link]?.sketches?.[s.sketch]?.lines?.[s.name] !== undefined,
      link: () => d.links?.[s.name] !== undefined,
      joint: () => d.joints?.[s.name] !== undefined,
      band: () => d.bands?.[s.name] !== undefined,
      mirror: () => d.mirrors?.[s.name] !== undefined,
    }[s.type];
    if (ok && !ok()) this.selection = null;
  }

  // --- convenience getters ---------------------------------------------------
  get sel() { return this.selection; }
  shapeDef(link, name) { return this.doc.links?.[link]?.shapes?.[name]; }
  /** The link new prims go into: the selected item's link, else the first link. */
  activeLink() {
    const s = this.selection;
    if (s?.link && this.doc.links?.[s.link]) return s.link;
    if (s?.type === 'link' && this.doc.links?.[s.name]) return s.name;
    return Object.keys(this.doc.links || {})[0] ?? null;
  }
}

export const store = new Store();

// --- renames (keep every reference pointing at the right thing) -------------------

/** Rename a key in an object, keeping key order. */
export function renameKey(obj, from, to) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k === from ? to : k] = v;
  for (const k of Object.keys(obj)) delete obj[k];
  Object.assign(obj, out);
}

/** Apply `f` to every leaf string in a value (arrays / maps walked). */
function mapStrings(v, f) {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) v[k] = mapStrings(v[k], f);
    return v;
  }
  return v;
}

/** Rewrite every expression inside one link. */
function mapLinkExprs(L, f) {
  for (const k of ['shapes', 'sketches', 'points', 'check']) if (L[k]) L[k] = mapStrings(L[k], f);
}

/**
 * Every expression in the file, with the link it is evaluated in: f(text, link) -> text.
 * Besides the links themselves, inline joint anchors and inline band points hold refs too.
 */
function mapDocExprs(doc, f) {
  for (const [n, L] of Object.entries(doc.links || {})) mapLinkExprs(L, (s) => f(s, n));
  for (const j of Object.values(doc.joints || {})) {
    if (!j) continue;
    if (Array.isArray(j.anchor_parent)) j.anchor_parent = mapStrings(j.anchor_parent, (s) => f(s, j.parent));
    if (Array.isArray(j.anchor_child)) j.anchor_child = mapStrings(j.anchor_child, (s) => f(s, j.child));
  }
  for (const b of Object.values(doc.bands || {})) {
    for (const e of [b?.a, b?.b]) if (Array.isArray(e?.point)) e.point = mapStrings(e.point, (s) => f(s, e.link));
  }
  for (const m of Object.values(doc.mirrors || {})) if (typeof m?.at === 'string') m.at = f(m.at, mirrorParent(doc, m.source));
}

/** The link a mirror's plane is measured in: the parent of its source (world for a free link). */
export function mirrorParent(doc, source) {
  const j = Object.values(doc.joints || {}).find((jj) => jj?.child === source);
  return !j || j.type === 'free' ? 'world' : j.parent;
}

/**
 * Point every ref to `path` (shape / sketch / sketch item) in `link` at its new last name `to`:
 * "<link>.<path>..." anywhere in the file, and the bare "<path>..." inside `link` itself.
 */
function renameRefsTo(doc, link, path, to) {
  mapDocExprs(doc, (s, ctx) => {
    s = renamePath(s, [link, ...path], to);
    return ctx === link ? renamePath(s, path, to) : s;
  });
}

export function renameShape(doc, link, from, to) {
  const L = doc.links[link];
  renameKey(L.shapes, from, to);
  renameRefsTo(doc, link, [from], to);
  for (const s of Object.values(L.shapes)) if (s?.mirror === from) s.mirror = to;
  for (const p of Object.values(L.points || {})) if (p?.center_of === from) p.center_of = to;
  for (const k of Object.values(L.sketches || {})) if (k?.shape === from) k.shape = to;
  if (L.check?.ignore) L.check.ignore = L.check.ignore.map((n) => (n === from ? to : n));
}

export function renameSketch(doc, link, from, to) {
  const L = doc.links[link];
  renameKey(L.sketches, from, to);
  renameRefsTo(doc, link, [from], to);
  for (const p of Object.values(L.points || {})) {
    if (typeof p?.sketch_point === 'string' && p.sketch_point.split('.')[0] === from) p.sketch_point = `${to}.${p.sketch_point.split('.')[1]}`;
  }
}

/** Rename a point or line inside a sketch (kind = 'points' | 'lines'). */
export function renameSketchItemDoc(doc, link, sketch, kind, from, to) {
  const L = doc.links[link], K = L.sketches[sketch];
  renameKey(K[kind], from, to);
  renameRefsTo(doc, link, [sketch, from], to);
  if (kind === 'points') {
    for (const l of Object.values(K.lines || {})) { if (l?.from === from) l.from = to; if (l?.to === from) l.to = to; }
    for (const p of Object.values(K.points || {})) if (p && !Array.isArray(p) && p.from === from) p.from = to;
    for (const p of Object.values(L.points || {})) if (p?.sketch_point === `${sketch}.${from}`) p.sketch_point = `${sketch}.${to}`;
  } else {
    for (const p of Object.values(K.points || {})) if (p && !Array.isArray(p) && p.line === from) p.line = to;
  }
}

export function renamePoint(doc, link, from, to) {
  renameKey(doc.links[link].points, from, to);
  for (const j of Object.values(doc.joints || {})) {
    if (j.parent === link && j.anchor_parent === from) j.anchor_parent = to;
    if (j.child === link && j.anchor_child === from) j.anchor_child = to;
  }
  for (const b of Object.values(doc.bands || {})) for (const e of [b.a, b.b]) if (e?.link === link && e.point === from) e.point = to;
}

export function renameLink(doc, from, to) {
  renameKey(doc.links, from, to);
  // cross-link refs -- except where a local shape / sketch is also called `from` (local names win)
  mapDocExprs(doc, (s, ctx) => {
    const L = doc.links[ctx];
    return L && (from in (L.shapes || {}) || from in (L.sketches || {})) ? s : renameRef(s, from, to);
  });
  for (const j of Object.values(doc.joints || {})) {
    if (j.parent === from) j.parent = to;
    if (j.child === from) j.child = to;
  }
  for (const b of Object.values(doc.bands || {})) for (const e of [b.a, b.b]) if (e?.link === from) e.link = to;
  if (doc.scene?.spawn?.[from] !== undefined) renameKey(doc.scene.spawn, from, to);
  for (const m of Object.values(doc.mirrors || {})) if (m?.source === from) m.source = to;
}

export function renameMirror(doc, from, to) {
  renameKey(doc.mirrors, from, to);
}

/** Shapes and sketches in `link` that depend on `name` (refs, mirror, sketched-on; transitively). */
export function dependents(doc, link, name) {
  const L = doc.links[link] || {};
  const shapes = L.shapes || {}, sketches = L.sketches || {};
  const direct = (n) => [
    ...Object.keys(shapes).filter((k) => shapes[k]?.mirror === n || refsIn(shapes[k]).includes(n)),
    ...Object.keys(sketches).filter((k) => sketches[k]?.shape === n || refsIn(sketches[k]).includes(n)),
  ];
  const out = new Set(), todo = [name];
  while (todo.length) for (const k of direct(todo.pop())) if (!out.has(k) && k !== name) { out.add(k); todo.push(k); }
  return [...out];
}

function refsIn(v) {
  const out = [];
  mapStrings(clone(v ?? null), (s) => { out.push(...refsOf(s).map((r) => r.shape)); return s; });
  return out;
}

export function deleteShape(doc, link, name) {
  delete doc.links[link].shapes[name];
}

export function deleteLink(doc, name) {
  delete doc.links[name];
  for (const [n, j] of Object.entries(doc.joints || {})) if (j.parent === name || j.child === name) delete doc.joints[n];
  for (const [n, b] of Object.entries(doc.bands || {})) if (b.a?.link === name || b.b?.link === name) delete doc.bands[n];
  if (doc.scene?.spawn) delete doc.scene.spawn[name];
  for (const [n, m] of Object.entries(doc.mirrors || {})) if (m?.source === name) delete doc.mirrors[n];
  if (doc.mirrors && !Object.keys(doc.mirrors).length) delete doc.mirrors;
}

/** Every name used for links / joints / bands (they share one namespace in the spec), mirror copies included. */
export const topNames = (doc) => [...Object.keys(doc.links || {}), ...Object.keys(doc.joints || {}), ...Object.keys(doc.bands || {}), ...mirrorOutputs(doc).map((o) => o.name)];

// --- validation: the loader's hard errors, found before the loader sees them ---------
export function validate(doc, r) {
  const out = [];
  const err = (msg, sel) => out.push({ level: 'error', msg, sel });
  const warn = (msg, sel) => out.push({ level: 'warn', msg, sel });
  const info = (msg, sel) => out.push({ level: 'info', msg, sel });

  if (doc.schema_version !== 2) err('schema_version must be 2', { type: 'settings' });
  if ('articulations' in doc) err('remove the `articulations:` section -- it is derived from the joint graph', { type: 'settings' });
  if (doc.units?.angle !== 'deg') err('units.angle must be deg', { type: 'settings' });
  if (!LENGTH_UNITS.includes(doc.units?.length)) err(`units.length must be one of ${LENGTH_UNITS.join(', ')}`, { type: 'settings' });

  const links = doc.links || {}, joints = doc.joints || {}, bands = doc.bands || {};
  for (const n of Object.keys(links)) if (n in joints) err(`"${n}" is both a link and a joint name`, { type: 'link', name: n });
  // a ref's first name is looked up in its own link first, then among the links: a shape / sketch
  // named after ANOTHER link hides that link from refs written in this one
  for (const [ln, L] of Object.entries(links)) {
    for (const k of [...Object.keys(L?.shapes || {}), ...Object.keys(L?.sketches || {})]) {
      if (k in links && k !== ln) warn(`"${k}" in link "${ln}" has the same name as link "${k}" -- refs from "${ln}" to that link won't work`, { type: 'link', name: ln });
    }
  }
  if (!Object.keys(links).length) warn('no links yet', null);

  let hasEllipsoid = false;
  for (const [ln, L] of Object.entries(r.links)) {
    for (const [sn, s] of Object.entries(L.shapes)) {
      if (s.error) err(`${ln}.${sn}: ${s.error}`, { type: 'shape', link: ln, name: sn });
      if (s.kind === 'mesh') warn(`${ln}.${sn}: mesh shapes are not drawn or bbox-checked by the editor`, { type: 'shape', link: ln, name: sn });
      if (kindOf(links[ln].shapes[sn]) === 'ellipsoid') hasEllipsoid = true;
    }
    for (const [pn, p] of Object.entries(L.points)) if (p.error) err(`${ln} point ${pn}: ${p.error}`, { type: 'point', link: ln, name: pn });
    for (const [kn, K] of Object.entries(L.sketches)) {
      if (K.error) { err(`${ln} sketch ${kn}: ${K.error}`, { type: 'sketch', link: ln, name: kn }); continue; }
      for (const [pn, p] of Object.entries(K.points)) if (p.error) err(`${ln} ${kn}.${pn}: ${p.error}`, { type: 'skpoint', link: ln, sketch: kn, name: pn });
      for (const [n, l] of Object.entries(K.lines)) if (l.error) err(`${ln} ${kn}.${n}: ${l.error}`, { type: 'skline', link: ln, sketch: kn, name: n });
    }
    const c = L.check;
    if (c.error) err(`${ln} check.bbox: ${c.error}`, { type: 'link', name: ln });
    else if (c.ok === false) err(`${ln} check.bbox mismatch -- shapes span ${fmtBox(c.env)}, check says ${fmtBox(c.want)}`, { type: 'link', name: ln });
  }
  if (hasEllipsoid) info('ellipsoids (and sketches) load with 02_Python_Files/m01_assembly_loader.py, not the teeter-totter loader', null);

  // joints
  const childOf = {};
  for (const [jn, j] of Object.entries(joints)) {
    const sel = { type: 'joint', name: jn };
    if (!j || typeof j !== 'object') { err(`joint ${jn} is empty`, sel); continue; }
    if (!JOINT_TYPES.includes(j.type)) err(`joint ${jn}: unknown type "${j.type}"`, sel);
    if (j.parent !== 'world' && !(j.parent in links)) err(`joint ${jn}: parent "${j.parent}" is not a link`, sel);
    if (!(j.child in links)) err(`joint ${jn}: child "${j.child}" is not a link`, sel);
    if (j.parent === j.child) err(`joint ${jn}: parent and child are the same link`, sel);
    if (childOf[j.child]) err(`link "${j.child}" is the child of two joints (${childOf[j.child]}, ${jn})`, sel);
    childOf[j.child] = jn;
    if (j.start !== undefined && !['revolute', 'prismatic'].includes(j.type)) err(`joint ${jn}: \`start\` needs a revolute or prismatic joint`, sel);
    if (r.joints[jn]?.error) err(`joint ${jn}: ${r.joints[jn].error}`, sel);
  }
  const reached = new Set(Object.keys(r.joints).map((jn) => joints[jn]?.child));
  for (const ln of Object.keys(links)) if (!reached.has(ln)) err(`link "${ln}" has no joint path to world`, { type: 'link', name: ln });

  // spawn
  for (const n of Object.keys(doc.scene?.spawn || {})) {
    if (!Object.values(joints).some((j) => j?.child === n && j.type === 'free')) {
      err(`scene.spawn["${n}"]: only free-joint children get a spawn pose`, { type: 'scene' });
    }
  }

  // bands
  if (Object.keys(bands).length && !doc.units?.force) err('bands need units.force (N or lbf)', { type: 'settings' });
  for (const [bn, b] of Object.entries(bands)) {
    const sel = { type: 'band', name: bn };
    if (r.bands[bn]?.error) err(`band ${bn}: ${r.bands[bn].error}`, sel);
    for (const k of ['rest_length', 'stiffness']) {
      if (b?.[k] === undefined) err(`band ${bn}: needs ${k}`, sel);
      else try { evalExpr(b[k]); } catch (e) { err(`band ${bn}.${k}: ${e.message}`, sel); }
    }
  }
  // mirrors: the copy itself, then anything in it that didn't resolve
  const g = r.ghost;
  for (const mn of Object.keys(doc.mirrors || {})) {
    const sel = { type: 'mirror', name: mn };
    if (g?.errors[mn]) { err(`mirror ${mn}: ${g.errors[mn]}`, sel); continue; }
    const names = g?.names[mn];
    if (!names) continue;
    for (const n of Object.values(names.joints)) if (g.joints[n]?.error) err(`mirror ${mn}: joint ${n}: ${g.joints[n].error}`, sel);
    for (const n of Object.values(names.links)) {
      for (const [sn, s] of Object.entries(g.links[n]?.shapes || {})) if (s.error) err(`mirror ${mn}: ${n}.${sn}: ${s.error}`, sel);
    }
    for (const n of Object.values(names.bands)) if (g.bands[n]?.error) err(`mirror ${mn}: band ${n}: ${g.bands[n].error}`, sel);
  }
  return out;
}

const fmtBox = (b) => (b ? `[${b[0].map((x) => +x.toFixed(4)).join(', ')}] .. [${b[1].map((x) => +x.toFixed(4)).join(', ')}]` : 'nothing');
