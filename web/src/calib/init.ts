// Initial estimates for a planar target: homographies, focal length, per-view poses.
import { mat3Inverse, mat3Mul, nearestRotation, symmetricEigen } from "./linalg";
import type { View } from "./types";

/**
 * Homography H (row-major 3x3) mapping board (X, Y) to pixel (u, v), by normalised DLT.
 * The board's Z is ignored: fine for initialisation of nearly flat targets.
 */
export function homography(view: View): Float64Array {
  const n = view.img.length / 2;
  // Hartley normalisation of both point sets.
  const norm = (pts: ArrayLike<number>, stride: number) => {
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += pts[i * stride]; my += pts[i * stride + 1]; }
    mx /= n; my /= n;
    let d = 0;
    for (let i = 0; i < n; i++) d += Math.hypot(pts[i * stride] - mx, pts[i * stride + 1] - my);
    const s = Math.SQRT2 / (d / n || 1);
    return { s, mx, my };
  };
  const nb = norm(view.obj, 3);
  const ni = norm(view.img, 2);
  const ata = new Float64Array(81);
  const row = new Float64Array(9);
  const add = () => {
    for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) ata[i * 9 + j] += row[i] * row[j];
  };
  for (let i = 0; i < n; i++) {
    const X = (view.obj[i * 3] - nb.mx) * nb.s;
    const Y = (view.obj[i * 3 + 1] - nb.my) * nb.s;
    const u = (view.img[i * 2] - ni.mx) * ni.s;
    const v = (view.img[i * 2 + 1] - ni.my) * ni.s;
    row.set([X, Y, 1, 0, 0, 0, -u * X, -u * Y, -u]);
    add();
    row.set([0, 0, 0, X, Y, 1, -v * X, -v * Y, -v]);
    add();
  }
  const { vectors } = symmetricEigen(ata, 9);
  const hn = new Float64Array(9);
  for (let i = 0; i < 9; i++) hn[i] = vectors[i * 9]; // smallest eigenvalue's eigenvector
  // Undo normalisation: H = Ti^-1 Hn Tb
  const Tb = Float64Array.of(nb.s, 0, -nb.s * nb.mx, 0, nb.s, -nb.s * nb.my, 0, 0, 1);
  const TiInv = Float64Array.of(1 / ni.s, 0, ni.mx, 0, 1 / ni.s, ni.my, 0, 0, 1);
  const H = mat3Mul(TiInv, mat3Mul(hn, Tb));
  const scale = 1 / H[8];
  for (let i = 0; i < 9; i++) H[i] *= scale;
  return H;
}

/**
 * Focal lengths from homographies with the principal point fixed at (cx, cy),
 * as OpenCV's initIntrinsicParams2D does: two linear constraints per view on
 * (1/fx^2, 1/fy^2). Returns null if the estimate is not usable.
 */
export function focalFromHomographies(
  hs: Float64Array[],
  cx: number,
  cy: number,
): { fx: number; fy: number } | null {
  // Least squares on A [a, b]^T = -c, with a = 1/fx^2, b = 1/fy^2.
  let s11 = 0, s12 = 0, s22 = 0, r1 = 0, r2 = 0;
  const addRow = (p: number, q: number, rhs: number) => {
    // Normalise each row so views at different scales weigh equally.
    const w = 1 / Math.max(Math.hypot(p, q, rhs), 1e-300);
    p *= w; q *= w; rhs *= w;
    s11 += p * p; s12 += p * q; s22 += q * q; r1 += p * rhs; r2 += q * rhs;
  };
  for (const H of hs) {
    // Shift so the principal point is at the origin: H' = T H, T = [1 0 -cx; 0 1 -cy; 0 0 1]
    const h1 = [H[0] - cx * H[6], H[3] - cy * H[6], H[6]];
    const h2 = [H[1] - cx * H[7], H[4] - cy * H[7], H[7]];
    addRow(h1[0] * h2[0], h1[1] * h2[1], -h1[2] * h2[2]);
    addRow(h1[0] ** 2 - h2[0] ** 2, h1[1] ** 2 - h2[1] ** 2, -(h1[2] ** 2 - h2[2] ** 2));
  }
  const det = s11 * s22 - s12 * s12;
  if (!(Math.abs(det) > 1e-300)) return null;
  const a = (s22 * r1 - s12 * r2) / det;
  const b = (s11 * r2 - s12 * r1) / det;
  if (!(a > 0 && b > 0)) return null;
  return { fx: 1 / Math.sqrt(a), fy: 1 / Math.sqrt(b) };
}

/** Pose (R row-major, t) of a planar board from its homography and a pinhole K. */
export function poseFromHomography(
  H: Float64Array,
  fx: number,
  fy: number,
  cx: number,
  cy: number,
): { R: Float64Array; t: Float64Array } {
  const Kinv = mat3Inverse([fx, 0, cx, 0, fy, cy, 0, 0, 1]);
  const M = mat3Mul(Kinv, H);
  const n1 = Math.hypot(M[0], M[3], M[6]);
  const n2 = Math.hypot(M[1], M[4], M[7]);
  let lambda = 2 / (n1 + n2);
  if (M[8] * lambda < 0) lambda = -lambda; // board in front of the camera
  const r1 = [M[0] * lambda, M[3] * lambda, M[6] * lambda];
  const r2 = [M[1] * lambda, M[4] * lambda, M[7] * lambda];
  const r3 = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  const R = nearestRotation([r1[0], r2[0], r3[0], r1[1], r2[1], r3[1], r1[2], r2[2], r3[2]]);
  const t = Float64Array.of(M[2] * lambda, M[5] * lambda, M[8] * lambda);
  return { R, t };
}
