import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAssembly } from '../src/model/resolve.js';
import { renameShape, renameLink, renameSketchItemDoc, validate } from '../src/model/doc.js';

const close = (a, b, tol = 1e-9) => a.every((x, i) => Math.abs(x - b[i]) < tol);
const mk = () => ({
  schema_version: 2, units: { length: 'in', angle: 'deg' },
  links: {
    base: {
      shapes: { plate: { box: { from: [0, 0, 0], to: [16, 10, 1] } } },
      sketches: { top: { shape: 'plate', face: '+z', points: { h1: ['top.u_min + 2', 'top.v_max - 1'] } } },
    },
    // free link, spawned 10 in along x and turned 90 deg about z
    arm: {
      shapes: {
        // arm's +x is world +y and arm's +y is world -x. Measured in ARM's frame the plate spans
        // x 0..10 and y -6..10, so base's world-x = 16 face is arm's y_min = -6
        stub: { box: { center: ['base.plate.x_max', 'base.plate.y_min', 0], size: [1, 1, 1] } },
        peg: { cylinder: { center: ['base.top.h1.x', 'base.top.h1.y', 'base.top.h1.z'], axis: 'z', length: 'base.plate.z_size', diameter: 1 } },
      },
    },
    lid: { shapes: { cap: { box: { center: [0, 0, 0], size: ['base.plate.x_size', 'arm.peg.diameter', 1] } } } },
  },
  joints: {
    base_free: { type: 'free', parent: 'world', child: 'base' },
    arm_free: { type: 'free', parent: 'world', child: 'arm' },
    lid_hinge: { type: 'revolute', parent: 'base', child: 'lid', anchor_parent: [0, 0, 5], anchor_child: [0, 0, 0], axis: 'z', start: 90 },
  },
  scene: { spawn: { base: { at: [0, 0, 0] }, arm: { at: [10, 0, 0], rotate: [0, 0, 90] } } },
});

test('cross-link refs are measured in the asking link\'s frame', () => {
  const r = resolveAssembly(mk());
  const A = r.links.arm.shapes;
  assert.ok(!A.stub.error, A.stub.error);
  assert.ok(close(A.stub.c, [10, -6, 0]), String(A.stub.c));
  // sketch point h1 (world 2, 9, 1) in the arm frame: x' = 9, y' = -(2 - 10) = 8, z = 1
  assert.ok(close(A.peg.c, [9, 8, 1]), String(A.peg.c));
  assert.equal(A.peg.length, 1);
  // the world position of the peg really is the hole
  const P = r.poses.arm;
  const w = [0, 1, 2].map((i) => P.p[i] + P.R[i][0] * A.peg.c[0] + P.R[i][1] * A.peg.c[1] + P.R[i][2] * A.peg.c[2]);
  assert.ok(close(w, [2, 9, 1]), String(w));
  // sizes measured in lid's frame: lid is turned 90 deg by its joint start, so base's x_size (16)
  // is along lid's y; base.plate.x_size asked from lid = the envelope along LID's x = 10
  assert.ok(close(r.links.lid.shapes.cap.half, [5, 0.5, 0.5]), String(r.links.lid.shapes.cap.half));
});

test('preview does not move cross-link geometry (refs use the rest pose)', () => {
  const a = resolveAssembly(mk()), b = resolveAssembly(mk(), { lid_hinge: 0 });
  assert.ok(close(a.links.lid.shapes.cap.half, b.links.lid.shapes.cap.half));
});

test('loops across links are reported, not fatal', () => {
  const doc = mk();
  doc.links.base.shapes.plate = { box: { from: [0, 0, 0], to: ['arm.stub.x_max', 10, 1] } }; // plate <- stub <- plate
  const r = resolveAssembly(doc);
  assert.match(r.links.arm.shapes.stub.error + r.links.base.shapes.plate.error, /circular|broken/);

  // pose loop: lid's position depends on base's anchor point, which depends on lid
  const d2 = mk();
  d2.links.base.points = { hinge: ['lid.cap.x_max', 0, 5] };
  d2.joints.lid_hinge.anchor_parent = 'hinge';
  const r2 = resolveAssembly(d2);
  assert.ok(r2.links.base.points.hinge.error || r2.links.lid.shapes.cap.error, 'expected a loop error');
});

test('renames follow cross-link refs; name clashes are flagged', () => {
  const doc = mk();
  renameShape(doc, 'base', 'plate', 'deck');
  assert.equal(doc.links.arm.shapes.stub.box.center[1], 'base.deck.y_min');
  assert.equal(doc.links.base.sketches.top.shape, 'deck');
  renameSketchItemDoc(doc, 'base', 'top', 'points', 'h1', 'hole');
  assert.equal(doc.links.arm.shapes.peg.cylinder.center[0], 'base.top.hole.x');
  renameLink(doc, 'base', 'frame');
  assert.equal(doc.links.lid.shapes.cap.box.size[0], 'frame.deck.x_size');
  const r = resolveAssembly(doc);
  assert.ok(!r.links.arm.shapes.peg.error && close(r.links.arm.shapes.peg.c, [9, 8, 1]));
  doc.links.lid.shapes.arm = { sphere: { center: [0, 0, 0], diameter: 1 } };
  assert.ok(validate(doc, resolveAssembly(doc)).some((p) => p.level === 'warn' && /same name as link "arm"/.test(p.msg)));
  // a shape named after its OWN link is fine (the teeter-totter's ball.ball)
  doc.links.lid.shapes.lid = { sphere: { center: [0, 0, 0], diameter: 1 } };
  assert.ok(!validate(doc, resolveAssembly(doc)).some((p) => /same name as link "lid"/.test(p.msg)));
});

test('crosslink fixture (cross-checked against the Python loader) resolves clean and round-trips', async () => {
  const { readFileSync } = await import('node:fs');
  const { loadYaml, dumpYaml } = await import('../src/model/yamlio.js');
  const doc = loadYaml(readFileSync(new URL('./fixtures/crosslink.yaml', import.meta.url), 'utf8'));
  const r = resolveAssembly(doc);
  for (const [ln, L] of Object.entries(r.links)) for (const [n, s] of Object.entries(L.shapes)) assert.ok(!s.error, `${ln}.${n}: ${s.error}`);
  assert.equal(validate(doc, r).filter((p) => p.level === 'error').length, 0);
  assert.deepEqual(loadYaml(dumpYaml(doc)), doc);
});

test('align to a shape in another link writes a cross-link ref', async () => {
  const { alignShape } = await import('../src/model/ops.js');
  const doc = {
    links: {
      pelvis: { shapes: { hip_plate: { box: { from: [-3, -2, 0], to: [3, 2, '3/4'] } } } },
      leg: { shapes: { thigh: { capsule: { center: [0, 0, 0], axis: 'z', length: 6, diameter: 1 } } } },
    },
    joints: { p: { type: 'free', parent: 'world', child: 'pelvis' }, l: { type: 'free', parent: 'world', child: 'leg' } },
    scene: { spawn: { pelvis: { at: [0, 0, 8] }, leg: { at: [6, 0, 0] } } },
  };
  const L = resolveAssembly(doc).links.leg;
  // thigh top (z_max) flush with the plate's underside (z_min)
  const d = alignShape(doc.links.leg.shapes.thigh, L.shapes.thigh, 'z', 'max', 'pelvis.hip_plate', null, 'min', L.ref);
  assert.deepEqual(d.capsule.center, [0, 0, 'pelvis.hip_plate.z_min - 3']);
  doc.links.leg.shapes.thigh = d;
  const r = resolveAssembly(doc);
  assert.equal(r.poses.leg.p[2] + r.links.leg.shapes.thigh.aabb[1][2], 8);
});

test('renaming a shape reaches joint anchors, band points and self-prefixed refs', () => {
  const d = mk();
  d.links.base.shapes.rib = { box: { center: ['base.plate.x_mid', 0, 0], size: [1, 1, 1] } }; // own link, written with its prefix
  d.joints.lid_hinge.anchor_parent = ['plate.x_max', 'plate.y_mid', 'plate.z_max'];
  d.bands = { b1: { a: { link: 'base', point: ['plate.x_min', 0, 0] }, b: { link: 'arm', point: ['base.plate.x_max', 0, 0] }, rest_length: 1, stiffness: 1 } };
  renameShape(d, 'base', 'plate', 'slab');
  assert.deepEqual(d.links.base.shapes.rib.box.center, ['base.slab.x_mid', 0, 0]);
  assert.deepEqual(d.joints.lid_hinge.anchor_parent, ['slab.x_max', 'slab.y_mid', 'slab.z_max']);
  assert.deepEqual(d.bands.b1.a.point, ['slab.x_min', 0, 0]);
  assert.deepEqual(d.bands.b1.b.point, ['base.slab.x_max', 0, 0]);
  const r = resolveAssembly(d);
  // the lid's rest pose needs the anchor; a stale anchor would make every ref from the lid fail
  assert.ok(Number.isFinite(r.links.lid.ref('base.slab.x_max')));
  for (const L of Object.values(r.links)) for (const [n, s] of Object.entries(L.shapes)) assert.ok(!s.error, `${n}: ${s.error}`);
});

test('renaming a link leaves a same-named local shape alone', () => {
  const d = mk();
  d.links.lid.shapes.base = { box: { center: [0, 0, 0], size: [1, 1, 1] } };
  d.links.lid.shapes.knob = { sphere: { center: [0, 0, 'base.z_max'], diameter: 1 } }; // the local "base"
  d.joints.lid_hinge.anchor_parent = ['plate.x_max', 0, 0];
  renameLink(d, 'base', 'frame');
  assert.equal(d.links.lid.shapes.knob.sphere.center[2], 'base.z_max');
  assert.deepEqual(d.links.arm.shapes.stub.box.center, ['frame.plate.x_max', 'frame.plate.y_min', 0]);
  assert.equal(d.joints.lid_hinge.parent, 'frame');
});
