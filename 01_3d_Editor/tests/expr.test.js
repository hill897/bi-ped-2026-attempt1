import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalExpr, formatLen, addOffset, exprPlus, refsOf, renameRef, parseField } from '../src/model/expr.js';

const ref = (s, a, f) => ({ 'plate.z_max': 0.75, 'plate.x_max': 16, 'plate.x_mid': 8 })[`${s}.${a}_${f}`] ?? (() => { throw new Error('no ' + s); })();

test('numbers and fractions', () => {
  assert.equal(evalExpr(3), 3);
  assert.equal(evalExpr('3/4'), 0.75);
  assert.equal(evalExpr('12-5/8'), 12.625);
  assert.equal(evalExpr('-5/16'), -0.3125);
  assert.equal(evalExpr('-12-5/8'), -12.625);
  assert.equal(evalExpr('13-3/16 + 2 + 5/8'), 15.8125);
  assert.equal(evalExpr('(1 + 1) * 3 - 1/2'), 5.5);
  assert.equal(evalExpr('1.0e+4'), 10000);
});

test('shape refs', () => {
  assert.equal(evalExpr('plate.x_max - 3/4', ref), 15.25);
  assert.equal(evalExpr('plate.z_max + 17', ref), 17.75);
  assert.throws(() => evalExpr('plate.x_max'), /refs aren't allowed/);
  assert.throws(() => evalExpr('plate + 1', ref), /unknown name/);
  assert.throws(() => evalExpr('1 +', ref), /ends early/);
  assert.deepEqual(refsOf('a.x_min + b_2.z_mid').map((r) => r.text), ['a.x_min', 'b_2.z_mid']);
  assert.equal(renameRef('a.x_min + ab.x_max', 'a', 'c'), 'c.x_min + ab.x_max');
});

test('formatLen', () => {
  assert.equal(formatLen(16), 16);
  assert.equal(formatLen(0.75), '3/4');
  assert.equal(formatLen(12.625), '12-5/8');
  assert.equal(formatLen(-0.3125), '-5/16');
  assert.equal(formatLen(-12.625), '-12-5/8');
  assert.equal(formatLen(0.1), 0.1);
  assert.equal(formatLen(1e-9), 0);
});

test('addOffset keeps refs', () => {
  assert.equal(addOffset(16, 0.5, ref), '16-1/2');
  assert.equal(addOffset('3/4', 0.25, ref), 1);
  assert.equal(addOffset('plate.z_max', 1.5, ref), 'plate.z_max + 1-1/2');
  assert.equal(addOffset('plate.z_max - 3/4', 0.25, ref), 'plate.z_max - 1/2');
  assert.equal(addOffset('plate.z_max - 3/4', 0.75, ref), 'plate.z_max');
  assert.equal(addOffset('plate.z_max + 1-1/2', -2, ref), 'plate.z_max - 1/2');
  assert.equal(addOffset('plate.x_mid * 2 - 1/4 * 2', 1, ref), 'plate.x_mid * 2 - 1/4 * 2 + 1');
  assert.equal(exprPlus('a.x_max', -0.75), 'a.x_max - 3/4');
  assert.equal(parseField(' 2.5 '), 2.5);
  assert.equal(parseField('3/4'), '3/4');
});
