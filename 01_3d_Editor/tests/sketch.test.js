import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAssembly } from '../src/model/resolve.js';
import { splitOffset } from '../src/model/expr.js';
import { dimToRef, dimToLine, lineToPolar, pointDims, setDim, uvOf } from '../src/model/sketch.js';

const close = (a, b) => a.every((x, i) => Math.abs(x - b[i]) < 1e-9);
const mk = () => ({ links: { L: {
  shapes: { plate: { box: { from: [0, 0, 0], to: [16, 10, '3/4'] } } },
  sketches: { top: { shape: 'plate', face: '+z', points: { a: [-5, 2], b: [1, 3], c: [4, -2] }, lines: { l: { from: 'a', to: 'b' } } } },
} } });

test('splitOffset', () => {
  const L = resolveAssembly(mk()).links.L;
  assert.deepEqual(splitOffset('top.u_min + 2', L.ref), { base: 'top.u_min', off: 2 });
  assert.deepEqual(splitOffset('top.a.u - 1-1/2', L.ref), { base: 'top.a.u', off: -1.5 });
  assert.deepEqual(splitOffset('top.a.u', L.ref), { base: 'top.a.u', off: 0 });
  assert.deepEqual(splitOffset('3/4'), { base: null, off: 0.75 });
  assert.deepEqual(splitOffset('top.a.u * 2 - 1', L.ref), { base: 'top.a.u * 2', off: -1 });
});

test('dimension a point from an edge and from another point, then edit it', () => {
  const doc = mk();
  let L = resolveAssembly(doc).links.L;
  const K = L.sketches.top;
  const P = K.points.b;
  // b.u from the left edge (u_min = -8): 9 in
  let def = dimToRef(doc.links.L.sketches.top.points.b, 0, 'top.u_min', -8, P.u);
  assert.deepEqual(def, ['top.u_min + 9', 3]);
  // b.v from point a: 1 above
  def = dimToRef(def, 1, 'top.a.v', K.points.a.v, P.v);
  assert.deepEqual(def, ['top.u_min + 9', 'top.a.v + 1']);
  doc.links.L.sketches.top.points.b = def;
  L = resolveAssembly(doc).links.L;
  const dims = pointDims(L.sketches.top, def, L.sketches.top.points.b, L.ref, () => null);
  assert.deepEqual(dims.map((d) => [d.kind, d.value, d.text]), [['u', 9, 9], ['v', 1, 1]].map(([k, v, t]) => [k, v, String(t)]));
  assert.deepEqual(setDim(def, dims[0], '10-1/2'), ['top.u_min + 10-1/2', 'top.a.v + 1']);
  assert.deepEqual(setDim(def, dims[1], 'top.l.length'), ['top.u_min + 9', 'top.a.v + top.l.length']);
  // moving a moves b's v with it
  doc.links.L.sketches.top.points.a = [-5, 4];
  assert.ok(close([resolveAssembly(doc).links.L.sketches.top.points.b.v], [5]));
});

test('along-a-line and polar placements', () => {
  const doc = mk();
  const L = resolveAssembly(doc).links.L;
  const K = L.sketches.top, l = K.lines.l, c = K.points.c;
  const d = dimToLine('l', l, c.u, c.v);
  doc.links.L.sketches.top.points.c = d;
  const L2 = resolveAssembly(doc).links.L;
  const c2 = L2.sketches.top.points.c;
  assert.ok(Math.abs(c2.u - 4) < 1e-5 && Math.abs(c2.v + 2) < 1e-5, JSON.stringify(d)); // 6-decimal rounding
  const K2 = lineToPolar(doc.links.L.sketches.top, 'l', l);
  assert.equal(K2.points.b.from, 'a');
  doc.links.L.sketches.top = K2;
  const L3 = resolveAssembly(doc).links.L;
  assert.ok(Math.abs(L3.sketches.top.points.b.u - 1) < 1e-4 && Math.abs(L3.sketches.top.points.b.v - 3) < 1e-4);
  assert.ok(close(uvOf(K, K.points.b.p), [1, 3]));
});
