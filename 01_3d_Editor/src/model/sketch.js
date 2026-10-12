// Sketch editing: "driving dimensions" without a solver. Every sketch point is
// placed by expressions; a dimension is just "<reference> + <distance>" on one of
// its coordinates, or a polar / along-a-line placement. Editing a dimension
// rewrites the distance and keeps the reference.

import { evalExpr, exprPlus, formatLen, formatAngle, splitOffset, hasRef, parseField } from './expr.js';

const clone = (o) => JSON.parse(JSON.stringify(o));

/** Names used by shapes and sketches in a link (they share the ref namespace). */
export const linkItemNames = (L) => [...Object.keys(L?.shapes || {}), ...Object.keys(L?.sketches || {})];

/** Names a new shape / sketch in `link` can't use: its siblings, and other links' names (they'd hide those links from refs). */
export const takenNames = (doc, link) => [...linkItemNames(doc.links?.[link]), ...Object.keys(doc.links || {}).filter((n) => n !== link)];

/** Every shape / sketch name in the file (a link may not take one). */
export const allItemNames = (doc) => Object.values(doc.links || {}).flatMap(linkItemNames);

export function nextName(prefix, taken) {
  const set = new Set(taken);
  for (let i = 1; ; i++) if (!set.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

/** World/link point -> sketch (u, v). K = resolved sketch, p = link-frame point. */
export function uvOf(K, p) {
  const d = [p[0] - K.o[0], p[1] - K.o[1], p[2] - K.o[2]];
  return [d[0] * K.U[0] + d[1] * K.U[1] + d[2] * K.U[2], d[0] * K.V[0] + d[1] * K.V[1] + d[2] * K.V[2]];
}

export const uvToLink = (K, u, v) => [0, 1, 2].map((i) => K.o[i] + u * K.U[i] + v * K.V[i]);

/**
 * Pin coordinate `axis` (0 = u, 1 = v) of a cartesian point to a reference, keeping
 * where it is: "sk.u_min + 2", "sk.h1.u - 1-1/2", or a plain number from the origin.
 */
export function dimToRef(pointDef, axis, baseText, baseVal, curVal) {
  if (!Array.isArray(pointDef)) throw new Error('this point is placed polar / along a line -- switch it to u, v first');
  const out = [...pointDef];
  out[axis] = baseText ? exprPlus(baseText, curVal - baseVal) : formatLen(curVal);
  return out;
}

/** Re-place a point along `line` + square off it, keeping where it is. */
export function dimToLine(lineName, line, u, v) {
  const a = (line.angle * Math.PI) / 180, t = [Math.cos(a), Math.sin(a)];
  const du = u - line.a[0], dv = v - line.a[1];
  return { line: lineName, along: formatLen(du * t[0] + dv * t[1]), offset: formatLen(-du * t[1] + dv * t[0]) };
}

/** Dimension a line by its length and angle: its `to` point becomes polar from `from`. */
export function lineToPolar(sketchDef, lineName, line) {
  const K = clone(sketchDef), l = K.lines[lineName];
  K.points[l.to] = { from: l.from, angle: formatAngle(line.angle), dist: formatLen(line.length) };
  return K;
}

/** Switch a point back to plain [u, v] numbers at its current place. */
export const toCartesian = (u, v) => [formatLen(u), formatLen(v)];

/**
 * The dimensions shown for a point, each with what to rewrite when it is edited.
 * Returns [{kind: 'u'|'v'|'angle'|'dist'|'along'|'offset', from: [u, v], to: [u, v], value, text, field}]
 *   field = path inside the point def to rewrite, text = what goes in the edit box
 */
export function pointDims(K, def, P, ref, refPos) {
  const dims = [];
  if (Array.isArray(def)) {
    [0, 1].forEach((axis) => {
      const v = def[axis];
      if (v === undefined || !hasRef(v)) return; // plain numbers are "free" placement, not drawn
      const { base, off } = splitOffset(v, ref);
      let baseVal;
      try { baseVal = evalExpr(base, ref); } catch { return; }
      const here = [P.u, P.v];
      const from = [...here];
      from[axis] = baseVal;
      // where the base sits along the other axis (for a point ref, draw from that point)
      const bp = refPos(base);
      dims.push({ kind: axis ? 'v' : 'u', from, to: here, basePt: bp, value: off, text: off === 0 ? '0' : String(formatLen(Math.abs(off))), field: [axis], base, sign: off < 0 ? -1 : 1 });
    });
  } else if (def && def.from !== undefined) {
    const A = K.points[def.from];
    if (A && !A.error) {
      dims.push({ kind: 'dist', from: [A.u, A.v], to: [P.u, P.v], value: evalExpr(def.dist ?? 0, ref), text: String(def.dist ?? 0), field: ['dist'] });
      dims.push({ kind: 'angle', from: [A.u, A.v], to: [P.u, P.v], value: evalExpr(def.angle ?? 0, ref), text: String(def.angle ?? 0), field: ['angle'] });
    }
  } else if (def && def.line !== undefined) {
    const l = K.lines[def.line];
    if (l && !l.error) {
      const a = (l.angle * Math.PI) / 180, t = [Math.cos(a), Math.sin(a)];
      const along = evalExpr(def.along ?? 0, ref);
      const foot = [l.a[0] + along * t[0], l.a[1] + along * t[1]];
      dims.push({ kind: 'along', from: l.a, to: foot, value: along, text: String(def.along ?? 0), field: ['along'] });
      dims.push({ kind: 'offset', from: foot, to: [P.u, P.v], value: evalExpr(def.offset ?? 0, ref), text: String(def.offset ?? 0), field: ['offset'] });
    }
  }
  return dims;
}

/** Apply an edited dimension. `typed` is what the user typed in the box. */
export function setDim(def, dim, typed) {
  const out = clone(def);
  const val = parseField(typed);
  if (dim.kind === 'u' || dim.kind === 'v') {
    // a plain distance keeps the side the point is on; anything else is used as written
    if (typeof val === 'number' || !hasRef(val)) {
      const d = evalExpr(val);
      out[dim.field[0]] = exprPlus(dim.base, dim.sign * d); // typing a negative flips sides
    } else {
      out[dim.field[0]] = `${dim.base} + ${val}`;
    }
  } else {
    out[dim.field[0]] = val;
  }
  return out;
}
