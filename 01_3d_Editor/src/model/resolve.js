// Resolve a schema-v2 assembly doc into concrete geometry, in FILE units.
// This is a straight port of the Python loader (f01_teeter_totter_sim.py, `Link`
// and `add_subtree`), plus `ellipsoid`. Unlike the loader, errors are collected
// per shape / point / joint instead of thrown, so one bad field never blanks the view.

import { evalExpr, evalVec } from './expr.js';
import {
  I3, add, sub, scale, norm, mulMV, mulMM, transpose, absM, col, euler, zTo, axisVec, axisAngle,
} from './math3.js';

export const SHAPE_KINDS = ['box', 'sphere', 'cylinder', 'capsule', 'ellipsoid', 'mesh'];
export const kindOf = (d) => (d && typeof d === 'object' ? (d.mirror !== undefined ? 'mirror' : SHAPE_KINDS.find((k) => k in d)) : undefined);

/** Axis-aligned envelope [lo, hi] of a resolved shape, in its link frame. */
export function bounds(s) {
  const { c, R, kind } = s;
  let e;
  if (kind === 'box') e = mulMV(absM(R), s.half);
  else if (kind === 'sphere') e = [s.r, s.r, s.r];
  else if (kind === 'ellipsoid') e = R.map((row) => Math.hypot(row[0] * s.half[0], row[1] * s.half[1], row[2] * s.half[2]));
  else if (kind === 'mesh') e = [0, 0, 0]; // not loaded by the editor
  else { // cylinder / capsule along the rotated Z axis
    const a = col(R, 2).map(Math.abs), h = s.length / 2, r = s.r;
    e = kind === 'cylinder'
      ? a.map((ai) => ai * h + r * Math.sqrt(Math.max(0, 1 - ai * ai)))
      : a.map((ai) => ai * (h - r) + r);
  }
  return [sub(c, e), add(c, e)];
}

// --- one link ----------------------------------------------------------------
export class LinkResolver {
  constructor(name, d) {
    this.name = name;
    this.d = d || {};
    this.shapes = {};   // name -> resolved shape (or {error})
    this.busy = new Set();
    this.ref = this.ref.bind(this);
    for (const n of Object.keys(this.d.shapes || {})) this.shape(n);
    this.points = {};
    for (const n of Object.keys(this.d.points || {})) {
      try { this.points[n] = { p: this.point(n) }; } catch (e) { this.points[n] = { error: e.message }; }
    }
    this.check = this.runCheck();
  }

  num(v) { return evalExpr(v, this.ref); }
  vec(v) { return evalVec(v, this.ref); }

  ref(shape, axis, face) {
    if (!(shape in (this.d.shapes || {}))) throw new Error(`no shape "${shape}" in link "${this.name}"`);
    const s = this.shape(shape);
    if (s.error) throw new Error(`"${shape}" is broken`);
    const [lo, hi] = s.aabb, i = 'xyz'.indexOf(axis);
    return { min: lo[i], mid: (lo[i] + hi[i]) / 2, max: hi[i] }[face];
  }

  shape(name) {
    if (!(name in this.shapes)) {
      if (this.busy.has(name)) throw new Error(`circular reference through "${name}"`);
      this.busy.add(name);
      const d = this.d.shapes[name];
      let s;
      try {
        s = kindOf(d) === 'mirror' ? this.mirror(d) : this.make(d);
        s.aabb = bounds(s);
      } catch (e) {
        s = { error: e.message };
      }
      this.busy.delete(name);
      this.shapes[name] = s;
    }
    return this.shapes[name];
  }

  make(d) {
    const kind = kindOf(d);
    if (!kind) throw new Error('no shape type (box / sphere / cylinder / capsule / ellipsoid / mesh / mirror)');
    const g = d[kind] || {};
    const s = { kind, R: I3(), cfg: d.cfg || {}, material: d.material };
    if (kind === 'box') {
      const forms = ['from' in g && 'to' in g, 'min' in g && 'size' in g, 'center' in g && 'size' in g].filter(Boolean);
      if (forms.length !== 1) throw new Error('box needs exactly one of: from+to, min+size, center+size');
      let c, size;
      if ('from' in g) {
        const a = this.vec(g.from), b = this.vec(g.to);
        c = scale(add(a, b), 0.5); size = sub(b, a).map(Math.abs);
      } else if ('min' in g) {
        size = this.vec(g.size); c = add(this.vec(g.min), scale(size, 0.5));
      } else {
        c = this.vec(g.center); size = this.vec(g.size);
      }
      if (('from' in g || 'min' in g) && d.rotate) throw new Error('from/to and min/size are only allowed on unrotated boxes -- use center+size');
      Object.assign(s, { c, half: scale(size, 0.5) });
    } else if (kind === 'sphere') {
      Object.assign(s, { c: this.vec(g.center), r: this.num(g.diameter) / 2 });
    } else if (kind === 'ellipsoid') {
      Object.assign(s, { c: this.vec(g.center), half: scale(this.vec(g.size), 0.5) });
    } else if (kind === 'cylinder' || kind === 'capsule') {
      let c, axis, length;
      if ('from' in g) {
        const a = this.vec(g.from), b = this.vec(g.to);
        c = scale(add(a, b), 0.5); axis = sub(b, a); length = norm(axis);
        if (length < 1e-12) throw new Error('from and to are the same point');
      } else {
        c = this.vec(g.center); axis = axisVec(g.axis ?? 'z', (v) => this.vec(v)); length = this.num(g.length);
      }
      const r = this.num(g.diameter) / 2;
      if (kind === 'capsule' && length < 2 * r) throw new Error('capsule length (tip to tip) is shorter than its diameter');
      Object.assign(s, { c, R: zTo(axis), r, length });
    } else if (kind === 'mesh') {
      Object.assign(s, { c: this.vec(g.center || [0, 0, 0]), file: g.file });
    }
    if (d.rotate) s.R = mulMM(euler(this.vec(d.rotate)), s.R);
    return s;
  }

  mirror(d) {
    const plane = d.plane || {};
    const keys = Object.keys(plane);
    if (keys.length !== 1 || !'xyz'.includes(keys[0])) throw new Error('mirror needs plane: {x|y|z: value}');
    const i = 'xyz'.indexOf(keys[0]);
    if (!(d.mirror in (this.d.shapes || {}))) throw new Error(`mirror source "${d.mirror}" not found`);
    const src = this.shape(d.mirror);
    if (src.error) throw new Error(`mirror source "${d.mirror}" is broken`);
    const F = I3(); F[i][i] = -1;
    const c = [...src.c];
    c[i] = 2 * this.num(plane[keys[0]]) - c[i];
    return {
      ...src, c, R: mulMM(F, mulMM(src.R, F)), mirrorOf: d.mirror,
      cfg: d.cfg ?? src.cfg, material: d.material ?? src.material,
    };
  }

  /** Anchor: a name from `points`, an inline [x, y, z], or {center_of: shape}. */
  point(p) {
    if (typeof p === 'string') {
      if (!(p in (this.d.points || {}))) throw new Error(`no point "${p}" in link "${this.name}"`);
      p = this.d.points[p];
    }
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      if (!('center_of' in p)) throw new Error('a point is [x, y, z] or {center_of: shape}');
      const s = this.shape(p.center_of);
      if (!s || s.error) throw new Error(`center_of: shape "${p.center_of}" missing or broken`);
      return s.c;
    }
    return this.vec(p);
  }

  /** Envelope of all good shapes (minus `ignore`) and the optional check.bbox result. */
  runCheck() {
    const chk = this.d.check;
    const ignore = new Set(chk?.ignore || []);
    const boxes = Object.entries(this.shapes).filter(([n, s]) => !s.error && s.kind !== 'mesh' && !ignore.has(n)).map(([, s]) => s.aabb);
    const env = boxes.length
      ? [[0, 1, 2].map((i) => Math.min(...boxes.map((b) => b[0][i]))), [0, 1, 2].map((i) => Math.max(...boxes.map((b) => b[1][i])))]
      : null;
    if (!chk) return { env };
    try {
      const a = this.vec(chk.bbox.from), b = this.vec(chk.bbox.to);
      const want = [a.map((x, i) => Math.min(x, b[i])), a.map((x, i) => Math.max(x, b[i]))];
      const tol = chk.tol ?? 1e-6;
      const ok = !!env && [0, 1].every((k) => [0, 1, 2].every((i) => Math.abs(env[k][i] - want[k][i]) <= tol));
      return { env, want, ok };
    } catch (e) {
      return { env, error: e.message };
    }
  }
}

// --- the whole assembly ------------------------------------------------------
const pose0 = () => ({ p: [0, 0, 0], R: I3() });

/**
 * Resolve everything. `preview` = {jointName: value} overrides `start` for viewing only.
 * Returns {links, poses, joints, bands}, poses = link frame in the world {p, R}.
 */
export function resolveAssembly(doc, preview = {}) {
  const links = {};
  for (const [n, d] of Object.entries(doc.links || {})) links[n] = new LinkResolver(n, d);

  const joints = doc.joints || {};
  const spawn = doc.scene?.spawn || {};
  const poses = { world: pose0() };
  const jr = {}; // joint name -> {anchor (world), axis (world), error}

  const anchor = (link, p) => {
    if (p === undefined || p === null) return [0, 0, 0];
    if (link === 'world') return evalVec(p);
    if (!links[link]) throw new Error(`no link "${link}"`);
    return links[link].point(p);
  };

  const visit = (jname, depth) => {
    const j = joints[jname] || {};
    const { parent, child, type } = j;
    const info = (jr[jname] = {});
    if (!links[child]) { info.error = `child link "${child}" not found`; return; }
    if (child in poses) { info.error = `link "${child}" already has a parent joint`; return; }
    if (depth > 64) { info.error = 'joint graph is too deep (cycle?)'; return; }
    try {
      if (type === 'free') {
        const sp = spawn[child] || {};
        poses[child] = { p: evalVec(sp.at || [0, 0, 0]), R: euler(evalVec(sp.rotate || [0, 0, 0])) };
        info.anchor = poses[child].p;
      } else {
        const P = poses[parent];
        const ap = anchor(parent, j.anchor_parent), ac = anchor(child, j.anchor_child);
        const Rc = euler(evalVec(j.child_rotate || [0, 0, 0]));
        const start = jname in preview ? preview[jname] : evalExpr(j.start ?? 0);
        const a = j.axis !== undefined ? axisVec(j.axis, (v) => evalVec(v)) : [0, 0, 0];
        if ((type === 'revolute' || type === 'prismatic') && j.axis === undefined) throw new Error(`${type} joint needs an axis`);
        const Rj = type === 'revolute' ? axisAngle(a, start * Math.PI / 180) : I3();
        const slide = type === 'prismatic' ? scale(a, start) : [0, 0, 0];
        const RjRc = mulMM(Rj, Rc);
        poses[child] = { p: add(P.p, mulMV(P.R, sub(add(ap, slide), mulMV(RjRc, ac)))), R: mulMM(P.R, RjRc) };
        info.anchor = add(P.p, mulMV(P.R, ap));
        info.axis = mulMV(P.R, a);
      }
    } catch (e) {
      info.error = e.message;
      poses[child] = { ...poses[parent] || pose0() };
    }
    for (const [n, jj] of Object.entries(joints)) if (jj?.parent === child && !(n in jr)) visit(n, depth + 1);
  };
  for (const [n, j] of Object.entries(joints)) if (j?.parent === 'world') visit(n, 0);
  for (const n of Object.keys(links)) if (!(n in poses)) poses[n] = pose0();

  // Bands: world positions of both ends.
  const bands = {};
  for (const [n, b] of Object.entries(doc.bands || {})) {
    try {
      const end = (e) => {
        if (!e || !e.link) throw new Error('each end needs {link, point}');
        const P = poses[e.link];
        if (!P) throw new Error(`no link "${e.link}"`);
        return add(P.p, mulMV(P.R, anchor(e.link, e.point)));
      };
      const a = end(b.a), bb = end(b.b);
      bands[n] = { a, b: bb, length: norm(sub(bb, a)), rest: evalExpr(b.rest_length ?? 0) };
    } catch (e) {
      bands[n] = { error: e.message };
    }
  }
  return { links, poses, joints: jr, bands };
}

/** World -> link frame for a point. */
export const toLinkFrame = (pose, w) => mulMV(transpose(pose.R), sub(w, pose.p));
export const toWorld = (pose, p) => add(pose.p, mulMV(pose.R, p));
