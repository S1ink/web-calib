// Rotation vectors (axis * angle, as in OpenCV's Rodrigues) and rotation matrices.

/** Rotation vector -> row-major 3x3 rotation matrix. */
export function rodrigues(r: ArrayLike<number>, out = new Float64Array(9)): Float64Array {
  const theta = Math.hypot(r[0], r[1], r[2]);
  if (theta < 1e-12) {
    // First-order: I + [r]x
    out.set([1, -r[2], r[1], r[2], 1, -r[0], -r[1], r[0], 1]);
    return out;
  }
  const kx = r[0] / theta;
  const ky = r[1] / theta;
  const kz = r[2] / theta;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const C = 1 - c;
  out[0] = c + kx * kx * C;
  out[1] = kx * ky * C - kz * s;
  out[2] = kx * kz * C + ky * s;
  out[3] = ky * kx * C + kz * s;
  out[4] = c + ky * ky * C;
  out[5] = ky * kz * C - kx * s;
  out[6] = kz * kx * C - ky * s;
  out[7] = kz * ky * C + kx * s;
  out[8] = c + kz * kz * C;
  return out;
}

/** Rotation matrix -> rotation vector (inverse of rodrigues). */
export function rotationVector(R: ArrayLike<number>): Float64Array {
  const cos = Math.min(1, Math.max(-1, (R[0] + R[4] + R[8] - 1) / 2));
  const theta = Math.acos(cos);
  const wx = R[7] - R[5];
  const wy = R[2] - R[6];
  const wz = R[3] - R[1];
  if (theta < 1e-8) return Float64Array.of(wx / 2, wy / 2, wz / 2);
  if (Math.PI - theta > 1e-6) {
    const k = theta / (2 * Math.sin(theta));
    return Float64Array.of(wx * k, wy * k, wz * k);
  }
  // Near 180 degrees: axis from the diagonal of (R + I) / 2 = k k^T.
  const xx = Math.sqrt(Math.max(0, (R[0] + 1) / 2));
  const yy = Math.sqrt(Math.max(0, (R[4] + 1) / 2));
  const zz = Math.sqrt(Math.max(0, (R[8] + 1) / 2));
  let axis: [number, number, number];
  if (xx >= yy && xx >= zz) axis = [xx, (R[1] + R[3]) / (4 * xx), (R[2] + R[6]) / (4 * xx)];
  else if (yy >= zz) axis = [(R[1] + R[3]) / (4 * yy), yy, (R[5] + R[7]) / (4 * yy)];
  else axis = [(R[2] + R[6]) / (4 * zz), (R[5] + R[7]) / (4 * zz), zz];
  const norm = Math.hypot(...axis);
  // Fix the sign so the small antisymmetric part agrees with the axis.
  const sign = axis[0] * wx + axis[1] * wy + axis[2] * wz < 0 ? -1 : 1;
  return Float64Array.of(
    (sign * axis[0] * theta) / norm,
    (sign * axis[1] * theta) / norm,
    (sign * axis[2] * theta) / norm,
  );
}
