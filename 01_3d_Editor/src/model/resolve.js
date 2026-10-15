// Resolve a schema-v2 assembly doc into concrete geometry, in FILE units.
// This is a straight port of the Python loader (f01_teeter_totter_sim.py, `Link`
// and `add_subtree`), plus `ellipsoid`. Unlike the loader, errors are collected
// per shape / point / joint instead of thrown, so one bad field never blanks the view.

import { evalExpr, evalVec } from './expr.js';
import {
  I3, add, sub, scale, norm, mulMV, mulMM, transpose, absM, col, euler, zTo, axisVec, axisAngle,
} from './math3.js';
import { expandMirror } from './mirror.js';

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

// --- sketch planes -------------------------------------------------------------
// A face named by the shape's own axis. u / v run along the face so that
// u x v = the outward normal; on vertical faces v is the shape's +z ("up").
const FACE_UV = {
  '+x': [[0, 1, 0], [0, 0, 1]], '-x': [[0, -1, 0], [0, 0, 1]],
  '+y': [[-1, 0, 0], [0, 0, 1]], '-y': [[1, 0, 0], [0, 0, 1]],
  '+z': [[1, 0, 0], [0, 1, 0]], '-z': [[1, 0, 0], [0, -1, 0]],
};
// Link planes: `at` is the coordinate of the plane on its fixed axis (xz at y = at).
const PLANE_UV = {
  xy: { U: [1, 0, 0], V: [0, 1, 0], axis: 2 },
  xz: { U: [1, 0, 0], V: [0, 0, 1], axis: 1 },
  yz: { U: [0, 1, 0], V: [0, 0, 1], axis: 0 },
};
export const FACES = Object.keys(FACE_UV);

/** Box forms that place the box by one point (plus `size`); the other form is from + to. */
export const BOX_AT = ['min', 'center', 'bottom_center', 'top_center'];

// --- one link ----------------------------------------------------------------
export class LinkResolver {
  constructor(name, d, asm = null) {
    this.name = name;
    this.d = d || {};
    this.shapes = {};   // name -> resolved shape (or {error})
    this.sketches = {}; // name -> resolved sketch (or {error})
    this.busy = new Set();
    this.partial = {};  // shape name -> size + orientation, while its position is being worked out
    this.asm = asm;     // the whole assembly, for refs into other links (null = this link only)
    this.ref = this.ref.bind(this);
    this.points = {};
    this.check = { env: null };
  }

  /** Resolve everything in the link, collecting per-item errors (shapes resolve lazily anyway). */
  resolveAll() {
    for (const n of Object.keys(this.d.shapes || {})) this.shape(n);
    for (const n of Object.keys(this.d.sketches || {})) this.sketchAll(n);
    for (const n of Object.keys(this.d.points || {})) {
      try { this.points[n] = { p: this.point(n) }; } catch (e) { this.points[n] = { error: e.message }; }
    }
    this.check = this.runCheck();
    return this;
  }

  num(v) { return evalExpr(v, this.ref); }
  vec(v) { return evalVec(v, this.ref); }

  /** "plate.x_max", "arm.length", "sk.u_min", "sk.p1.u", "sk.l1.angle", "leg.thigh.x_max" -> number */
  ref(text) {
    let parts = text.split('.');
    const shapes = this.d.shapes || {}, sketches = this.d.sketches || {};
    if (!(parts[0] in shapes) && !(parts[0] in sketches) && this.asm?.d.links?.[parts[0]] !== undefined) {
      if (parts[0] !== this.name) return this.asm.crossRef(this.name, parts[0], parts.slice(1));
      parts = parts.slice(1); // "<this link>.plate.x_max" is just "plate.x_max"
    }
    if (parts.length === 2) {
      const [n, leaf] = parts;
      if (n in shapes) return this.shapeRef(n, leaf);
      if (n in sketches) return this.sketchEdgeRef(n, leaf);
      throw new Error(`no shape, sketch or link "${n}" (from link "${this.name}")`);
    }
    if (parts.length !== 3) throw new Error(`"${text}" has too many parts`);
    const [k, item, leaf] = parts;
    if (!(k in sketches)) throw new Error(`no sketch or link "${k}" (from link "${this.name}")`);
    const K = sketches[k] || {};
    if (item in (K.points || {})) {
      const p = this.sketchPoint(k, item);
      if ('uv'.includes(leaf) && leaf.length === 1) return leaf === 'u' ? p.u : p.v;
      if ('xyz'.includes(leaf) && leaf.length === 1) return p.p['xyz'.indexOf(leaf)];
      throw new Error(`${text}: a point has .x .y .z (link frame) and .u .v (sketch)`);
    }
    if (item in (K.lines || {})) {
      const l = this.sketchLine(k, item);
      if (leaf === 'length' || leaf === 'angle') return l[leaf];
      throw new Error(`${text}: a line has .length and .angle`);
    }
    throw new Error(`no point or line "${item}" in sketch "${k}"`);
  }

  shapeRef(n, leaf) {
    if (this.busy.has(n)) {
      // A shape may use its own SIZE while placing itself ("box.z_min - cyl.diameter / 2"):
      // sizes are worked out before position. Its own position is a real loop.
      const p = this.partial[n];
      const m = leaf.match(/^([xyz])_size$/);
      if (p && (m || (leaf === 'diameter' && p.r !== undefined) || (leaf === 'length' && p.length !== undefined))) {
        if (!m) return leaf === 'diameter' ? 2 * p.r : p.length;
        const [lo, hi] = bounds({ ...p, c: [0, 0, 0] }), i = 'xyz'.indexOf(m[1]);
        return hi[i] - lo[i];
      }
      throw new Error(p
        ? `"${n}.${leaf}" refers to the shape's own position -- inside itself only its sizes (x_size, diameter, length …) can be used`
        : `"${n}.${leaf}": this shape's size comes from its from/to corners, so it can't refer to itself`);
    }
    const s = this.shape(n);
    if (s.error) throw new Error(`"${n}" is broken`);
    const m = leaf.match(/^([xyz])_(min|mid|max|size)$/);
    if (m) {
      const [lo, hi] = s.aabb, i = 'xyz'.indexOf(m[1]);
      return { min: lo[i], mid: (lo[i] + hi[i]) / 2, max: hi[i], size: hi[i] - lo[i] }[m[2]];
    }
    if (leaf === 'diameter' && s.r !== undefined) return 2 * s.r;
    if (leaf === 'length' && s.length !== undefined) return s.length;
    throw new Error(`"${n}.${leaf}": use x_min / x_mid / x_max / x_size (y, z too)${s.r !== undefined ? ', diameter' : ''}${s.length !== undefined ? ', length' : ''}`);
  }

  sketchEdgeRef(k, leaf) {
    const K = this.sketch(k);
    const m = leaf.match(/^([uv])_(min|mid|max)$/);
    if (!m) throw new Error(`"${k}.${leaf}": a sketch has u_min / u_mid / u_max (v too) and points / lines`);
    if (!K.ext) throw new Error(`"${k}" is on a plane, so it has no face edges`);
    const [lo, hi] = K.ext[m[1]];
    return { min: lo, mid: (lo + hi) / 2, max: hi }[m[2]];
  }

  // --- sketches ----------------------------------------------------------------
  /** Sketch frame in the link frame: origin o, in-plane U / V, normal N, face extents. */
  sketch(k) {
    if (this.sketches[k]) {
      if (this.sketches[k].error) throw new Error(`sketch "${k}" is broken`);
      return this.sketches[k];
    }
    const key = `#${k}`;
    if (this.busy.has(key)) throw new Error(`circular reference through sketch "${k}"`);
    this.busy.add(key);
    try {
      const def = (this.d.sketches || {})[k] || {};
      if (k in (this.d.shapes || {})) throw new Error(`"${k}" is also a shape name`);
      const on = def; // shape + face, or plane + at
      let K;
      if (on.shape !== undefined) {
        const face = /^[xyz]$/.test(on.face) ? `+${on.face}` : on.face;
        if (!FACE_UV[face]) throw new Error(`face must be one of ${FACES.join(' ')}`);
        if (!(on.shape in (this.d.shapes || {}))) throw new Error(`no shape "${on.shape}"`);
        const s = this.shape(on.shape);
        if (s.error) throw new Error(`"${on.shape}" is broken`);
        const i = 'xyz'.indexOf(face[1]), sg = face[0] === '-' ? -1 : 1;
        const [u, v] = FACE_UV[face];
        let half, ext;
        if (s.kind === 'box') {
          half = s.half;
          const iu = u.findIndex((x) => x !== 0), iv = v.findIndex((x) => x !== 0);
          ext = { u: [-half[iu], half[iu]], v: [-half[iv], half[iv]] };
        } else if (s.kind === 'cylinder' && i === 2) {
          half = [s.r, s.r, s.length / 2];
          ext = { u: [-s.r, s.r], v: [-s.r, s.r] };
        } else {
          throw new Error(`${s.kind} "${on.shape}" has no flat ${face} face (boxes: any face, cylinders: ±z ends)`);
        }
        const n = [0, 0, 0];
        n[i] = sg;
        K = {
          o: add(s.c, mulMV(s.R, scale(n, half[i]))), U: mulMV(s.R, u), V: mulMV(s.R, v), N: mulMV(s.R, n),
          ext, round: s.kind === 'cylinder',
        };
      } else if (on.plane !== undefined) {
        const P = PLANE_UV[on.plane];
        if (!P) throw new Error('plane must be xy, xz or yz');
        const o = [0, 0, 0];
        o[P.axis] = evalExpr(on.at ?? 0, this.ref);
        K = { o, U: P.U, V: P.V, N: [P.U[1] * P.V[2] - P.U[2] * P.V[1], P.U[2] * P.V[0] - P.U[0] * P.V[2], P.U[0] * P.V[1] - P.U[1] * P.V[0]], ext: null };
      } else {
        throw new Error('a sketch needs shape + face, or plane + at');
      }
      this.sketches[k] = { ...K, points: {}, lines: {} };
      return this.sketches[k];
    } catch (e) {
      this.sketches[k] = { error: e.message, points: {}, lines: {} };
      throw e;
    } finally {
      this.busy.delete(key);
    }
  }

  /** Resolve a sketch and everything in it, collecting per-item errors. */
  sketchAll(k) {
    try { this.sketch(k); } catch { return; }
    const def = this.d.sketches[k];
    for (const p of Object.keys(def.points || {})) try { this.sketchPoint(k, p); } catch { /* recorded */ }
    for (const l of Object.keys(def.lines || {})) try { this.sketchLine(k, l); } catch { /* recorded */ }
  }

  /** Sketch point -> {u, v, p (link frame)} */
  sketchPoint(k, name) {
    const K = this.sketch(k);
    const have = K.points[name];
    if (have) { if (have.error) throw new Error(`"${k}.${name}" is broken`); return have; }
    const key = `${k}.${name}`;
    if (this.busy.has(key)) throw new Error(`circular reference through "${key}"`);
    this.busy.add(key);
    try {
      const d = (this.d.sketches[k].points || {})[name];
      if (d === undefined) throw new Error(`no point "${name}" in sketch "${k}"`);
      let u, v;
      if (Array.isArray(d)) {
        if (d.length !== 2) throw new Error('a sketch point is [u, v]');
        [u, v] = d.map((x) => this.num(x));
      } else if (d && d.from !== undefined) { // polar: angle from +u, distance
        const a = this.sketchPoint(k, d.from), ang = this.num(d.angle ?? 0) * Math.PI / 180, r = this.num(d.dist ?? 0);
        u = a.u + r * Math.cos(ang); v = a.v + r * Math.sin(ang);
      } else if (d && d.line !== undefined) { // along a line, then square off it (+offset = left of the line)
        const l = this.sketchLine(k, d.line);
        const t = [Math.cos(l.angle * Math.PI / 180), Math.sin(l.angle * Math.PI / 180)];
        const along = this.num(d.along ?? 0), off = this.num(d.offset ?? 0);
        u = l.a[0] + along * t[0] - off * t[1]; v = l.a[1] + along * t[1] + off * t[0];
      } else {
        throw new Error('a sketch point is [u, v], {from, angle, dist} or {line, along, offset}');
      }
      const out = { u, v, p: add(K.o, add(scale(K.U, u), scale(K.V, v))) };
      K.points[name] = out;
      return out;
    } catch (e) {
      K.points[name] = { error: e.message };
      throw e;
    } finally {
      this.busy.delete(key);
    }
  }

  /** Sketch line -> {a: [u, v], b: [u, v], length, angle (deg from +u)} */
  sketchLine(k, name) {
    const K = this.sketch(k);
    const have = K.lines[name];
    if (have) { if (have.error) throw new Error(`"${k}.${name}" is broken`); return have; }
    const key = `${k}.${name}`;
    if (this.busy.has(key)) throw new Error(`circular reference through "${key}"`);
    this.busy.add(key);
    try {
      const d = (this.d.sketches[k].lines || {})[name];
      if (!d || d.from === undefined || d.to === undefined) throw new Error('a line is {from: point, to: point}');
      const a = this.sketchPoint(k, d.from), b = this.sketchPoint(k, d.to);
      const du = b.u - a.u, dv = b.v - a.v;
      const out = { a: [a.u, a.v], b: [b.u, b.v], length: Math.hypot(du, dv), angle: Math.atan2(dv, du) * 180 / Math.PI };
      K.lines[name] = out;
      return out;
    } catch (e) {
      K.lines[name] = { error: e.message };
      throw e;
    } finally {
      this.busy.delete(key);
    }
  }

  shape(name) {
    if (!(name in this.shapes)) {
      if (this.busy.has(name)) throw new Error(`circular reference through "${name}"`);
      this.busy.add(name);
      const d = this.d.shapes[name];
      let s;
      try {
        s = kindOf(d) === 'mirror' ? this.mirror(d) : this.make(d, name);
        s.aabb = bounds(s);
      } catch (e) {
        s = { error: e.message };
      }
      this.busy.delete(name);
      delete this.partial[name];
      this.shapes[name] = s;
    }
    return this.shapes[name];
  }

  /**
   * Two phases: size + orientation first (published in this.partial[name], so the
   * shape's own position may use them), then position. from/to forms get their
   * size from their position, so they publish nothing early.
   */
  make(d, name) {
    const kind = kindOf(d);
    if (!kind) throw new Error('no shape type (box / sphere / cylinder / capsule / ellipsoid / mesh / mirror)');
    const g = d[kind] || {};
    const s = { kind, R: I3(), cfg: d.cfg || {}, material: d.material };
    const rotate = () => { if (d.rotate) s.R = mulMM(euler(this.vec(d.rotate)), s.R); };
    const publish = () => { this.partial[name] = s; };
    if (kind === 'box') {
      const at = BOX_AT.filter((k) => k in g);
      if (('from' in g) + at.length !== 1 || ('from' in g ? !('to' in g) : !('size' in g))) {
        throw new Error('box needs exactly one of: from+to, min+size, center+size, bottom_center+size, top_center+size');
      }
      if (('from' in g || (at[0] !== 'center' && at.length)) && d.rotate) {
        throw new Error('only center+size boxes can rotate (from/to, min, bottom_center, top_center: unrotated)');
      }
      if ('from' in g) {
        const a = this.vec(g.from), b = this.vec(g.to);
        Object.assign(s, { c: scale(add(a, b), 0.5), half: scale(sub(b, a).map(Math.abs), 0.5) });
        rotate();
      } else {
        s.half = scale(this.vec(g.size), 0.5);
        rotate();
        publish();
        const p = this.vec(g[at[0]]), h = s.half;
        s.c = {
          center: p,
          min: add(p, h),
          bottom_center: [p[0], p[1], p[2] + h[2]], // center of the -z face
          top_center: [p[0], p[1], p[2] - h[2]],    // center of the +z face
        }[at[0]];
      }
    } else if (kind === 'sphere') {
      s.r = this.num(g.diameter) / 2;
      publish();
      s.c = this.vec(g.center);
    } else if (kind === 'ellipsoid') {
      s.half = scale(this.vec(g.size), 0.5);
      rotate();
      publish();
      s.c = this.vec(g.center);
    } else if (kind === 'cylinder' || kind === 'capsule') {
      s.r = this.num(g.diameter) / 2;
      if ('from' in g) {
        const a = this.vec(g.from), b = this.vec(g.to), axis = sub(b, a);
        Object.assign(s, { c: scale(add(a, b), 0.5), R: zTo(axis), length: norm(axis) });
        if (s.length < 1e-12) throw new Error('from and to are the same point');
        rotate();
      } else {
        Object.assign(s, { R: zTo(axisVec(g.axis ?? 'z', (v) => this.vec(v))), length: this.num(g.length) });
        rotate();
        publish();
        s.c = this.vec(g.center);
      }
      if (kind === 'capsule' && s.length < 2 * s.r) throw new Error('capsule length (tip to tip) is shorter than its diameter');
    } else if (kind === 'mesh') {
      rotate();
      Object.assign(s, { c: this.vec(g.center || [0, 0, 0]), file: g.file });
    }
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

  /** Anchor: a name from `points`, an inline [x, y, z], {center_of: shape} or {sketch_point: "sk.p"}. */
  point(p) {
    if (typeof p === 'string') {
      if (!(p in (this.d.points || {}))) throw new Error(`no point "${p}" in link "${this.name}"`);
      p = this.d.points[p];
    }
    if (p && typeof p === 'object' && 'sketch_point' in p) {
      const [k, name, extra] = String(p.sketch_point).split('.');
      if (!name || extra !== undefined) throw new Error('sketch_point looks like "<sketch>.<point>"');
      if (!(k in (this.d.sketches || {}))) throw new Error(`no sketch "${k}"`);
      return this.sketchPoint(k, name).p;
    }
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      if (!('center_of' in p)) throw new Error('a point is [x, y, z], {center_of: shape} or {sketch_point: "sk.p"}');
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
 * Where a joint puts its child link, given the parent link's pose P and the joint value.
 * Returns {pose, anchor (world), axis (world)}. At value 0 the two anchors coincide.
 */
function childPose(j, P, anchor, value, spawn) {
  if (j.type === 'free') {
    const sp = spawn[j.child] || {};
    const pose = { p: evalVec(sp.at || [0, 0, 0]), R: euler(evalVec(sp.rotate || [0, 0, 0])) };
    return { pose, anchor: pose.p };
  }
  const ap = anchor(j.parent, j.anchor_parent), ac = anchor(j.child, j.anchor_child);
  const Rc = euler(evalVec(j.child_rotate || [0, 0, 0]));
  if ((j.type === 'revolute' || j.type === 'prismatic') && j.axis === undefined) throw new Error(`${j.type} joint needs an axis`);
  const a = j.axis !== undefined ? axisVec(j.axis, (v) => evalVec(v)) : [0, 0, 0];
  const Rj = j.type === 'revolute' ? axisAngle(a, value * Math.PI / 180) : I3();
  const slide = j.type === 'prismatic' ? scale(a, value) : [0, 0, 0];
  const RjRc = mulMM(Rj, Rc);
  const pose = { p: add(P.p, mulMV(P.R, sub(add(ap, slide), mulMV(RjRc, ac)))), R: mulMM(P.R, RjRc) };
  return {
    pose,
    anchor: add(P.p, mulMV(P.R, ap)),            // anchor_parent, world
    anchorChild: add(pose.p, mulMV(pose.R, ac)), // anchor_child, world (= anchor unless it slides)
    axis: mulMV(P.R, a),
  };
}

/**
 * All links, resolved lazily so a ref may reach into another link. Cross-link refs are
 * measured in the asking link's frame with the assembly at its REST pose (joint `start`
 * values, free links at their spawn) -- so they never move with the preview slider.
 */
export class AssemblyResolver {
  constructor(doc) {
    this.d = doc;
    this.links = {};
    this.rest = { world: pose0() };
    this.busy = new Set();
    for (const [n, d] of Object.entries(doc.links || {})) this.links[n] = new LinkResolver(n, d, this);
    this.anchor = this.anchor.bind(this);
  }

  anchor(link, p) {
    if (p === undefined || p === null) return [0, 0, 0];
    if (link === 'world') return evalVec(p);
    if (!this.links[link]) throw new Error(`no link "${link}"`);
    return this.links[link].point(p);
  }

  /** A link's frame in the world at the rest pose. Unconnected links sit at the origin. */
  restPose(name) {
    if (this.rest[name]) return this.rest[name];
    if (this.busy.has(name)) throw new Error(`circular reference: the position of link "${name}" depends on itself`);
    this.busy.add(name);
    try {
      const jn = Object.keys(this.d.joints || {}).find((k) => this.d.joints[k]?.child === name);
      const j = jn && this.d.joints[jn];
      let P = pose0();
      if (j) {
        const parent = j.type === 'free' ? pose0() : this.restPose(j.parent);
        P = childPose(j, parent, this.anchor, evalExpr(j.start ?? 0), this.d.scene?.spawn || {}).pose;
      }
      this.rest[name] = P;
      return P;
    } finally {
      this.busy.delete(name);
    }
  }

  /** "<to>.<parts...>" asked from link `from`, measured in `from`'s frame. */
  crossRef(from, to, parts) {
    const L = this.links[to], where = `${to}.${parts.join('.')}`;
    const shapes = L.d.shapes || {}, sketches = L.d.sketches || {};
    const [n, ...rest] = parts;
    // to's frame -> from's frame
    const Pf = this.restPose(from), Pt = this.restPose(to), RfT = transpose(Pf.R);
    const T = { R: mulMM(RfT, Pt.R), p: mulMV(RfT, sub(Pt.p, Pf.p)) };
    const here = (p) => add(T.p, mulMV(T.R, p));
    if (n in shapes) {
      if (rest.length !== 1) throw new Error(`"${where}": a shape ref looks like <link>.<shape>.x_max`);
      const m = rest[0].match(/^([xyz])_(min|mid|max|size)$/);
      if (!m) return L.shapeRef(n, rest[0]); // diameter / length read the same from anywhere
      const s = L.shape(n);
      if (s.error) throw new Error(`"${to}.${n}" is broken`);
      const [lo, hi] = bounds({ ...s, c: here(s.c), R: mulMM(T.R, s.R) }), i = 'xyz'.indexOf(m[1]);
      return { min: lo[i], mid: (lo[i] + hi[i]) / 2, max: hi[i], size: hi[i] - lo[i] }[m[2]];
    }
    if (n in sketches) {
      const [item, leaf] = rest;
      if (rest.length === 2 && /^[xyz]$/.test(leaf) && item in (sketches[n].points || {})) {
        return here(L.sketchPoint(n, item).p)['xyz'.indexOf(leaf)];
      }
      return L.ref([n, ...rest].join('.')); // u, v, face edges, line length / angle: the sketch's own
    }
    throw new Error(`no shape or sketch "${n}" in link "${to}"`);
  }
}

/**
 * Resolve everything. `preview` = {jointName: value} overrides `start` for viewing only.
 * Returns {links, poses, joints, bands}, poses = link frame in the world {p, R}.
 */
export function resolveAssembly(doc, preview = {}) {
  const r = resolveDoc(doc, preview);
  if (doc.mirrors && Object.keys(doc.mirrors).length) r.ghost = resolveMirrors(doc, r, preview);
  return r;
}

/**
 * The links mirrors stand for ("ghosts"): expanded from the mirror-free result `r`, then resolved
 * together with the real assembly. Ghost joints follow their source joint's preview value.
 * -> {links, poses, joints, bands (ghost names only), of: {ghost link: mirror}, jointSource:
 *    {ghost joint: source joint}, names: {mirror: expansion names}, errors: {mirror: message}}
 */
function resolveMirrors(doc, r, preview) {
  const g = { links: {}, poses: {}, joints: {}, bands: {}, of: {}, jointSource: {}, names: {}, errors: {} };
  const full = { ...doc, links: { ...doc.links }, joints: { ...doc.joints }, bands: { ...doc.bands }, scene: { ...doc.scene, spawn: { ...doc.scene?.spawn } } };
  delete full.mirrors;
  const pv = { ...preview };
  const taken = new Set([...Object.keys(doc.links || {}), ...Object.keys(doc.joints || {}), ...Object.keys(doc.bands || {})]);
  for (const mn of Object.keys(doc.mirrors)) {
    try {
      const ex = expandMirror(doc, r, mn);
      const added = [...Object.keys(ex.links), ...Object.keys(ex.joints), ...Object.keys(ex.bands)];
      const clash = added.find((n) => taken.has(n));
      if (clash) throw new Error(`it would make "${clash}", which already exists -- change its rename`);
      for (const n of added) taken.add(n);
      Object.assign(full.links, ex.links);
      Object.assign(full.joints, ex.joints);
      Object.assign(full.bands, ex.bands);
      Object.assign(full.scene.spawn, ex.spawn);
      for (const n of Object.keys(ex.links)) g.of[n] = mn;
      for (const [src, n] of Object.entries(ex.names.joints)) {
        g.jointSource[n] = src;
        if (src in preview) pv[n] = preview[src];
      }
      g.names[mn] = ex.names;
    } catch (e) {
      g.errors[mn] = e.message;
    }
  }
  const rf = resolveDoc(full, pv);
  for (const n of Object.keys(g.of)) { g.links[n] = rf.links[n]; g.poses[n] = rf.poses[n]; }
  for (const n of Object.keys(g.jointSource)) g.joints[n] = rf.joints[n];
  for (const ex of Object.values(g.names)) for (const n of Object.values(ex.bands)) g.bands[n] = rf.bands[n];
  return g;
}

function resolveDoc(doc, preview) {
  const asm = new AssemblyResolver(doc);
  const links = asm.links;
  for (const L of Object.values(links)) L.resolveAll();

  const joints = doc.joints || {};
  const spawn = doc.scene?.spawn || {};
  const poses = { world: pose0() };
  const jr = {}; // joint name -> {anchor (world), axis (world), error}

  const visit = (jname, depth) => {
    const j = joints[jname] || {};
    const { parent, child } = j;
    const info = (jr[jname] = {});
    if (!links[child]) { info.error = `child link "${child}" not found`; return; }
    if (child in poses) { info.error = `link "${child}" already has a parent joint`; return; }
    if (depth > 64) { info.error = 'joint graph is too deep (cycle?)'; return; }
    try {
      const value = jname in preview ? preview[jname] : evalExpr(j.start ?? 0);
      const r = childPose(j, j.type === 'free' ? pose0() : poses[parent], asm.anchor, value, spawn);
      poses[child] = r.pose;
      info.anchor = r.anchor;
      if (r.anchorChild) info.anchorChild = r.anchorChild;
      if (r.axis) info.axis = r.axis;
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
        return add(P.p, mulMV(P.R, asm.anchor(e.link, e.point)));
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
