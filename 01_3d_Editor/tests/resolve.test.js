import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadYaml, dumpYaml } from '../src/model/yamlio.js';
import { resolveAssembly } from '../src/model/resolve.js';

const text = readFileSync(new URL('./fixtures/teeter_totter.yaml', import.meta.url), 'utf8');
const close = (a, b) => a.every((x, i) => Math.abs(x - b[i]) < 1e-9);

test('teeter_totter: every link passes its check.bbox (port matches the Python loader)', () => {
  const r = resolveAssembly(loadYaml(text));
  for (const [name, L] of Object.entries(r.links)) {
    for (const [s, sh] of Object.entries(L.shapes)) assert.ok(!sh.error, `${name}.${s}: ${sh.error}`);
    assert.ok(L.check.ok, `${name}: ${JSON.stringify(L.check)}`);
  }
});

test('teeter_totter: joint poses', () => {
  const r = resolveAssembly(loadYaml(text));
  assert.ok(close(r.poses.base.p, [0, 0, 0]));
  assert.ok(close(r.poses.ramp.p, [-0.3125, 14.375, 11.25]), String(r.poses.ramp.p));
  assert.ok(close(r.poses.box.p, [11.25, 14.75, 7.25]), String(r.poses.box.p));
  assert.ok(close(r.poses.ball.p, [2, 14.75, 15.8125]));
  assert.ok(!r.bands.rope.error && !r.bands.rubber_band.error);
  // preview a revolute value: ramp rotates about the pivot, pivot stays put
  const r2 = resolveAssembly(loadYaml(text), { ramp_pivot: 30 });
  assert.ok(close(r2.joints.ramp_pivot.anchor, [6, 14.75, 11.75]));
  assert.ok(!close(r2.poses.ramp.p, r.poses.ramp.p));
});

test('round trip: load -> dump -> load is identical', () => {
  const a = loadYaml(text);
  const out = dumpYaml(a, 'Teeter-totter');
  const b = loadYaml(out);
  assert.deepEqual(b, a);
  assert.ok(out.includes('box: {from: [0, 0, 0], to: [16, 21, "3/4"]}'));
  assert.ok(out.includes('axis: y'));
});

test('dump: exponents PyYAML can read', () => {
  const out = dumpYaml({ a: 1e21, b: 2.5e-7, c: 10000 });
  assert.match(out, /a: 1\.0e\+21/);
  assert.match(out, /b: 2\.5e-7/);
  assert.match(out, /c: 10000/);
});

test('errors are per shape, not fatal', () => {
  const doc = { links: { L: { shapes: {
    a: { box: { from: [0, 0, 0], to: [1, 1, 1] } },
    b: { box: { from: ['c.x_max', 0, 0], to: [2, 1, 1] } },
    c: { box: { from: ['b.x_max', 0, 0], to: [2, 1, 1] } },
    e: { ellipsoid: { center: [0, 0, 0], size: [2, 4, 6] }, rotate: [0, 0, 90] },
  } } } };
  const r = resolveAssembly(doc);
  assert.ok(!r.links.L.shapes.a.error);
  assert.ok(r.links.L.shapes.b.error && r.links.L.shapes.c.error);
  assert.ok(close(r.links.L.shapes.e.aabb[1], [2, 1, 3]), String(r.links.L.shapes.e.aabb[1]));
});

test('shape dimension refs and sketches', () => {
  const doc = { links: { L: {
    shapes: {
      plate: { box: { from: [0, 0, 0], to: [16, 10, '3/4'] } },
      tilt: { box: { center: [0, 20, 0], size: [4, 2, 1] }, rotate: [0, 0, 90] },
      shaft: { cylinder: { center: [0, 0, 5], axis: 'z', length: 4, diameter: 1 } },
      pin: { cylinder: { center: ['top.h1.x', 'top.h1.y', 'top.h1.z + shaft.length / 2'], axis: 'z', length: 'shaft.length', diameter: 'shaft.diameter / 2' } },
    },
    sketches: {
      top: {
        shape: 'plate', face: '+z',
        points: {
          h1: ['top.u_min + 2', 'top.v_max - 1'],
          h2: ['top.h1.u + 3', 'top.h1.v'],
          h3: { from: 'h1', angle: 90, dist: 2 },
          h4: { line: 'l1', along: 1, offset: 1 },
        },
        lines: { l1: { from: 'h1', to: 'h2' } },
      },
      side: { shape: 'tilt', face: '+x', points: { a: [0, 0] } },
      wall: { plane: 'xz', at: 3, points: { b: [1, 2] } },
      cap: { shape: 'shaft', face: '-z', points: { c: ['cap.u_max', 0] } },
      bad: { shape: 'pin', face: '+x' },
    },
    points: { hook: { sketch_point: 'top.h2' } },
  } } };
  const L = resolveAssembly(doc).links.L;
  assert.equal(L.ref('plate.x_size'), 16);
  assert.equal(L.ref('shaft.length'), 4);
  assert.equal(L.ref('shaft.diameter'), 1);
  assert.throws(() => L.ref('plate.diameter'), /x_size/);
  // plate top face: centre (8, 5, 3/4), u = +x, v = +y, edges +-8 / +-5
  assert.ok(close(L.sketches.top.points.h1.p, [-8 + 2 + 8, 5 - 1 + 5, 0.75]), String(L.sketches.top.points.h1.p));
  assert.ok(close(L.sketches.top.points.h2.p, [5, 9, 0.75]));
  assert.ok(close(L.sketches.top.points.h3.p, [2, 11, 0.75]));
  assert.ok(close(L.sketches.top.points.h4.p, [3, 10, 0.75]));
  assert.equal(L.ref('top.l1.length'), 3);
  assert.equal(L.ref('top.l1.angle'), 0);
  assert.ok(close(L.points.hook.p, [5, 9, 0.75]));
  assert.ok(close(L.shapes.pin.c, [2, 9, 2.75]) && L.shapes.pin.r === 0.25);
  // rotated box: its own +x face now faces world +y
  assert.ok(close(L.sketches.side.N, [0, 1, 0]) && close(L.sketches.side.points.a.p, [0, 20 + 2, 0]), String(L.sketches.side.points.a.p));
  assert.ok(close(L.sketches.wall.points.b.p, [1, 3, 2]));
  assert.ok(close(L.sketches.cap.points.c.p, [0.5, 0, 3]), String(L.sketches.cap.points.c.p));
  assert.match(L.sketches.bad.error, /no flat/);
});

test('sketch cycles are reported, not fatal', () => {
  const doc = { links: { L: {
    shapes: { a: { box: { from: [0, 0, 0], to: ['k.p.u', 1, 1] } } },
    sketches: { k: { shape: 'a', face: '+z', points: { p: [1, 1] } } },
  } } };
  const L = resolveAssembly(doc).links.L;
  assert.ok(L.shapes.a.error, 'shape a should be broken');
  assert.ok(L.sketches.k.error, 'sketch k should be broken');
});

test('dump: sketches read like the hand-written style and round-trip', () => {
  const doc = { schema_version: 2, links: { L: {
    shapes: { plate: { box: { from: [0, 0, 0], to: [16, 10, '3/4'] } } },
    points: { hook: { sketch_point: 'top.h1' } },
    sketches: { top: { lines: { l1: { from: 'h1', to: 'h2' } }, shape: 'plate', face: '+z', points: { h1: ['top.u_min + 2', 1], h2: [3, 1] } } },
  } } };
  const out = dumpYaml(doc);
  assert.match(out, /    sketches:\n      top:\n        shape: plate\n        face: "\+z"\n        points:\n          h1: \["top.u_min \+ 2", 1\]/);
  assert.match(out, /        lines:\n          l1: \{from: h1, to: h2\}/);
  assert.ok(out.indexOf('sketches:') < out.indexOf('    points:\n      hook'));
  assert.deepEqual(loadYaml(out), doc);
});

test('sketch_demo fixture (cross-checked against the Python loader): resolves clean and round-trips', () => {
  const t = readFileSync(new URL('./fixtures/sketch_demo.yaml', import.meta.url), 'utf8');
  const doc = loadYaml(t);
  const r = resolveAssembly(doc);
  for (const [ln, L] of Object.entries(r.links)) {
    for (const [n, s] of Object.entries(L.shapes)) assert.ok(!s.error, `${ln}.${n}: ${s.error}`);
    for (const [k, K] of Object.entries(L.sketches)) {
      assert.ok(!K.error, `${ln}.${k}: ${K.error}`);
      for (const [p, P] of Object.entries(K.points)) assert.ok(!P.error, `${k}.${p}: ${P.error}`);
    }
    for (const [p, P] of Object.entries(L.points)) assert.ok(!P.error, `${ln}.${p}: ${P.error}`);
  }
  // hip anchor = the sketch hole on top of the plate: (-3 + 1.5, 2 - 0.75, 0.75)
  assert.ok(close(r.links.pelvis.points.hip_l.p, [-1.5, 1.25, 0.75]));
  assert.deepEqual(loadYaml(dumpYaml(doc)), doc);
});

test('a shape may use its own size (not its position) while placing itself', () => {
  const doc = { links: { L: { shapes: {
    box: { box: { from: [0, 0, 2], to: [4, 4, 3] } },
    // the expression from the bug report: hang the cylinder's center half a diameter under the box
    cylinder: { cylinder: { center: [2, 2, 'box.z_min-cylinder.diameter/2'], axis: 'x', length: 2, diameter: 1 } },
    stand: { cylinder: { center: [6, 0, 'stand.length / 2'], axis: 'z', length: 3, diameter: 1 } },
    tilted: { box: { center: [0, 9, 'tilted.z_size / 2'], size: [2, 2, 2] }, rotate: [45, 0, 0] },
    ball: { sphere: { center: [0, 0, 'ball.diameter'], diameter: 2 } },
    egg: { ellipsoid: { min: [0, 0, 0] } }, // (bad form, still reported per shape)
    loop: { box: { center: [0, 0, 'loop.z_max'], size: [1, 1, 1] } },
    corners: { box: { from: [0, 0, 0], to: [1, 1, 'corners.x_size'] } },
  } } } };
  const S = resolveAssembly(doc).links.L.shapes;
  assert.ok(close(S.cylinder.c, [2, 2, 1.5]), JSON.stringify(S.cylinder));
  assert.ok(close(S.stand.aabb[0].slice(2), [0]) && close(S.stand.aabb[1].slice(2), [3]));
  assert.ok(Math.abs(S.tilted.aabb[0][2]) < 1e-9, String(S.tilted.aabb[0])); // rotated: sits exactly on z = 0
  assert.ok(close(S.ball.c, [0, 0, 2]));
  assert.match(S.loop.error, /own position/);
  assert.match(S.corners.error, /from\/to/);
});
