// Editing operations on shape / point / spawn definitions. All of them work on the
// YAML-level definitions and keep shape refs wherever the result can still be
// expressed with them ("drag adds an offset": "plate.z_max" -> "plate.z_max + 1-1/2").

import { addOffset, exprPlus, formatLen, formatAngle, evalExpr, evalVec } from './expr.js';
import { kindOf, BOX_AT } from './resolve.js';
import { I3, mulMM, mulMV, transpose, sub, add, euler, eulerOf, zTo, axisVec, axisName, col } from './math3.js';

const clone = (o) => JSON.parse(JSON.stringify(o));

/** Per length unit: one inch in file units, grid spacing, major grid, snap choices. */
export const UNIT_INFO = {
  in: { inch: 1, grid: 1, major: 12, extent: 96, snaps: [1, 1 / 2, 1 / 4, 1 / 8, 1 / 16, 1 / 32], snap: 1 / 16 },
  mm: { inch: 25.4, grid: 10, major: 100, extent: 2400, snaps: [10, 5, 1, 0.5, 0.1], snap: 1 },
  ft: { inch: 1 / 12, grid: 1 / 12, major: 1, extent: 8, snaps: [1, 1 / 2, 1 / 4, 1 / 12, 1 / 48], snap: 1 / 48 },
};
export const unitInfo = (doc) => UNIT_INFO[doc.units?.length] || UNIT_INFO.in;

export const snapTo = (v, step) => (step ? Math.round(v / step) * step : v);

/** Which [x, y, z] fields of a shape's geometry hold its position. */
export function positionFields(def) {
  const kind = kindOf(def), g = def?.[kind] || {};
  if (kind === 'box') return 'from' in g ? ['from', 'to'] : [BOX_AT.find((k) => k in g) ?? 'center'];
  if (kind === 'cylinder' || kind === 'capsule') return 'from' in g ? ['from', 'to'] : ['center'];
  if (kind === 'sphere' || kind === 'ellipsoid' || kind === 'mesh') return ['center'];
  return [];
}

// --- move / resize / rotate ---------------------------------------------------------

/** Shape def moved by `delta` (link frame). `ref` evaluates refs in its link. */
export function translateShape(def, delta, ref) {
  const kind = kindOf(def);
  if (kind === 'mirror') throw new Error('a mirror follows its source -- move the source or edit the plane');
  const out = clone(def), g = out[kind];
  if (kind === 'mesh' && !g.center) g.center = [0, 0, 0];
  for (const f of positionFields(def)) g[f] = g[f].map((v, i) => addOffset(v, delta[i], ref));
  return out;
}

export function translatePoint(p, delta, ref) {
  if (!Array.isArray(p)) throw new Error('a center_of point follows its shape');
  return p.map((v, i) => addOffset(v, delta[i], ref));
}

/**
 * Resize by per-axis factors (link frame), snapped to `step`. `s` = resolved shape.
 * Boxes drawn from/to keep their `from` corner and grow toward `to`.
 */
export function resizeShape(def, factors, s, ref, step) {
  const kind = kindOf(def), out = clone(def), g = out[kind];
  const fit = (size, f) => Math.max(step || 1e-6, snapTo(size * f, step));
  if (kind === 'box' || kind === 'ellipsoid') {
    if (def.rotate && factors.some((f) => Math.abs(f - 1) > 1e-9)) throw new Error('resize rotated shapes in the inspector (size is along the shape\'s own axes)');
    if ('from' in g) {
      for (let i = 0; i < 3; i++) {
        const a = evalExpr(g.from[i], ref), b = evalExpr(g.to[i], ref), size = Math.abs(b - a);
        const d = fit(size, factors[i]) - size;
        g.to[i] = addOffset(g.to[i], b >= a ? d : -d, ref);
      }
    } else {
      g.size = g.size.map((v, i) => { const size = evalExpr(v, ref); return addOffset(v, fit(size, factors[i]) - size, ref); });
    }
  } else if (kind === 'sphere') {
    const f = factors.reduce((m, x) => (Math.abs(x - 1) > Math.abs(m - 1) ? x : m), 1);
    const dia = s.r * 2;
    g.diameter = addOffset(g.diameter, fit(dia, f) - dia, ref);
  } else {
    throw new Error('resize this shape in the inspector');
  }
  return out;
}

/** Numeric center/size form of a box (used when a from/to box gets rotated). */
function boxToCenterSize(out, s) {
  out.box = { center: s.c.map(formatLen), size: s.half.map((h) => formatLen(2 * h)) };
}

/** Rotate a shape about its own center by `Rd` (link frame). */
export function rotateShape(def, Rd, s) {
  const kind = kindOf(def), out = clone(def);
  const setRotate = (R) => {
    const e = eulerOf(R).map(formatAngle);
    if (e.every((x) => x === 0)) delete out.rotate; else out.rotate = e;
  };
  const cur = def.rotate ? euler(def.rotate.map((x) => evalExpr(x))) : I3();
  if (kind === 'box') {
    if (!('center' in def.box)) boxToCenterSize(out, s);
    setRotate(mulMM(Rd, cur));
  } else if (kind === 'ellipsoid' || kind === 'mesh') {
    setRotate(mulMM(Rd, cur));
  } else if (kind === 'cylinder' || kind === 'capsule') {
    const g = out[kind];
    if (def.rotate) setRotate(mulMM(Rd, cur));
    else if ('from' in g) {
      const half = mulMV(Rd, mulMV(s.R, [0, 0, s.length / 2]));
      g.from = sub(s.c, half).map(formatLen);
      g.to = add(s.c, half).map(formatLen);
    } else {
      const a = mulMV(Rd, axisVec(g.axis ?? 'z', (v) => evalVec(v)));
      g.axis = axisName(a) || a.map((x) => Number(x.toFixed(6)));
    }
  } else if (kind === 'mirror') {
    throw new Error('a mirror follows its source -- rotate the source');
  }
  return out;
}

// --- align (the "constrain" tool) -------------------------------------------------

/**
 * Make one face of `self` flush with a face of `target` ("shape", or "link.shape" in another link), with refs:
 *   align(self z_min -> target z_max)  =>  from.z = "target.z_max", to.z = "target.z_max + 3/4"
 * `faceSelf` / `faceTarget` are 'min' | 'mid' | 'max'.
 */
export function alignShape(def, s, axis, faceSelf, target, sTarget, faceTarget, ref) {
  const kind = kindOf(def);
  if (kind === 'mirror') throw new Error('align the mirror\'s source instead');
  const i = 'xyz'.indexOf(axis);
  const [lo, hi] = s.aabb;
  const F = { min: lo[i], mid: (lo[i] + hi[i]) / 2, max: hi[i] }[faceSelf];
  const T = `${target}.${axis}_${faceTarget}`;
  const out = clone(def), g = out[kind];
  if (kind === 'mesh' && !g.center) g.center = [0, 0, 0];
  for (const f of positionFields(def)) {
    const cur = evalExpr(g[f][i], ref);
    g[f][i] = exprPlus(T, cur - F);
  }
  return out;
}

/** Point a single coordinate at a ref, keeping its current value: 3.25 -> "plate.z_max + 1/4". */
export function linkValue(v, refText, ref) {
  const cur = evalExpr(v, ref), base = evalExpr(refText, ref);
  return exprPlus(refText, cur - base);
}

// --- create / convert ---------------------------------------------------------------

/** A new prim of `kind` sitting on z = 0 at (x, y), sized for the file's units. */
export function newShapeDef(kind, doc, at = [0, 0, 0]) {
  const u = unitInfo(doc).inch, L = (v) => formatLen(v * u);
  const [x, y, z] = at;
  switch (kind) {
    case 'box': return { box: { from: [x, y, z], to: [x + 2 * u, y + 2 * u, z + 2 * u].map(formatLen) } };
    case 'sphere': return { sphere: { center: [x, y, z + u].map(formatLen), diameter: L(2) } };
    case 'cylinder': return { cylinder: { center: [x, y, z + u].map(formatLen), axis: 'z', length: L(2), diameter: L(1) } };
    case 'capsule': return { capsule: { center: [x, y, z + 1.5 * u].map(formatLen), axis: 'z', length: L(3), diameter: L(1) } };
    case 'ellipsoid': return { ellipsoid: { center: [x, y, z + u].map(formatLen), size: [L(3), L(2), L(2)] } };
    default: throw new Error(`unknown shape kind ${kind}`);
  }
}

/** Plain-number definition of a resolved shape at pose R, c (link frame). Keeps cfg/material. */
export function numericDef(def, s, c = s.c, R = s.R) {
  const out = {};
  const rot = (Rm) => { const e = eulerOf(Rm).map(formatAngle); if (e.some((x) => x !== 0)) out.rotate = e; };
  const C = c.map(formatLen);
  if (s.kind === 'box') { out.box = { center: C, size: s.half.map((h) => formatLen(2 * h)) }; rot(R); }
  else if (s.kind === 'ellipsoid') { out.ellipsoid = { center: C, size: s.half.map((h) => formatLen(2 * h)) }; rot(R); }
  else if (s.kind === 'sphere') out.sphere = { center: C, diameter: formatLen(2 * s.r) };
  else if (s.kind === 'cylinder' || s.kind === 'capsule') {
    const a = col(R, 2);
    out[s.kind] = { center: C, axis: axisName(a) || a.map((x) => Number(x.toFixed(6))), length: formatLen(s.length), diameter: formatLen(2 * s.r) };
  } else if (s.kind === 'mesh') { out.mesh = { ...def.mesh, center: C }; rot(R); }
  if (def.material !== undefined) out.material = def.material;
  if (def.cfg !== undefined) out.cfg = clone(def.cfg);
  return out;
}

/** Re-express a shape from link pose `Pa` into link pose `Pb` (numbers only). */
export function reframeShape(def, s, Pa, Pb) {
  const Rw = mulMM(Pa.R, s.R), cw = add(Pa.p, mulMV(Pa.R, s.c));
  const RbT = transpose(Pb.R);
  return numericDef(def, s, mulMV(RbT, sub(cw, Pb.p)), mulMM(RbT, Rw));
}

/**
 * Switch a box between from/to and the point + size forms (min, center, bottom_center,
 * top_center), keeping its geometry. A size that was an expression stays one.
 */
export function convertBoxForm(def, s, form) {
  const out = clone(def);
  const lo = s.c.map((c, i) => c - s.half[i]), hi = s.c.map((c, i) => c + s.half[i]);
  if (form !== 'center' && def.rotate) throw new Error('only center + size boxes can rotate -- remove the rotation first');
  if (form === 'from') {
    out.box = { from: lo.map(formatLen), to: hi.map(formatLen) };
    return out;
  }
  const size = def.box.size ?? s.half.map((h) => formatLen(2 * h));
  const z = { min: lo[2], center: s.c[2], bottom_center: lo[2], top_center: hi[2] }[form];
  const at = form === 'min' ? [lo[0], lo[1], z] : [s.c[0], s.c[1], z];
  out.box = { [form]: at.map(formatLen), size };
  return out;
}

/** Switch a cylinder/capsule between from/to and center+axis. */
export function convertAxisForm(def, s, form) {
  const kind = kindOf(def), out = clone(def), g = def[kind];
  if (form === 'from' && !('from' in g)) {
    if (def.rotate) throw new Error('remove `rotate` first (from/to sets the direction)');
    const half = mulMV(s.R, [0, 0, s.length / 2]);
    out[kind] = { from: sub(s.c, half).map(formatLen), to: add(s.c, half).map(formatLen), diameter: g.diameter };
  } else if (form === 'center' && !('center' in g)) {
    const a = col(s.R, 2);
    out[kind] = { center: s.c.map(formatLen), axis: axisName(a) || a.map((x) => Number(x.toFixed(6))), length: formatLen(s.length), diameter: g.diameter };
  }
  return out;
}

// --- spawn (free-joint links) -------------------------------------------------------

export function moveSpawn(sp, delta) {
  const out = clone(sp || {});
  out.at = (out.at || [0, 0, 0]).map((v, i) => addOffset(v, delta[i]));
  return out;
}

export function rotateSpawn(sp, Rd) {
  const out = clone(sp || {});
  const cur = out.rotate ? euler(evalVec(out.rotate)) : I3();
  const e = eulerOf(mulMM(Rd, cur)).map(formatAngle);
  if (e.every((x) => x === 0)) delete out.rotate; else out.rotate = e;
  return out;
}

export { zTo };
