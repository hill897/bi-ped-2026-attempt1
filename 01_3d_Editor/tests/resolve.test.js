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
