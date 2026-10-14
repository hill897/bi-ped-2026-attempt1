import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAssembly } from '../src/model/resolve.js';
import { translateShape, alignShape, resizeShape, rotateShape, reframeShape, convertBoxForm, linkValue } from '../src/model/ops.js';
import { axisAngle } from '../src/model/math3.js';

const close = (a, b) => a.every((x, i) => Math.abs(x - b[i]) < 1e-9);
const mk = () => ({ links: { L: { shapes: {
  plate: { box: { from: [0, 0, 0], to: [16, 21, '3/4'] } },
  wall: { box: { from: ['plate.x_max - 3/4', 0, 'plate.z_max'], to: ['plate.x_max', 21, 'plate.z_max + 17'] } },
  pin: { cylinder: { center: [3, 4, 5], axis: 'y', length: 3, diameter: '1/2' } },
} } } });

test('translate keeps refs as offsets', () => {
  const doc = mk(), L = resolveAssembly(doc).links.L;
  const d = translateShape(doc.links.L.shapes.wall, [0, 0, 1.5], L.ref);
  assert.deepEqual(d.box.from, ['plate.x_max - 3/4', 0, 'plate.z_max + 1-1/2']);
  assert.deepEqual(d.box.to, ['plate.x_max', 21, 'plate.z_max + 18-1/2']);
});

test('align: pin bottom flush on plate top', () => {
  const doc = mk(), L = resolveAssembly(doc).links.L;
  const d = alignShape(doc.links.L.shapes.pin, L.shapes.pin, 'z', 'min', 'plate', L.shapes.plate, 'max', L.ref);
  assert.deepEqual(d.cylinder.center, [3, 4, 'plate.z_max + 1/4']);
  const d2 = alignShape(doc.links.L.shapes.wall, L.shapes.wall, 'x', 'min', 'plate', L.shapes.plate, 'min', L.ref);
  assert.deepEqual([d2.box.from[0], d2.box.to[0]], ['plate.x_min', 'plate.x_min + 3/4']);
  assert.equal(linkValue(3.25, 'plate.z_max', L.ref), 'plate.z_max + 2-1/2');
});

test('resize from/to box grows toward `to`', () => {
  const doc = mk(), L = resolveAssembly(doc).links.L;
  const d = resizeShape(doc.links.L.shapes.wall, [2, 1, 1], L.shapes.wall, L.ref, 1 / 16);
  assert.deepEqual(d.box.to[0], 'plate.x_max + 3/4');
  assert.deepEqual(d.box.from[0], 'plate.x_max - 3/4');
});

test('rotate a from/to box -> center/size + rotate; cylinder axis turns', () => {
  const doc = mk(), L = resolveAssembly(doc).links.L;
  const d = rotateShape(doc.links.L.shapes.plate, axisAngle([0, 0, 1], Math.PI / 2), L.shapes.plate);
  assert.deepEqual(d.box, { center: [8, '10-1/2', '3/8'], size: [16, 21, '3/4'] });
  assert.deepEqual(d.rotate, [0, 0, 90]);
  const c = rotateShape(doc.links.L.shapes.pin, axisAngle([0, 0, 1], Math.PI / 2), L.shapes.pin);
  assert.equal(c.cylinder.axis, '-x');
  // and it resolves back to the same envelope rotated
  doc.links.L.shapes.plate = d;
  const r2 = resolveAssembly(doc).links.L.shapes.plate;
  assert.ok(close(r2.aabb[0], [8 - 10.5, 10.5 - 8, 0]), String(r2.aabb[0]));
});

test('reframe into a rotated link keeps the world geometry', () => {
  const doc = mk(), L = resolveAssembly(doc).links.L;
  const Pa = { p: [0, 0, 0], R: axisAngle([1, 0, 0], 0) };
  const Pb = { p: [1, 2, 3], R: axisAngle([0, 0, 1], Math.PI / 2) };
  const d = reframeShape(doc.links.L.shapes.pin, L.shapes.pin, Pa, Pb);
  assert.deepEqual(d.cylinder.center, [2, -2, 2]);
  assert.equal(d.cylinder.axis, 'x'); // link b's +x is world +y
  assert.deepEqual(convertBoxForm(doc.links.L.shapes.wall, L.shapes.wall, 'min').box.min, ['15-1/4', 0, '3/4']);
});

test('box forms: bottom_center / top_center resolve and convert both ways', () => {
  const doc = (box, more) => ({ schema_version: 2, units: { length: 'in', angle: 'deg' }, links: { a: { shapes: { b: { box, ...more } } } }, joints: { f: { type: 'free', parent: 'world', child: 'a' } } });
  const at = (box, more) => resolveAssembly(doc(box, more)).links.a.shapes.b;
  const ref = at({ from: [0, 0, 1], to: [4, 2, 7] });
  const bot = at({ bottom_center: [2, 1, 1], size: [4, 2, 6] }), top = at({ top_center: [2, 1, 7], size: [4, 2, 6] });
  assert.deepEqual(bot.aabb, ref.aabb);
  assert.deepEqual(top.aabb, ref.aabb);
  const def = { box: { from: [0, 0, 1], to: [4, 2, 7] } };
  for (const form of ['bottom_center', 'top_center', 'min', 'center', 'from']) {
    const out = convertBoxForm(def, ref, form);
    assert.deepEqual(at(out.box).aabb, ref.aabb, form);
  }
  assert.deepEqual(convertBoxForm(def, ref, 'bottom_center').box, { bottom_center: [2, 1, 1], size: [4, 2, 6] });
  assert.deepEqual(convertBoxForm(def, ref, 'top_center').box, { top_center: [2, 1, 7], size: [4, 2, 6] });
  // a size written as an expression survives a form change
  assert.deepEqual(convertBoxForm({ box: { center: [2, 1, 4], size: ['2*2', 2, 6] } }, ref, 'bottom_center').box.size, ['2*2', 2, 6]);
  assert.match(at({ bottom_center: [0, 0, 0], size: [1, 1, 1] }, { rotate: [0, 0, 10] }).error ?? '', /rotate/);
  assert.match(at({ bottom_center: [0, 0, 0], center: [0, 0, 0], size: [1, 1, 1] }).error ?? '', /exactly one/);
});
