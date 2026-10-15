// Right-hand panel: edit whatever is selected.

import { store, uniqueName, topNames, renameShape, renamePoint, renameLink, renameKey, renameSketch, renameSketchItemDoc, renameMirror, mirrorParent, dependents, deleteLink, JOINT_TYPES, LENGTH_UNITS, FORCE_UNITS } from '../model/doc.js';
import { kindOf, FACES, BOX_AT } from '../model/resolve.js';
import { linkItemNames, takenNames, allItemNames, toCartesian, dimToLine, lineToPolar } from '../model/sketch.js';
import { showLen, formatLen, formatAngle, refsOf, evalExpr } from '../model/expr.js';
import { eulerOf } from '../model/math3.js';
import {
  convertBoxForm, convertAxisForm, numericDef, reframeShape, translateShape, linkValue, unitInfo,
} from '../model/ops.js';
import { el, row, line, btn, section, textField, exprField, vecField, selectField, checkField, kvField, rerender } from './widgets.js';
import { tryEdit, status, ui } from './uistate.js';
import { hooks, deleteShapeUI, duplicateShape, mirrorTwin, moveShapeToLink, attachLink, addMirror, applyMirrorUI } from './actions.js';
import { linkColor, autoLinkColor } from '../view/meshes.js';

const NAME_OK = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHAPE_CFG_KEYS = ['density', 'mu', 'restitution', 'mu_rolling', 'mu_torsional', 'condim', 'has_shape_collision', 'ke', 'kd', 'kf', 'thickness', 'is_visible', 'collision_group'];
const JOINT_ARG_KEYS = ['limit_lower', 'limit_upper', 'limit_ke', 'limit_kd', 'target_pos', 'target_ke', 'target_kd', 'friction', 'armature', 'collision_filter_parent', 'effort_limit', 'velocity_limit', 'passive_stiffness', 'passive_damping'];
const JOINT_CORE = ['type', 'parent', 'child', 'anchor_parent', 'anchor_child', 'axis', 'child_rotate', 'start'];
const AXES = ['x', 'y', 'z', '-x', '-y', '-z'];

const fmtVec = (v) => `[${v.map(showLen).join(', ')}]`;
const hasAnyRef = (v) => refsOf(JSON.stringify(v ?? null)).length > 0;

function checkName(n, taken, what) {
  if (!NAME_OK.test(n)) { status(`${what} names: letters, digits and _ (not starting with a digit)`, 'err'); return false; }
  if (taken.includes(n)) { status(`"${n}" is already used`, 'err'); return false; }
  return true;
}

/** Ref menu entries "<shape>.<axis>_<face>" for one axis (or all), skipping `self`. */
function refOptions(link, self, axisIndex) {
  const names = Object.keys(store.doc.links[link]?.shapes || {}).filter((n) => n !== self && !dependents(store.doc, link, self ?? '').includes(n));
  const axes = axisIndex === undefined ? ['x', 'y', 'z'] : ['xyz'[axisIndex]];
  return names.flatMap((n) => axes.flatMap((a) => ['min', 'mid', 'max'].map((f) => `${n}.${a}_${f}`)));
}

// --- axis picker (x | -y | [vx, vy, vz]) ----------------------------------------------
function axisField(value, onCommit, key) {
  const isVec = Array.isArray(value);
  const s = selectField([...AXES, ['custom', 'vector…']], isVec ? 'custom' : value ?? 'z', (v) => onCommit(v === 'custom' ? [1, 0, 0] : v), key);
  return isVec ? el('div', {}, s, vecField(value, onCommit, `${key}.v`)) : s;
}

function optionalVec(label, value, onCommit, key, note, opts = {}) {
  if (value === undefined) return row(label, line(btn(`+ add ${label}`, () => onCommit([0, 0, 0]))), note && el('div', { class: 'note', text: note }));
  return row(label, vecField(value, onCommit, key, opts), line(btn('remove', () => onCommit(undefined), { class: 'danger' })));
}

// =====================================================================================
// SHAPE
// =====================================================================================
function shapePanel({ link, name }) {
  const doc = store.doc, def = doc.links[link].shapes[name];
  const L = store.resolved.links[link], s = L.shapes[name];
  const kind = kindOf(def);
  const set = (fn) => tryEdit((d) => fn(d.links[link].shapes[name]));
  const out = [el('div', { class: 'ins-title' }, el('span', { class: 'swatch', style: `background:${linkColor(doc, link)}` }), name, el('span', { class: 'kind', text: kind === 'mirror' ? `mirror of ${def.mirror}` : kind }))];

  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, takenNames(doc, link), 'Shape')) return;
    if (tryEdit((d) => renameShape(d, link, name, n))) store.select({ type: 'shape', link, name: n });
  }, 'name')));
  out.push(row('Link', selectField(Object.keys(doc.links), link, (to) => moveShapeToLink(link, name, to), 'link')));

  if (s.error) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: `⚠ ${s.error}` }));

  const geo = section('Geometry');
  out.push(geo);
  const ref = L.ref;
  const g = def[kind] || {};
  const vec = (label, field) => row(label, vecField(g[field], (v) => set((sd) => { sd[kind][field] = v; }), `g.${field}`, {
    ref, link, refOptions: (i) => refOptions(link, name, i),
    onLink: (i, r) => set((sd) => { sd[kind][field][i] = linkValue(sd[kind][field][i], r, ref); }),
  }));
  const num = (label, field) => row(label, exprField(g[field], (v) => set((sd) => { sd[kind][field] = v; }), `g.${field}`, {
    ref, link, refOptions: refOptions(link, name), onLink: (r) => set((sd) => { sd[kind][field] = linkValue(sd[kind][field], r, ref); }),
  }));
  const needsGood = (fn) => (s.error ? status('fix the shape first', 'err') : fn());

  if (kind === 'box') {
    const form = 'from' in g ? 'from' : BOX_AT.find((k) => k in g) ?? 'center';
    const FORMS = [['from', 'from + to (corners)', 'From'], ['min', 'min + size', 'Min'], ['center', 'center + size', 'Center'],
      ['bottom_center', 'center bottom + size', 'Bottom center'], ['top_center', 'center top + size', 'Top center']];
    geo.append(row('Form', selectField(FORMS.map(([v, text]) => [v, text]), form,
      (f) => needsGood(() => set((sd) => Object.assign(sd, convertBoxForm(sd, s, f)))), 'form')));
    if (form === 'from') geo.append(vec('From', 'from'), vec('To', 'to'));
    else geo.append(vec(FORMS.find(([v]) => v === form)[2], form), vec('Size', 'size'));
    if (form === 'bottom_center' || form === 'top_center') {
      geo.append(el('div', { class: 'note', text: `The center of the box's ${form === 'top_center' ? 'top (+z)' : 'bottom (-z)'} face. Changing the height keeps that face where it is.` }));
    }
  } else if (kind === 'sphere') {
    geo.append(vec('Center', 'center'), num('Diameter', 'diameter'));
  } else if (kind === 'ellipsoid') {
    geo.append(vec('Center', 'center'), vec('Size', 'size'), el('div', { class: 'note', text: 'Size = full diameters along the shape\'s own x, y, z.' }));
  } else if (kind === 'cylinder' || kind === 'capsule') {
    const form = 'from' in g ? 'from' : 'center';
    geo.append(row('Form', selectField([['center', 'center + axis + length'], ['from', 'from + to (end centers)']], form,
      (f) => needsGood(() => set((sd) => Object.assign(sd, convertAxisForm(sd, s, f)))), 'form')));
    if (form === 'from') geo.append(vec('From', 'from'), vec('To', 'to'));
    else geo.append(vec('Center', 'center'), row('Axis', axisField(g.axis ?? 'z', (v) => set((sd) => { sd[kind].axis = v; }), 'g.axis')), num('Length', 'length'));
    geo.append(num('Diameter', 'diameter'));
    if (kind === 'capsule') geo.append(el('div', { class: 'note', text: 'Capsule length is overall, tip to tip.' }));
  } else if (kind === 'mesh') {
    geo.append(row('File', textField(g.file, (v) => set((sd) => { sd.mesh.file = v; }), 'g.file')),
      row('File units', selectField(['mm', 'in', 'm', 'ft'], g.file_units, (v) => set((sd) => { sd.mesh.file_units = v; }), 'g.fu')),
      vec('Center', 'center'),
      el('div', { class: 'note', text: 'Mesh shapes are kept and saved, but not drawn by the editor.' }));
  } else if (kind === 'mirror') {
    const [pAxis, pVal] = Object.entries(def.plane || { y: 0 })[0];
    geo.append(
      row('Source', selectField(Object.keys(doc.links[link].shapes).filter((n) => n !== name), def.mirror, (v) => set((sd) => { sd.mirror = v; }), 'm.src')),
      row('Plane axis', selectField(['x', 'y', 'z'], pAxis, (a) => set((sd) => { sd.plane = { [a]: pVal }; }), 'm.axis')),
      row('Plane at', exprField(pVal, (v) => set((sd) => { sd.plane = { [pAxis]: v }; }), 'm.at', {
        ref, link, refOptions: refOptions(link, name, 'xyz'.indexOf(pAxis)), onLink: (r) => set((sd) => { sd.plane = { [pAxis]: linkValue(pVal, r, ref) }; }),
      })),
      el('div', { class: 'note', text: 'A mirror copies its source across the plane. Move / resize the source; the twin follows.' }),
    );
  }

  if (kind !== 'mirror' && kind !== 'sphere') {
    const lockedBox = kind === 'box' && !('center' in g);
    geo.append(lockedBox && def.rotate === undefined
      ? row('Rotate', el('div', { class: 'note', text: 'Only center + size boxes can rotate -- switch Form, or just use the rotate gizmo (E), which converts it.' }))
      : optionalVec('Rotate', def.rotate, (v) => set((sd) => { if (v === undefined) delete sd.rotate; else sd.rotate = v; }), 'rot',
        kind === 'cylinder' || kind === 'capsule' ? 'Usually not needed: set the axis instead.' : 'Degrees, extrinsic X then Y then Z, about the shape center.', { ref, link }));
  }

  // material / cfg
  const mats = Object.keys(doc.materials || {});
  const phys = section('Physics');
  out.push(phys);
  phys.append(row('Material', selectField([['', '(none)'], ...mats], def.material ?? '', (v) => set((sd) => { if (v) sd.material = v; else delete sd.material; }), 'mat')));
  phys.append(row('Collides', checkField(def.cfg?.has_shape_collision !== false, (on) => set((sd) => {
    sd.cfg ||= {};
    if (on) delete sd.cfg.has_shape_collision; else sd.cfg.has_shape_collision = false;
    if (!Object.keys(sd.cfg).length) delete sd.cfg;
  }), 'collision shape (off = visual only)', 'coll')));
  phys.append(row('cfg', kvField(def.cfg, (o) => set((sd) => { if (Object.keys(o).length) sd.cfg = o; else delete sd.cfg; }), 'cfg', SHAPE_CFG_KEYS)));

  if (!s.error) {
    out.push(section('Resolved (link frame)',
      el('div', { class: 'readout' }, `center ${fmtVec(s.c)}`, el('br'), `min    ${fmtVec(s.aabb[0])}`, el('br'), `max    ${fmtVec(s.aabb[1])}`)));
  }

  const deps = dependents(doc, link, name);
  out.push(section('Actions', el('div', { class: 'actions' },
    btn('Align… (A)', () => hooks.startTool('align1'), { title: 'Click a face of this shape, then a face of another shape' }),
    ['box', 'cylinder'].includes(s.kind) ? btn('Sketch on a face… (K)', () => hooks.startTool('sketchFace'), { title: 'Click a flat face to draw on it' }) : null,
    btn('Duplicate (Ctrl+D)', () => duplicateShape(link, name)),
    btn('Mirror twin', () => mirrorTwin(link, name)),
    btn('Add center point', () => {
      const n = uniqueName(`${name}_center`, Object.keys(doc.links[link].points || {}));
      if (tryEdit((d) => { d.links[link].points ||= {}; d.links[link].points[n] = { center_of: name }; })) store.select({ type: 'point', link, name: n });
    }),
    btn('Freeze to numbers', () => needsGood(() => set((sd) => {
      const nd = numericDef(sd, s);
      for (const k of Object.keys(sd)) delete sd[k];
      Object.assign(sd, nd);
    })), { title: 'Replace refs / mirror with plain numbers (same geometry)' }),
    btn('Delete', () => deleteShapeUI(link, name), { class: 'danger' }),
  ), deps.length ? el('div', { class: 'note', text: `Used by: ${deps.join(', ')}` }) : null));
  return out;
}

// =====================================================================================
// POINT
// =====================================================================================
function pointPanel({ link, name }) {
  const doc = store.doc, p = doc.links[link].points[name], L = store.resolved.links[link], rp = L.points[name];
  const set = (v) => tryEdit((d) => { d.links[link].points[name] = v; });
  const isSketch = p && typeof p === 'object' && 'sketch_point' in p;
  const isCenter = p && typeof p === 'object' && !Array.isArray(p) && !isSketch;
  const out = [el('div', { class: 'ins-title' }, '● ', name, el('span', { class: 'kind', text: `point on ${link}` }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, Object.keys(doc.links[link].points), 'Point')) return;
    if (tryEdit((d) => renamePoint(d, link, name, n))) store.select({ type: 'point', link, name: n });
  }, 'name')));
  const skPts = Object.entries(doc.links[link].sketches || {}).flatMap(([k, K]) => Object.keys(K?.points || {}).map((n) => `${k}.${n}`));
  out.push(row('Kind', selectField([['xyz', 'x, y, z'], ['center', 'center of a shape'], ['sketch', 'a sketch point']], isSketch ? 'sketch' : isCenter ? 'center' : 'xyz', (k) => {
    if (k === 'sketch') { if (!skPts.length) return status('no sketch points in this link yet', 'err'); set({ sketch_point: skPts[0] }); return; }
    if (k === 'center') set({ center_of: Object.keys(doc.links[link].shapes)[0] });
    else set(rp?.p ? rp.p.map(formatLen) : [0, 0, 0]);
  }, 'kind')));
  if (isSketch) {
    out.push(row('Sketch point', selectField(skPts, p.sketch_point, (v) => set({ sketch_point: v }), 'skp')));
  } else if (isCenter) {
    out.push(row('Shape', selectField(Object.keys(doc.links[link].shapes), p.center_of, (v) => set({ center_of: v }), 'co')));
  } else {
    out.push(row('Position', vecField(p, set, 'pos', {
      ref: L.ref, link, refOptions: (i) => refOptions(link, null, i), onLink: (i, r) => { const v = [...p]; v[i] = linkValue(v[i], r, L.ref); set(v); },
    })));
  }
  if (rp?.error) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: rp.error }));
  else {
    const P = store.resolved.poses[link];
    const w = P.p.map((x, i) => x + P.R[i][0] * rp.p[0] + P.R[i][1] * rp.p[1] + P.R[i][2] * rp.p[2]);
    out.push(section('Resolved', el('div', { class: 'readout' }, `link  ${fmtVec(rp.p)}`, el('br'), `world ${fmtVec(w)}`)));
  }
  const users = [
    ...Object.entries(doc.joints || {}).filter(([, j]) => (j.parent === link && j.anchor_parent === name) || (j.child === link && j.anchor_child === name)).map(([n]) => `joint ${n}`),
    ...Object.entries(doc.bands || {}).filter(([, b]) => [b.a, b.b].some((e) => e?.link === link && e.point === name)).map(([n]) => `band ${n}`),
  ];
  out.push(section('Actions', el('div', { class: 'actions' }, btn('Delete', () => {
    if (users.length && !confirm(`${users.join(', ')} use this point. Delete anyway?`)) return;
    if (tryEdit((d) => { delete d.links[link].points[name]; })) store.select({ type: 'link', name: link });
  }, { class: 'danger' })), users.length ? el('div', { class: 'note', text: `Used by: ${users.join(', ')}` }) : null));
  return out;
}

/** Color swatch for a link: dragging in the picker is one undo step; "auto" goes back to the palette. */
function colorPicker(link) {
  const doc = store.doc;
  const own = doc.links[link].color !== undefined;
  const input = el('input', { type: 'color', value: linkColor(doc, link), 'data-key': 'color', title: 'Color of every shape in this link (saved in the file, ignored by the loader)' });
  Object.assign(input.style, { flex: 'none', width: '44px', height: '26px', padding: '1px 2px', border: '1px solid var(--line)', borderRadius: '7px', background: 'var(--input)', cursor: 'pointer' });
  input.addEventListener('input', () => tryEdit((d) => { d.links[link].color = input.value; }, { merge: `color-${link}` }));
  input.addEventListener('change', () => store.endMerge());
  return line(input,
    el('span', { class: 'readout', text: own ? input.value : `auto (${autoLinkColor(doc, link)})` }),
    own ? btn('auto', () => tryEdit((d) => { delete d.links[link].color; }), { title: 'Use the palette color again' }) : null);
}

// =====================================================================================
// LINK
// =====================================================================================
function linkPanel({ name }) {
  const doc = store.doc, d = doc.links[name], L = store.resolved.links[name];
  const setL = (fn) => tryEdit((dd) => fn(dd.links[name]));
  const out = [el('div', { class: 'ins-title' }, el('span', { class: 'swatch', style: `background:${linkColor(doc, name)}` }), name, el('span', { class: 'kind', text: 'link' }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, [...topNames(doc), ...allItemNames(doc)], 'Link')) return;
    if (tryEdit((dd) => renameLink(dd, name, n))) store.select({ type: 'link', name: n });
  }, 'name')));
  out.push(row('Source', textField(d.source ?? '', (v) => setL((l) => { if (v.trim()) l.source = v; else delete l.source; }), 'src', 'drawing name / notes')));
  out.push(row('Color', colorPicker(name)));
  out.push(el('div', { class: 'note', text: `${Object.keys(d.shapes || {}).length} shapes, ${Object.keys(d.points || {}).length} points. New prims from the toolbar go into the selected link.` }));

  // joint to parent
  const parentJoint = Object.entries(doc.joints || {}).find(([, j]) => j?.child === name);
  const js = section('Joint to parent');
  out.push(js);
  if (parentJoint) {
    const [jn, j] = parentJoint;
    js.append(line(btn(`${jn}: ${j.type} from ${j.parent}`, () => store.select({ type: 'joint', name: jn }))));
  } else js.append(el('div', { class: 'note', style: 'color:var(--err)', text: 'No joint -- the loader needs every link connected to world.' }));
  const attach = { parent: 'world', type: 'revolute' };
  const others = ['world', ...Object.keys(doc.links).filter((n) => n !== name)];
  attach.parent = others.find((o) => o !== 'world') || 'world';
  js.append(row('Attach to', line(
    selectField(others, attach.parent, (v) => { attach.parent = v; }, 'att.p'),
    selectField(JOINT_TYPES, attach.type, (v) => { attach.type = v; }, 'att.t'),
    btn('Attach', () => attachLink(name, attach.parent, attach.type)),
  ), el('div', { class: 'note', text: 'Replaces the current parent joint.' })));

  // spawn for free links
  if (parentJoint?.[1].type === 'free') {
    const sp = doc.scene?.spawn?.[name] || {};
    const setSp = (k, v) => tryEdit((dd) => {
      dd.scene ||= {};
      dd.scene.spawn ||= {};
      const e = { ...(dd.scene.spawn[name] || {}) };
      if (v === undefined) delete e[k]; else e[k] = v;
      dd.scene.spawn[name] = e;
    });
    out.push(section('Spawn (world)',
      row('At', vecField(sp.at || [0, 0, 0], (v) => setSp('at', v), 'sp.at')),
      optionalVec('Rotate', sp.rotate, (v) => setSp('rotate', v), 'sp.rot'),
      el('div', { class: 'note', text: 'Free link: drag it with the gizmo (W / E) to move its spawn pose.' })));
  }

  // check.bbox
  const chk = section(['Check (bbox)', L.check.want ? el('span', { class: `badge ${L.check.ok ? 'ok' : 'err'}`, text: L.check.ok ? 'matches' : 'MISMATCH' }) : null]);
  out.push(chk);
  if (L.check.env) chk.append(el('div', { class: 'readout' }, `shapes span ${fmtVec(L.check.env[0])}`, el('br'), `         .. ${fmtVec(L.check.env[1])}`));
  if (!d.check) {
    chk.append(el('div', { class: 'note', text: 'Type the drawing\'s overall size here and the loader proves no offset was fat-fingered.' }),
      line(btn('+ add check from current envelope', () => L.check.env && setL((l) => { l.check = { bbox: { from: L.check.env[0].map(formatLen), to: L.check.env[1].map(formatLen) } }; }))));
  } else {
    const bb = d.check.bbox || {};
    chk.append(
      row('From', vecField(bb.from, (v) => setL((l) => { l.check.bbox.from = v; }), 'chk.from', { ref: L.ref, link: name })),
      row('To', vecField(bb.to, (v) => setL((l) => { l.check.bbox.to = v; }), 'chk.to', { ref: L.ref, link: name })),
      row('Ignore', el('div', { class: 'checks' }, ...Object.keys(d.shapes || {}).map((sn) => checkField((d.check.ignore || []).includes(sn), (on) => setL((l) => {
        const ig = new Set(l.check.ignore || []);
        if (on) ig.add(sn); else ig.delete(sn);
        if (ig.size) l.check.ignore = [...ig]; else delete l.check.ignore;
      }), sn, `ig.${sn}`)))),
      row('Tolerance', exprField(d.check.tol, (v) => setL((l) => { if (v === undefined) delete l.check.tol; else l.check.tol = v; }), 'chk.tol', { allowEmpty: true, placeholder: '1e-6 (default)' })),
      line(btn('Set to current envelope', () => L.check.env && setL((l) => { l.check.bbox = { from: L.check.env[0].map(formatLen), to: L.check.env[1].map(formatLen) }; })),
        btn('Remove check', () => setL((l) => { delete l.check; }), { class: 'danger' })),
    );
  }

  if (parentJoint) {
    js.append(el('div', { class: 'note legend' }, 'In the view: ',
      el('i', { class: 'lg po' }), ' parent origin  ', el('i', { class: 'lg co' }), ' this link\'s origin  ',
      el('i', { class: 'lg ap' }), ' anchor_parent  ', el('i', { class: 'lg ac' }), ' anchor_child. The anchors meet at the joint.'));
  }

  out.push(section('Actions', el('div', { class: 'actions' },
    btn('Frame (F)', () => hooks.frameSelection()),
    parentJoint ? btn('Mirror chain…', () => addMirror(name), { title: 'A live grey mirror image of this link and every link jointed below it (e.g. the other leg)' }) : null,
    btn('Sketch on XY', () => hooks.sketchOnPlane(name, 'xy')),
    btn('Sketch on XZ', () => hooks.sketchOnPlane(name, 'xz')),
    btn('Sketch on YZ', () => hooks.sketchOnPlane(name, 'yz')),
    btn('Delete link', () => {
      if (!confirm(`Delete link "${name}", its shapes, and joints / bands that use it?`)) return;
      if (tryEdit((dd) => deleteLink(dd, name))) store.select(null);
    }, { class: 'danger' }))));
  return out;
}

// =====================================================================================
// MIRROR (a live mirror image of a chain of links)
// =====================================================================================
function mirrorPanel({ name }) {
  const doc = store.doc, m = doc.mirrors[name] || {}, g = store.resolved.ghost;
  const set = (fn) => tryEdit((d) => fn(d.mirrors[name]));
  const parent = mirrorParent(doc, m.source);
  const P = parent === 'world' ? null : store.resolved.links[parent];
  const out = [el('div', { class: 'ins-title' }, '⇋ ', name, el('span', { class: 'kind', text: 'mirror' }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, Object.keys(doc.mirrors), 'Mirror')) return;
    if (tryEdit((d) => renameMirror(d, name, n))) store.select({ type: 'mirror', name: n });
  }, 'name')));
  const sources = Object.keys(doc.links).filter((ln) => Object.values(doc.joints || {}).some((j) => j?.child === ln));
  out.push(row('Source', selectField(sources, m.source, (v) => set((mm) => { mm.source = v; }), 'm.src'),
    el('div', { class: 'note', text: 'This link and every link jointed below it.' })));
  if (g?.errors[name]) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: `⚠ ${g.errors[name]}` }));

  const i = Math.max(0, 'xyz'.indexOf(m.plane));
  out.push(section('Mirror plane',
    row('Flip', selectField([['x', 'x  (across the yz plane)'], ['y', 'y  (across the xz plane)'], ['z', 'z  (across the xy plane)']], m.plane, (v) => set((mm) => { mm.plane = v; }), 'm.plane')),
    row('At', exprField(m.at ?? 0, (v) => set((mm) => { if (v === undefined) delete mm.at; else mm.at = v; }), 'm.at', {
      label: 'xyz'[i], allowEmpty: true, placeholder: '0',
      ...(P ? { ref: P.ref, link: parent, refOptions: refOptions(parent, null, i), onLink: (r) => set((mm) => { mm.at = linkValue(mm.at ?? 0, r, P.ref); }) } : {}),
    })),
    el('div', { class: 'note', text: `${'xyz'[i]} = this value in ${parent === 'world' ? 'the world' : `${parent}'s frame`} (the source's parent). For a biped: the torso's middle, e.g. ${parent === 'world' ? '0' : `"${Object.keys(doc.links[parent]?.shapes || {})[0] ?? 'torso'}.${'xyz'[i]}_mid"`}.` })));

  // rename pairs, applied in order
  const pairs = Object.entries(m.rename || {});
  const setPairs = (ps) => set((mm) => {
    const o = Object.fromEntries(ps.filter(([a]) => a));
    if (Object.keys(o).length) mm.rename = o; else delete mm.rename;
  });
  const names = section('Names',
    el('div', { class: 'note', text: 'Each "find → replace" is applied to every name in the copy. A link or joint whose name doesn\'t change gets "_copy" added.' }),
    ...pairs.map(([a, b], k) => el('div', { class: 'rn-pair' },
      textField(a, (v) => setPairs(pairs.map((p, kk) => (kk === k ? [v.trim(), p[1]] : p))), `rn.${k}.a`),
      el('span', { text: '→' }),
      textField(String(b ?? ''), (v) => setPairs(pairs.map((p, kk) => (kk === k ? [p[0], v.trim()] : p))), `rn.${k}.b`),
      btn('✕', () => setPairs(pairs.filter((_, kk) => kk !== k)), { class: 'danger', title: 'remove' }))),
    line(btn('+ find → replace', () => setPairs([...pairs, [`find${pairs.length || ''}`, 'replace']]))));
  out.push(names);

  const ex = g?.names[name];
  if (ex) {
    out.push(section('Makes (grey in the view)', el('div', { class: 'readout' },
      ...Object.entries(ex.links).flatMap(([a, b]) => [`${a} → ${b}`, el('br')]),
      ...Object.entries(ex.joints).flatMap(([a, b]) => [`${a} → ${b}`, el('br')]),
      ...Object.entries(ex.bands).flatMap(([a, b]) => [`${a} → ${b}`, el('br')])),
    el('div', { class: 'note', text: 'The copy follows the source live, and the Python loader builds it too -- nothing is duplicated in the file. Its joints move with the source\'s preview, mirror-image.' })));
  }
  out.push(section('Actions', el('div', { class: 'actions' },
    btn('Frame (F)', () => hooks.frameSelection()),
    btn('Apply (make real links)', () => {
      if (!confirm(`Turn "${name}" into ordinary links and joints? They stop following ${m.source} (undo with Ctrl+Z).`)) return;
      applyMirrorUI(name);
    }, { title: 'Write the copy into the file as normal links / shapes / joints (numbers), so you can edit it separately' }),
    btn('Delete mirror', () => { if (tryEdit((d) => { delete d.mirrors[name]; if (!Object.keys(d.mirrors).length) delete d.mirrors; })) store.select(null); }, { class: 'danger' }))));
  return out;
}

// =====================================================================================
// JOINT
// =====================================================================================
function anchorField(link, value, onCommit, key) {
  if (link === 'world' || !store.doc.links[link]) {
    return vecField(value ?? [0, 0, 0], onCommit, key);
  }
  const pts = Object.keys(store.doc.links[link].points || {});
  const mode = value === undefined ? '' : typeof value === 'string' ? value : '#inline';
  const s = selectField([['', '(link origin)'], ...pts.map((p) => [p, `● ${p}`]), ['#inline', 'x, y, z…']], mode, (v) => {
    if (v === '') onCommit(undefined);
    else if (v === '#inline') onCommit([0, 0, 0]);
    else onCommit(v);
  }, key);
  if (mode === '#inline') return el('div', {}, s, vecField(value, onCommit, `${key}.v`, { ref: store.resolved.links[link].ref, link }));
  return s;
}

function jointPanel({ name }) {
  const doc = store.doc, j = doc.joints[name], rj = store.resolved.joints[name] || {};
  const set = (k, v) => tryEdit((d) => { if (v === undefined) delete d.joints[name][k]; else d.joints[name][k] = v; });
  const links = Object.keys(doc.links);
  const out = [el('div', { class: 'ins-title' }, '◆ ', name, el('span', { class: 'kind', text: `${j.type} joint` }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, topNames(doc), 'Joint')) return;
    if (tryEdit((d) => renameKey(d.joints, name, n))) store.select({ type: 'joint', name: n });
  }, 'name')));
  out.push(row('Type', selectField(JOINT_TYPES, j.type, (t) => {
    if (t === 'free' || j.type === 'free') return attachLink(j.child, j.parent, t);
    set('type', t);
  }, 'type')));
  out.push(row('Parent', selectField(['world', ...links.filter((l) => l !== j.child)], j.parent, (v) => set('parent', v), 'parent')));
  out.push(row('Child', selectField(links, j.child, (v) => set('child', v), 'child')));
  if (rj.error) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: `⚠ ${rj.error}` }));

  if (j.type !== 'free') {
    const a = section('Anchors');
    out.push(a);
    a.append(
      row('On parent', anchorField(j.parent, j.anchor_parent, (v) => set('anchor_parent', v), 'ap')),
      row('On child', anchorField(j.child, j.anchor_child, (v) => set('anchor_child', v), 'ac')),
      el('div', { class: 'note', text: 'At joint value 0 the two anchors coincide. Add points to a link with P.' }),
    );
    if (['revolute', 'prismatic', 'd6'].includes(j.type) || j.axis !== undefined) {
      a.append(row('Axis', axisField(j.axis ?? 'y', (v) => set('axis', v), 'axis'), el('div', { class: 'note', text: 'In the parent link\'s frame.' })));
    }
    a.append(optionalVec('Child rotate', j.child_rotate, (v) => set('child_rotate', v), 'crot', 'Child frame orientation at joint value 0. Omit if the part is drawn the way it mounts.'));
    if (j.type === 'revolute' || j.type === 'prismatic') {
      const unitLbl = j.type === 'revolute' ? 'deg' : doc.units?.length;
      a.append(row(`Start (${unitLbl})`, exprField(j.start, (v) => set('start', v), 'start', { allowEmpty: true, placeholder: '0' })));
      // preview slider (view only)
      let lo, hi;
      const dj = doc.defaults?.joint || {};
      try { lo = evalExpr(j.limit_lower ?? dj.limit_lower); hi = evalExpr(j.limit_upper ?? dj.limit_upper); } catch { lo = undefined; }
      if (lo === undefined || !(hi > lo)) {
        const span = j.type === 'revolute' ? 180 : unitInfo(doc).inch * 12;
        lo = -span; hi = span;
      }
      let cur = store.preview[name];
      if (cur === undefined) { try { cur = evalExpr(j.start ?? 0); } catch { cur = 0; } }
      const readout = el('span', { class: 'readout', text: (+cur).toFixed(2) });
      const range = el('input', { type: 'range', min: lo, max: hi, step: (hi - lo) / 400, value: cur, 'data-key': 'preview' });
      range.addEventListener('input', () => { readout.textContent = (+range.value).toFixed(2); store.setPreview(name, +range.value); });
      // the panel isn't rebuilt for preview changes (that would fight a drag): a reset (here or the
      // footer's "previewing ✕") moves the slider back to the start value through this
      range.sync = () => {
        if (store.preview[name] !== undefined) return;
        let start = 0;
        try { start = evalExpr(j.start ?? 0); } catch { /* bad start: 0 */ }
        range.value = start;
        readout.textContent = (+start).toFixed(2);
      };
      out.push(section(['Preview (not saved)', btn('reset', () => store.setPreview(name, null))],
        el('div', { class: 'slider' }, range, readout),
        line(btn('Use as start', () => set('start', formatLen(+range.value))))));
    }
  }

  const extra = Object.fromEntries(Object.entries(j).filter(([k]) => !JOINT_CORE.includes(k)));
  if (j.type !== 'free') {
    out.push(section('Newton arguments', kvField(extra, (o) => tryEdit((d) => {
      const jj = d.joints[name];
      for (const k of Object.keys(jj)) if (!JOINT_CORE.includes(k)) delete jj[k];
      Object.assign(jj, o);
    }), 'args', JOINT_ARG_KEYS),
    el('div', { class: 'note', text: 'Passed to add_joint_*: limits in deg (revolute) or length (prismatic). Write 10000.0, not 1.0e4. Unset keys come from Settings → Default joint args.' })));
  }
  out.push(section('Actions', el('div', { class: 'actions' },
    btn(`Select ${j.child}`, () => store.select({ type: 'link', name: j.child })),
    btn('Delete joint', () => { if (tryEdit((d) => { delete d.joints[name]; })) store.select(null); }, { class: 'danger' }))));
  return out;
}

// =====================================================================================
// BAND
// =====================================================================================
function bandPanel({ name }) {
  const doc = store.doc, b = doc.bands[name], rb = store.resolved.bands[name] || {};
  const set = (fn) => tryEdit((d) => fn(d.bands[name]));
  const links = ['world', ...Object.keys(doc.links)];
  const end = (k) => {
    const e = b[k] || {};
    const pts = Object.keys(doc.links[e.link]?.points || {});
    return row(`End ${k}`, line(
      selectField(links, e.link, (v) => set((bb) => { bb[k] = { link: v, point: Object.keys(doc.links[v]?.points || {})[0] ?? [0, 0, 0] }; }), `${k}.l`),
      typeof e.point === 'string' || e.point === undefined
        ? selectField(pts, e.point, (v) => set((bb) => { bb[k].point = v; }), `${k}.p`)
        : el('span', { class: 'note', text: JSON.stringify(e.point) }),
    ));
  };
  const out = [el('div', { class: 'ins-title' }, '〰 ', name, el('span', { class: 'kind', text: 'band' }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, topNames(doc), 'Band')) return;
    if (tryEdit((d) => renameKey(d.bands, name, n))) store.select({ type: 'band', name: n });
  }, 'name')));
  out.push(end('a'), end('b'));
  const L = doc.units?.length, F = doc.units?.force || '(set units.force)';
  for (const [k, label] of [['rest_length', `Rest (${L})`], ['stiffness', `Stiffness (${F}/${L})`], ['damping', 'Damping']]) {
    out.push(row(label, exprField(b[k], (v) => set((bb) => { if (v === undefined) delete bb[k]; else bb[k] = v; }), k, { allowEmpty: k === 'damping', placeholder: k === 'damping' ? 'optional' : '' })));
  }
  if (rb.error) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: rb.error }));
  else {
    out.push(section('Current', el('div', { class: 'readout' }, `length ${showLen(rb.length)}  rest ${showLen(rb.rest)}  → ${rb.length > rb.rest ? 'stretched (pulling)' : 'slack'}`),
      line(btn('Rest = current length', () => set((bb) => { bb.rest_length = formatLen(Math.round(rb.length / ui.snap) * ui.snap); })))));
  }
  out.push(section('Actions', el('div', { class: 'actions' }, btn('Delete band', () => { if (tryEdit((d) => { delete d.bands[name]; })) store.select(null); }, { class: 'danger' }))));
  return out;
}

// =====================================================================================
// SCENE + SETTINGS
// =====================================================================================
function scenePanel() {
  const doc = store.doc;
  const out = [el('div', { class: 'ins-title' }, '🌐 Scene')];
  out.push(row('Ground', checkField(doc.scene?.ground_plane !== false, (on) => tryEdit((d) => { d.scene ||= {}; d.scene.ground_plane = on; }), 'ground plane', 'gp')));
  const free = Object.values(doc.joints || {}).filter((j) => j?.type === 'free').map((j) => j.child);
  out.push(section('Spawn poses (free links)', ...free.map((l) => row(l, line(btn('edit', () => store.select({ type: 'link', name: l }))),
    el('div', { class: 'readout', text: `at ${JSON.stringify(doc.scene?.spawn?.[l]?.at ?? [0, 0, 0])}` })))));
  return out;
}

function settingsPanel() {
  const doc = store.doc;
  const setU = (k, v) => tryEdit((d) => { d.units ||= {}; if (v) d.units[k] = v; else delete d.units[k]; });
  const out = [el('div', { class: 'ins-title' }, '⚙ Assembly settings')];
  out.push(section('Units',
    row('Length', selectField(LENGTH_UNITS, doc.units?.length, (v) => setU('length', v), 'u.len')),
    row('Angle', el('span', { class: 'readout', text: 'deg (the only option)' })),
    row('Force', selectField([['', '(none)'], ...FORCE_UNITS], doc.units?.force ?? '', (v) => setU('force', v), 'u.f')),
    el('div', { class: 'note', text: 'Changing length units relabels the numbers -- it does not convert them.' })));
  out.push(section('Default shape cfg', kvField(doc.defaults?.cfg, (o) => tryEdit((d) => { d.defaults ||= {}; d.defaults.cfg = o; }), 'dcfg', SHAPE_CFG_KEYS)));
  out.push(section('Default joint args', kvField(doc.defaults?.joint, (o) => tryEdit((d) => {
    d.defaults ||= {};
    if (Object.keys(o).length) d.defaults.joint = o; else delete d.defaults.joint;
  }), 'djoint', JOINT_ARG_KEYS),
  el('div', { class: 'note', text: 'Used by every revolute / prismatic joint that does not set the key itself (motor gains, passive springs, ...).' })));
  const ms = section(['Materials', btn('+ material', () => tryEdit((d) => { d.materials ||= {}; d.materials[uniqueName('material', Object.keys(d.materials))] = { mu: 0.5 }; }))]);
  out.push(ms);
  for (const [m, cfg] of Object.entries(doc.materials || {})) {
    ms.append(row(m, textField(m, (n) => {
      n = n.trim();
      if (!checkName(n, Object.keys(doc.materials), 'Material')) return;
      tryEdit((d) => {
        renameKey(d.materials, m, n);
        for (const L of Object.values(d.links || {})) for (const s of Object.values(L.shapes || {})) if (s?.material === m) s.material = n;
      });
    }, `mat.${m}.n`), kvField(cfg, (o) => tryEdit((d) => { d.materials[m] = o; }), `mat.${m}`, SHAPE_CFG_KEYS),
    line(btn('delete', () => tryEdit((d) => { delete d.materials[m]; }), { class: 'danger' }))));
  }
  return out;
}

function emptyPanel() {
  const n = Object.keys(store.doc.links || {}).length;
  return [el('div', { class: 'empty' },
    el('div', { class: 'hello' }, 'Let\'s build something ', el('span', { text: '✦' })),
    el('div', { text: `${n} link${n === 1 ? '' : 's'} so far. Click a shape, or pick something in the tree.` }),
    el('div', { class: 'keys' },
      el('kbd', { text: 'W / E / R' }), 'move / rotate / size gizmo',
      el('kbd', { text: 'A' }), 'align a face to another shape (refs)',
      el('kbd', { text: 'K' }), 'sketch on a face (then P / L / D, Esc = done)',
      el('kbd', { text: 'P' }), 'add a point (click a surface)',
      el('kbd', { text: 'B' }), 'add a band (click two points)',
      el('kbd', { text: 'F' }), 'frame selection (or everything)',
      el('kbd', { text: 'Ctrl+D' }), 'duplicate shape',
      el('kbd', { text: 'Del' }), 'delete',
      el('kbd', { text: 'Ctrl+Z / Y' }), 'undo / redo',
      el('kbd', { text: 'Ctrl+S' }), 'save',
      el('kbd', { text: 'Esc' }), 'cancel tool / deselect',
      el('kbd', { text: 'Mouse' }), 'left orbit · right / middle pan · wheel zoom',
    ))];
}

// =====================================================================================
// SKETCHES
// =====================================================================================
const dirName = (v) => {
  const i = [0, 1, 2].reduce((b, k) => (Math.abs(v[k]) > Math.abs(v[b]) ? k : b), 0);
  return Math.abs(Math.abs(v[i]) - 1) < 1e-6 ? `${v[i] < 0 ? '-' : '+'}${'xyz'[i]}` : `[${v.map((x) => +x.toFixed(3)).join(', ')}]`;
};

function sketchPanel({ link, name }) {
  const doc = store.doc, def = doc.links[link].sketches[name], L = store.resolved.links[link], K = L.sketches[name] || {};
  const set = (fn) => tryEdit((d) => fn(d.links[link].sketches[name]));
  const editing = ui.sketch?.link === link && ui.sketch.name === name;
  const out = [el('div', { class: 'ins-title' }, '✎ ', name, el('span', { class: 'kind', text: `sketch in ${link}` }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, takenNames(doc, link), 'Sketch')) return;
    if (tryEdit((d) => renameSketch(d, link, name, n))) {
      if (editing) ui.set({ sketch: { link, name: n } });
      store.select({ type: 'sketch', link, name: n });
    }
  }, 'name')));
  if (K.error) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: `⚠ ${K.error}` }));

  const onFace = def.shape !== undefined;
  const placement = section('Drawn on');
  out.push(placement);
  placement.append(row('On', selectField([['face', 'a shape face'], ['plane', 'a link plane']], onFace ? 'face' : 'plane', (v) => set((k) => {
    for (const key of ['shape', 'face', 'plane', 'at']) delete k[key];
    if (v === 'face') { k.shape = Object.keys(doc.links[link].shapes)[0]; k.face = '+z'; } else { k.plane = 'xy'; k.at = 0; }
  }), 'on')));
  if (onFace) {
    const flat = Object.entries(doc.links[link].shapes).filter(([, sd]) => ['box', 'cylinder', 'mirror'].includes(kindOf(sd))).map(([n]) => n);
    placement.append(
      row('Shape', selectField(flat, def.shape, (v) => set((k) => { k.shape = v; }), 'k.shape')),
      row('Face', selectField(FACES, def.face, (v) => set((k) => { k.face = v; }), 'k.face')),
    );
  } else {
    placement.append(
      row('Plane', selectField([['xy', 'XY'], ['xz', 'XZ'], ['yz', 'YZ']], def.plane, (v) => set((k) => { k.plane = v; }), 'k.plane')),
      row('At', exprField(def.at ?? 0, (v) => set((k) => { k.at = v ?? 0; }), 'k.at', { ref: L.ref, link, placeholder: '0' }),
        el('div', { class: 'note', text: `${{ xy: 'z', xz: 'y', yz: 'x' }[def.plane]} of the plane, in the link frame` })),
    );
  }
  if (!K.error && K.U) {
    placement.append(el('div', { class: 'note', text: `u → link ${dirName(K.U)},  v ↑ link ${dirName(K.V)}${K.ext ? `,  face ${showLen(K.ext.u[1] - K.ext.u[0])} × ${showLen(K.ext.v[1] - K.ext.v[0])}` : ''}` }));
  }

  out.push(section(editing ? 'Editing' : 'Edit', el('div', { class: 'actions' },
    editing
      ? [btn('Point (P)', () => hooks.startTool('sk-point')), btn('Line (L)', () => hooks.startTool('sk-line')), btn('Dimension (D)', () => hooks.startTool('sk-dim1')), btn('Finish (Esc)', () => hooks.exitSketch())]
      : [btn('Edit sketch', () => hooks.enterSketch(link, name))],
  )));

  const items = section('Contents');
  out.push(items);
  for (const [pn, P] of Object.entries(K.points || {})) {
    items.append(el('div', { class: 'item', onclick: () => store.select({ type: 'skpoint', link, sketch: name, name: pn }) },
      el('span', { class: 'ico', text: '·' }), pn, el('span', { class: 'tag', text: P.error ? '⚠' : `u ${showLen(P.u)}  v ${showLen(P.v)}` })));
  }
  for (const [n, l] of Object.entries(K.lines || {})) {
    items.append(el('div', { class: 'item', onclick: () => store.select({ type: 'skline', link, sketch: name, name: n }) },
      el('span', { class: 'ico', text: '╱' }), n, el('span', { class: 'tag', text: l.error ? '⚠' : `${showLen(l.length)} @ ${showLen(l.angle)}°` })));
  }
  if (!Object.keys(def.points || {}).length) items.append(el('div', { class: 'note', text: 'Empty. Edit the sketch, then P to place points, L for lines, D to dimension them.' }));

  const deps = dependents(doc, link, name);
  out.push(section('Actions', el('div', { class: 'actions' },
    btn('Delete sketch', () => {
      if (deps.length && !confirm(`${deps.join(', ')} use this sketch and will break. Delete anyway?`)) return;
      if (editing) hooks.exitSketch();
      if (tryEdit((d) => { delete d.links[link].sketches[name]; })) store.select({ type: 'link', name: link });
    }, { class: 'danger' })), deps.length ? el('div', { class: 'note', text: `Used by: ${deps.join(', ')}` }) : null));
  return out;
}

function skpointPanel({ link, sketch, name }) {
  const doc = store.doc, Kd = doc.links[link].sketches[sketch], def = Kd.points[name];
  const L = store.resolved.links[link], K = L.sketches[sketch] || { points: {}, lines: {} }, P = K.points[name] || {};
  const set = (v) => tryEdit((d) => { d.links[link].sketches[sketch].points[name] = v; });
  const form = Array.isArray(def) ? 'uv' : def?.from !== undefined ? 'polar' : 'line';
  const others = Object.keys(Kd.points).filter((n) => n !== name);
  const out = [el('div', { class: 'ins-title' }, '· ', name, el('span', { class: 'kind', text: `point in sketch ${sketch}` }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, [...Object.keys(Kd.points), ...Object.keys(Kd.lines || {})], 'Point')) return;
    if (tryEdit((d) => renameSketchItemDoc(d, link, sketch, 'points', name, n))) store.select({ type: 'skpoint', link, sketch, name: n });
  }, 'name')));
  out.push(row('Placed by', selectField([['uv', 'u, v'], ['polar', 'angle + distance from a point'], ['line', 'along a line + offset']], form, (f) => {
    if (P.error) return status('fix the point first', 'err');
    if (f === 'uv') set(toCartesian(P.u, P.v));
    else if (f === 'polar') {
      const a = others.find((n) => !K.points[n]?.error);
      if (!a) return status('needs another point to measure from', 'err');
      const A = K.points[a];
      set({ from: a, angle: formatAngle(Math.atan2(P.v - A.v, P.u - A.u) * 180 / Math.PI), dist: formatLen(Math.hypot(P.u - A.u, P.v - A.v)) });
    } else {
      const ln = Object.keys(K.lines).find((n) => !K.lines[n].error && Kd.lines[n].from !== name && Kd.lines[n].to !== name);
      if (!ln) return status('needs a line that doesn\'t end at this point', 'err');
      set(dimToLine(ln, K.lines[ln], P.u, P.v));
    }
  }, 'form')));
  const f = (label, key, opts = {}) => row(label, exprField(def[key], (v) => set({ ...def, [key]: v }), `sp.${key}`, { ref: L.ref, link, ...opts }));
  if (form === 'uv') {
    out.push(row('u, v', vecField(def, set, 'sp.uv', { n: 2, ref: L.ref, link }),
      el('div', { class: 'note', text: 'Click a value in References to measure from it, or use the Dimension tool (D).' })));
  } else if (form === 'polar') {
    out.push(row('From', selectField(others, def.from, (v) => set({ ...def, from: v }), 'sp.from')), f('Angle (deg)', 'angle'), f('Distance', 'dist'));
  } else {
    out.push(row('Line', selectField(Object.keys(Kd.lines || {}), def.line, (v) => set({ ...def, line: v }), 'sp.line')), f('Along', 'along'), f('Offset', 'offset', { placeholder: '0' }),
      el('div', { class: 'note', text: 'Along: from the line\'s start toward its end. Offset: square off the line, + to its left.' }));
  }
  if (P.error) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: P.error }));
  else {
    const W = store.resolved.poses[link];
    const w = W.p.map((x, i) => x + W.R[i][0] * P.p[0] + W.R[i][1] * P.p[1] + W.R[i][2] * P.p[2]);
    out.push(section('Resolved', el('div', { class: 'readout' }, `u, v  [${showLen(P.u)}, ${showLen(P.v)}]`, el('br'), `link  ${fmtVec(P.p)}`, el('br'), `world ${fmtVec(w)}`)));
  }
  const usedAsPoint = Object.entries(doc.links[link].points || {}).find(([, p]) => p?.sketch_point === `${sketch}.${name}`);
  out.push(section('Actions', el('div', { class: 'actions' },
    usedAsPoint
      ? btn(`Link point: ${usedAsPoint[0]}`, () => store.select({ type: 'point', link, name: usedAsPoint[0] }))
      : btn('Make link point', () => {
        const n = uniqueName(name, Object.keys(doc.links[link].points || {}));
        if (tryEdit((d) => { d.links[link].points ||= {}; d.links[link].points[n] = { sketch_point: `${sketch}.${name}` }; })) {
          status(`link point "${n}" follows ${sketch}.${name} -- use it as a joint anchor or band hook`, 'ok');
        }
      }, { title: 'A link point on this sketch point, for joint anchors and band hooks' }),
    btn('Delete', () => {
      const lines = Object.entries(Kd.lines || {}).filter(([, l]) => l.from === name || l.to === name).map(([n]) => n);
      if (lines.length && !confirm(`Lines ${lines.join(', ')} end here and will be deleted too. Continue?`)) return;
      if (tryEdit((d) => {
        const k = d.links[link].sketches[sketch];
        delete k.points[name];
        for (const n of lines) delete k.lines[n];
      })) store.select({ type: 'sketch', link, name: sketch });
    }, { class: 'danger' }))));
  return out;
}

function sklinePanel({ link, sketch, name }) {
  const doc = store.doc, Kd = doc.links[link].sketches[sketch], def = Kd.lines[name];
  const L = store.resolved.links[link], l = L.sketches[sketch]?.lines?.[name] || {};
  const set = (fn) => tryEdit((d) => fn(d.links[link].sketches[sketch].lines[name]));
  const pts = Object.keys(Kd.points || {});
  const out = [el('div', { class: 'ins-title' }, '╱ ', name, el('span', { class: 'kind', text: `line in sketch ${sketch}` }))];
  out.push(row('Name', textField(name, (n) => {
    n = n.trim();
    if (!checkName(n, [...pts, ...Object.keys(Kd.lines)], 'Line')) return;
    if (tryEdit((d) => renameSketchItemDoc(d, link, sketch, 'lines', name, n))) store.select({ type: 'skline', link, sketch, name: n });
  }, 'name')));
  out.push(row('From', selectField(pts, def.from, (v) => set((x) => { x.from = v; }), 'sl.from')), row('To', selectField(pts, def.to, (v) => set((x) => { x.to = v; }), 'sl.to')));
  if (l.error) out.push(el('div', { class: 'note', style: 'color:var(--err)', text: l.error }));
  else out.push(section('Resolved', el('div', { class: 'readout', text: `length ${showLen(l.length)}   angle ${showLen(l.angle)}°` })));
  out.push(section('Actions', el('div', { class: 'actions' },
    btn('Dimension length + angle', () => {
      if (l.error) return;
      if (tryEdit((d) => Object.assign(d.links[link].sketches[sketch], lineToPolar(d.links[link].sketches[sketch], name, l)))) {
        store.select({ type: 'skpoint', link, sketch, name: def.to });
      }
    }, { title: `Re-place ${def.to} by angle + distance from ${def.from}` }),
    btn('Delete line', () => { if (tryEdit((d) => { delete d.links[link].sketches[sketch].lines[name]; })) store.select({ type: 'sketch', link, name: sketch }); }, { class: 'danger' }))));
  return out;
}

// =====================================================================================
export function setupInspector(container) {
  let queued = false;
  const render = () => {
    queued = false;
    // don't rebuild the panel under an open color picker (it would close); catch up when it closes
    const a = document.activeElement;
    if (a instanceof HTMLInputElement && a.type === 'color' && container.contains(a)) {
      a.addEventListener('blur', () => { if (!queued) { queued = true; requestAnimationFrame(render); } }, { once: true });
      return;
    }
    const sel = store.selection;
    rerender(container, () => {
      try {
        switch (sel?.type) {
          case 'shape': return shapePanel(sel);
          case 'point': return pointPanel(sel);
          case 'sketch': return sketchPanel(sel);
          case 'skpoint': return skpointPanel(sel);
          case 'skline': return sklinePanel(sel);
          case 'link': return linkPanel(sel);
          case 'joint': return jointPanel(sel);
          case 'band': return bandPanel(sel);
          case 'mirror': return mirrorPanel(sel);
          case 'scene': return scenePanel();
          case 'settings': return settingsPanel();
          default: return emptyPanel();
        }
      } catch (e) {
        console.error(e);
        return [el('div', { class: 'note', style: 'color:var(--err)', text: `inspector error: ${e.message}` })];
      }
    });
  };
  // Deferred: a field committing on blur must not destroy the field being clicked next.
  const schedule = (why) => {
    if (why === 'preview') { // slider drags don't rebuild the panel under the mouse; a reset just moves the slider
      container.querySelector('[data-key="preview"]')?.sync?.();
      return;
    }
    if (!queued) { queued = true; requestAnimationFrame(render); }
  };
  store.subscribe(schedule);
  ui.subscribe(() => schedule('ui')); // sketch mode on / off changes the sketch panel
  render();
}
