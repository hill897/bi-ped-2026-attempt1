// Tiny 3-vector / 3x3 matrix helpers (plain arrays, row-major) so the model has
// no three.js dependency and runs under `node --test`.

export const I3 = () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
export const add = (a, b) => a.map((x, i) => x + b[i]);
export const sub = (a, b) => a.map((x, i) => x - b[i]);
export const scale = (a, s) => a.map((x) => x * s);
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a) => Math.hypot(a[0], a[1], a[2]);
export const unit = (a) => scale(a, 1 / norm(a));

export const mulMV = (M, v) => M.map((r) => dot(r, v));
export const mulMM = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
export const transpose = (M) => [0, 1, 2].map((i) => [M[0][i], M[1][i], M[2][i]]);
export const absM = (M) => M.map((r) => r.map(Math.abs));
export const col = (M, j) => [M[0][j], M[1][j], M[2][j]];

const D2R = Math.PI / 180;

/** Rotation about unit axis `a` by `ang` radians (Rodrigues). */
export function axisAngle(a, ang) {
  const [x, y, z] = a, c = Math.cos(ang), s = Math.sin(ang), t = 1 - c;
  return [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
  ];
}

/** [rx, ry, rz] degrees, extrinsic X then Y then Z -> R = Rz Ry Rx (scipy "xyz"). */
export function euler(r) {
  return mulMM(axisAngle([0, 0, 1], r[2] * D2R), mulMM(axisAngle([0, 1, 0], r[1] * D2R), axisAngle([1, 0, 0], r[0] * D2R)));
}

/** Inverse of `euler`: R -> [rx, ry, rz] degrees (extrinsic XYZ). */
export function eulerOf(R) {
  const sy = -R[2][0];
  let rx, ry, rz;
  if (Math.abs(sy) < 0.999999) {
    ry = Math.asin(sy);
    rx = Math.atan2(R[2][1], R[2][2]);
    rz = Math.atan2(R[1][0], R[0][0]);
  } else { // gimbal lock: put everything in rx
    ry = (sy > 0 ? 1 : -1) * Math.PI / 2;
    rz = 0;
    rx = Math.atan2(-R[1][2], R[1][1]);
  }
  return [rx / D2R, ry / D2R, rz / D2R];
}

/** Rotation taking local +Z onto direction `a` (Newton's cylinder/capsule axis). */
export function zTo(a) {
  const z = [0, 0, 1], u = unit(a), c = dot(z, u);
  if (c > 1 - 1e-12) return I3();
  if (c < -1 + 1e-12) return axisAngle([1, 0, 0], Math.PI);
  return axisAngle(unit(cross(z, u)), Math.acos(c));
}

/** x | -y | [vx, vy, vz] -> unit vector */
export function axisVec(a, evalVec) {
  if (typeof a === 'string') {
    const m = a.trim().match(/^([+-]?)([xyz])$/);
    if (!m) throw new Error(`axis must be x|y|z|-x|-y|-z|[vx, vy, vz], got "${a}"`);
    const v = [0, 0, 0];
    v['xyz'.indexOf(m[2])] = m[1] === '-' ? -1 : 1;
    return v;
  }
  const v = evalVec(a);
  if (norm(v) < 1e-12) throw new Error('axis vector is zero');
  return unit(v);
}

/** Unit vector -> 'x' | '-z' | ... when axis-aligned, else null. */
export function axisName(v) {
  for (let i = 0; i < 3; i++) {
    if (Math.abs(Math.abs(v[i]) - 1) < 1e-9) return (v[i] < 0 ? '-' : '') + 'xyz'[i];
  }
  return null;
}
