import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadYaml, dumpYaml } from '../src/model/yamlio.js';
import { resolveAssembly, bounds, toWorld } from '../src/model/resolve.js';
import { applyMirror, expandMirror, mirrorName, defaultMirror } from '../src/model/mirror.js';
import { renameLink, renameShape, deleteLink, validate, topNames } from '../src/model/doc.js';
import { mulMM } from '../src/model/math3.js';

const load = () => loadYaml(readFileSync(new URL('./fixtures/mirror_leg.yaml', import.meta.url), 'utf8'));
const worldBoxes = (L, P) => Object.fromEntries(Object.entries(L.shapes).map(([n, s]) => [n, bounds({ ...s, c: toWorld(P, s.c), R: mulMM(P.R, s.R) })]));
const swap = (n) => n.replace('Left', 'Right').replace('left', 'right');

/** Worst |difference| between the left leg and the mirror image (across world y = 0) of the right one. */
function mirrorError(r, links, poses) {
  let worst = 0;
  for (const [src, cp] of Object.entries(r.ghost?.names.right_leg.links || {})) {
    const a = worldBoxes(r.links[src], r.poses[src]), b = worldBoxes(links[cp], poses[cp]);
    for (const [n, [lo, hi]] of Object.entries(a)) {
      const [lo2, hi2] = b[swap(n)];
      worst = Math.max(worst, ...[lo[0] - lo2[0], hi[0] - hi2[0], lo[2] - lo2[2], hi[2] - hi2[2], lo[1] + hi2[1], hi[1] + lo2[1]].map(Math.abs));
    }
  }
  return worst;
}

test('mirror: the copy is the exact mirror image, also while joints are previewed', () => {
  const doc = load();
  for (const pv of [{}, { J01_hip_rotate_joint: 25, J02_Left_Femur_to_Hip: -40, J03_Left_Shin_joint: 60, L05_Ankle2_joint: 20 }]) {
    const r = resolveAssembly(doc, pv);
    assert.deepEqual(r.ghost.errors, {});
    assert.deepEqual(Object.values(r.ghost.names.right_leg.links), ['L01_Right_Hip', 'L02_Right_Femur', 'L03_Right_Shin', 'L04_Ankle1_copy', 'L05_Ankle2_copy']);
    assert.ok(mirrorError(r, r.ghost.links, r.ghost.poses) < 1e-12);
  }
  assert.deepEqual(validate(doc, resolveAssembly(doc)).filter((p) => p.level === 'error'), []);
});

test('mirror: axes flip so the same joint value moves the copy as a mirror image', () => {
  const doc = load(), r = resolveAssembly(doc);
  const j = expandMirror(doc, r, 'right_leg', { exact: false }).joints;
  assert.equal(j.J01_hip_rotate_joint_copy.axis, '-z'); // z is in the mirror plane: the turn reverses
  assert.equal(j.J02_Right_Femur_to_Hip.axis, 'y');      // y is normal to it: it doesn't
  assert.equal(j.L05_Ankle2_joint_copy.axis, '-x');
  assert.deepEqual(j.J01_hip_rotate_joint_copy.anchor_parent, [-1, -3, '21-13/16']);
});

test('mirror: Apply makes real links with the same geometry, and drops the mirror', () => {
  const doc = load(), r0 = resolveAssembly(doc);
  applyMirror(doc, r0, 'right_leg');
  assert.equal(doc.mirrors, undefined);
  assert.ok(doc.links.L01_Right_Hip && doc.joints.J02_Right_Femur_to_Hip);
  const r = resolveAssembly(doc);
  assert.equal(r.ghost, undefined);
  r.ghost = r0.ghost; // reuse the name map
  assert.ok(mirrorError(r, r.links, r.poses) < 1e-9);
  assert.deepEqual(validate(doc, r).filter((p) => p.level === 'error'), []);
  // applying again would clash
  doc.mirrors = { right_leg: { source: 'L01_Left_Hip', plane: 'y', rename: { Left: 'Right' } } };
  assert.throws(() => applyMirror(doc, resolveAssembly(doc), 'right_leg'), /already exists/);
  assert.match(validate(doc, resolveAssembly(doc)).find((p) => p.sel?.type === 'mirror').msg, /already exists/);
});

test('mirror: renames and deletes keep it pointing at the right things', () => {
  const doc = load();
  renameLink(doc, 'L01_Left_Hip', 'L01_Left_Hip2');
  assert.equal(doc.mirrors.right_leg.source, 'L01_Left_Hip2');
  renameShape(doc, 'L00_Torso', 'S00_Main_Torso', 'S00_Torso');
  assert.equal(doc.mirrors.right_leg.at, 'S00_Torso.y_mid'); // `at` is measured in the source's parent
  assert.deepEqual(resolveAssembly(doc).ghost.errors, {});
  assert.ok(topNames(doc).includes('L01_Right_Hip2'), 'copy names are taken');
  deleteLink(doc, 'L01_Left_Hip2');
  assert.equal(doc.mirrors, undefined);
});

test('mirror: names, defaults, YAML round trip', () => {
  assert.equal(mirrorName({ rename: { Left: 'Right' } }, 'L01_Left_Hip'), 'L01_Right_Hip');
  assert.equal(mirrorName({ rename: { Left: 'Right' } }, 'J04_Ankle1'), 'J04_Ankle1_copy');
  assert.deepEqual(defaultMirror('L01_Left_Hip').rename, { Left: 'Right', left: 'right' });
  assert.equal(defaultMirror('arm').rename, undefined);
  const doc = load();
  assert.deepEqual(loadYaml(dumpYaml(doc)), doc);
});
