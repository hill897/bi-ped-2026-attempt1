// Mirrored chains of links (`mirrors:` in the YAML) -- e.g. the right leg as the mirror image
// of the left one. A mirror is live: the copy is worked out from the resolved source every
// time, so editing the left leg moves the right one. `applyMirror` turns it into ordinary links.
//
//   mirrors:
//     right_leg:
//       source: L01_Left_Hip         # this link and every link jointed below it
//       plane: y                     # the axis that flips ...
//       at: 0                        # ... about this coordinate, in the source's PARENT link frame
//       rename: {Left: Right}        # name changes (anything unchanged gets "_copy" -- links / joints / bands)
//
// The math: reflect across the plane in the parent's frame (G: x -> F x + 2 at e_i, F = flip
// axis i). Each copied link frame is the conjugate of its source (p -> G p, R -> F R F), which
// keeps it right-handed; then every link-frame coordinate in the chain just flips axis i
// (x -> F x, R -> F R F). A revolute axis a becomes -F a (same joint value = mirror-image motion,
// so limits and `start` carry over); a prismatic axis becomes F a.

import { evalExpr, evalVec, formatLen, formatAngle } from './expr.js';
import { euler, eulerOf, mulMM, mulMV, col, axisVec, axisName, scale } from './math3.js';

export const MIRROR_SUFFIX = '_copy';
export const MIRROR_KEYS = ['source', 'plane', 'at', 'rename'];

const clone = (o) => JSON.parse(JSON.stringify(o));

/** Rename pairs applied in order ({Left: Right, left: right}); `suffix` when nothing changed. */
export function mirrorName(m, n, suffix = MIRROR_SUFFIX) {
  let out = n;
  for (const [a, b] of Object.entries(m?.rename || {})) if (a) out = out.split(a).join(String(b ?? ''));
  return out === n ? n + suffix : out;
}

/** The source link and every link jointed below it, parents first. */
export function chainOf(doc, source) {
  const out = [source];
  for (let i = 0; i < out.length; i++) {
    for (const j of Object.values(doc.joints || {})) if (j?.parent === out[i] && j.type !== 'free' && !out.includes(j.child)) out.push(j.child);
  }
  return out;
}

/** The joint whose child is `link` -> [name, def]. */
const jointInto = (doc, link) => Object.entries(doc.joints || {}).find(([, j]) => j?.child === link) || [];

/** A good default mirror for `source`: flip y about the parent's y = 0, Left <-> Right in names. */
export function defaultMirror(source) {
  const m = { source, plane: 'y', at: 0 };
  if (/left/i.test(source)) m.rename = { Left: 'Right', left: 'right' };
  else if (/right/i.test(source)) m.rename = { Right: 'Left', right: 'left' };
  return m;
}

/**
 * Everything mirror `name` stands for, as YAML-level definitions: {links, joints, spawn, bands,
 * names: {links: {src: copy}, joints: {...}, bands: {...}}, parent}. `r` = the resolved assembly
 * WITHOUT mirrors. exact = true keeps full-precision numbers (the live copy); false writes them
 * the way a person would (Apply).
 */
export function expandMirror(doc, r, name, { exact = true } = {}) {
  const m = doc.mirrors?.[name];
  if (!m || typeof m !== 'object') throw new Error('empty mirror');
  const src = m.source;
  if (!doc.links?.[src]) throw new Error(`source link "${src}" not found`);
  const i = 'xyz'.indexOf(m.plane);
  if (i < 0 || String(m.plane).length !== 1) throw new Error('plane must be x, y or z (the axis that flips)');
  const [rootJoint, rj] = jointInto(doc, src);
  if (!rj) throw new Error(`"${src}" has no joint -- attach it first`);
  const parent = rj.type === 'free' ? 'world' : rj.parent;
  const P = parent === 'world' ? null : r.links[parent];
  if (parent !== 'world' && !P) throw new Error(`parent link "${parent}" not found`);
  const at = parent === 'world' ? evalExpr(m.at ?? 0) : P.num(m.at ?? 0);

  const L = exact ? (v) => v : formatLen;
  const A = exact ? (v) => v : formatAngle;
  const V = (v) => v.map(L);
  // (+ 0 turns -0 into 0, so no "-0" ends up in the file)
  const F = (v) => v.map((x, k) => (k === i ? -x + 0 : x));                  // flip in a link frame
  const G = (v) => v.map((x, k) => (k === i ? 2 * at - x + 0 : x));          // reflect in the parent's frame
  const FRF = (R) => R.map((row, a) => row.map((x, b) => ((a === i) !== (b === i) ? -x + 0 : x)));
  const angles = (R) => { const e = eulerOf(R).map(A); return e.some((x) => x !== 0) ? e : null; };
  const axisOut = (a) => axisName(a) || (exact ? a : a.map((x) => Number(x.toFixed(6))));

  const chain = chainOf(doc, src), inChain = new Set(chain);
  const names = { links: {}, joints: {}, bands: {} };
  for (const ln of chain) names.links[ln] = mirrorName(m, ln);
  const ptName = (p) => mirrorName(m, p, '');

  // links: shapes and points, in numbers (sketches are already baked into them)
  const links = {};
  for (const ln of chain) {
    const R = r.links[ln];
    if (!R) throw new Error(`link "${ln}" not resolved`);
    const d = doc.links[ln] || {};
    const out = {};
    if (d.source !== undefined) out.source = d.source;
    out.shapes = {};
    for (const [sn, s] of Object.entries(R.shapes)) {
      if (s.error) throw new Error(`${ln}.${sn} is broken -- fix it first`);
      if (s.kind === 'mesh') throw new Error(`${ln}.${sn}: mesh shapes can't be mirrored`);
      const c = V(F(s.c)), Rm = FRF(s.R), def = {};
      if (s.kind === 'box' || s.kind === 'ellipsoid') {
        def[s.kind] = { center: c, size: s.half.map((h) => L(2 * h)) };
        const e = angles(Rm);
        if (e) def.rotate = e;
      } else if (s.kind === 'sphere') {
        def.sphere = { center: c, diameter: L(2 * s.r) };
      } else { // cylinder / capsule: symmetric about their own axis, so the axis says it all
        def[s.kind] = { center: c, axis: axisOut(col(Rm, 2)), length: L(s.length), diameter: L(2 * s.r) };
      }
      if (s.material !== undefined) def.material = s.material;
      if (s.cfg && Object.keys(s.cfg).length) def.cfg = clone(s.cfg);
      out.shapes[mirrorName(m, sn, '')] = def;
    }
    const pts = {};
    for (const [pn, p] of Object.entries(R.points)) {
      if (p.error) throw new Error(`${ln} point ${pn} is broken -- fix it first`);
      pts[ptName(pn)] = V(F(p.p));
    }
    if (Object.keys(pts).length) out.points = pts;
    links[names.links[ln]] = out;
  }

  // joints: the one into the source (reflected in the parent's frame), and the ones inside the chain
  const joints = {}, spawn = {};
  const pointIn = (ln, p) => (ln === 'world' ? evalVec(p ?? [0, 0, 0]) : p === undefined || p === null ? [0, 0, 0] : r.links[ln].point(p));
  for (const [jn, j] of Object.entries(doc.joints || {})) {
    if (!j || !inChain.has(j.child)) continue;
    const root = j.child === src;
    names.joints[jn] = mirrorName(m, jn);
    const out = {};
    for (const [k, v] of Object.entries(j)) if (!['anchor_parent', 'anchor_child', 'axis', 'child_rotate'].includes(k)) out[k] = clone(v);
    out.parent = root ? j.parent : names.links[j.parent];
    out.child = names.links[j.child];
    if (j.type === 'free') {
      const sp = doc.scene?.spawn?.[j.child] || {};
      const e = angles(FRF(euler(evalVec(sp.rotate || [0, 0, 0]))));
      spawn[out.child] = { at: V(G(evalVec(sp.at || [0, 0, 0]))), ...(e ? { rotate: e } : {}) };
    } else {
      // anchors: a named point inside the chain keeps its (renamed) name; anything else becomes numbers
      if (j.anchor_parent !== undefined) {
        out.anchor_parent = !root && typeof j.anchor_parent === 'string' ? ptName(j.anchor_parent)
          : V((root ? G : F)(pointIn(j.parent, j.anchor_parent)));
      } else if (root && at !== 0) {
        out.anchor_parent = V(G([0, 0, 0])); // the parent's origin, reflected
      }
      if (j.anchor_child !== undefined) out.anchor_child = typeof j.anchor_child === 'string' ? ptName(j.anchor_child) : V(F(pointIn(j.child, j.anchor_child)));
      if (j.axis !== undefined) {
        const a = F(axisVec(j.axis, (v) => evalVec(v)));
        out.axis = axisOut(j.type === 'prismatic' ? a : scale(a, -1).map((x) => x + 0));
      }
      if (j.child_rotate !== undefined) {
        const e = angles(FRF(euler(evalVec(j.child_rotate))));
        if (e) out.child_rotate = e;
      }
    }
    joints[names.joints[jn]] = out;
  }

  // bands with an end in the chain; the other end may be in the chain's parent (reflected there)
  const bands = {};
  for (const [bn, b] of Object.entries(doc.bands || {})) {
    if (!b || !(inChain.has(b.a?.link) || inChain.has(b.b?.link))) continue;
    const end = (e) => {
      if (inChain.has(e.link)) return { link: names.links[e.link], point: typeof e.point === 'string' ? ptName(e.point) : V(F(pointIn(e.link, e.point))) };
      if (e.link === parent) return { link: e.link, point: V(G(pointIn(e.link, e.point))) };
      return null;
    };
    const a = end(b.a), bb = end(b.b);
    if (!a || !bb) continue; // the far end is somewhere the mirror doesn't reach
    names.bands[bn] = mirrorName(m, bn);
    bands[names.bands[bn]] = { ...clone(b), a, b: bb };
  }

  return { links, joints, spawn, bands, names, parent, rootJoint };
}

/** Every name the mirrors would add, with the mirror that adds it (for clash checks). */
export function mirrorOutputs(doc) {
  const out = [];
  for (const [mn, m] of Object.entries(doc.mirrors || {})) {
    if (!m?.source || !doc.links?.[m.source]) continue;
    const chain = chainOf(doc, m.source), inChain = new Set(chain);
    for (const ln of chain) out.push({ mirror: mn, kind: 'link', name: mirrorName(m, ln) });
    for (const [jn, j] of Object.entries(doc.joints || {})) if (j && inChain.has(j.child)) out.push({ mirror: mn, kind: 'joint', name: mirrorName(m, jn) });
  }
  return out;
}

/** Turn mirror `name` into ordinary links / joints / bands (numbers), and drop the mirror. */
export function applyMirror(doc, r, name) {
  const ex = expandMirror(doc, r, name, { exact: false });
  const taken = new Set([...Object.keys(doc.links || {}), ...Object.keys(doc.joints || {}), ...Object.keys(doc.bands || {})]);
  for (const n of [...Object.keys(ex.links), ...Object.keys(ex.joints), ...Object.keys(ex.bands)]) {
    if (taken.has(n)) throw new Error(`"${n}" already exists -- change the mirror's rename first`);
  }
  Object.assign(doc.links, ex.links);
  doc.joints = { ...doc.joints, ...ex.joints };
  if (Object.keys(ex.bands).length) doc.bands = { ...doc.bands, ...ex.bands };
  if (Object.keys(ex.spawn).length) {
    doc.scene ||= {};
    doc.scene.spawn = { ...doc.scene.spawn, ...ex.spawn };
  }
  delete doc.mirrors[name];
  if (!Object.keys(doc.mirrors).length) delete doc.mirrors;
  return ex;
}
