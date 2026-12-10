// Difference between two calibrations of the same camera, as mrcal's
// projection_diff: unproject a grid of pixels with one model, find the
// rotation that best aligns those rays with the other model's (the camera
// frame of a calibration is only defined up to such a rotation), and report
// the remaining angle in pixels.
import type { LensModel } from "./lensmodels";
import { centralPinhole } from "./lensmodels";
import { rodrigues } from "./rotation";
import { unproject } from "./uncertainty";

export interface ProjectionDiff {
  cols: number;
  rows: number;
  /** Per grid pixel (row-major), difference in px; NaN where either model cannot unproject. */
  diff: number[];
  median: number;
  max: number;
}

export function projectionDiff(
  ma: LensModel,
  pa: ArrayLike<number>,
  mb: LensModel,
  pb: ArrayLike<number>,
  imageSize: [number, number],
  cols = 16,
): ProjectionDiff {
  const [W, H] = imageSize;
  const rows = Math.max(2, Math.round((cols * H) / W));
  const A: number[][] = [], B: number[][] = [], at: number[] = [];
  const fa = Float64Array.from(pa), fb = Float64Array.from(pb);
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const u = ((i + 0.5) * W) / cols, v = ((j + 0.5) * H) / rows;
      const ra = unproject(ma, fa, u, v), rb = unproject(mb, fb, u, v);
      if (!ra || !rb) continue;
      const na = Math.hypot(...ra), nb = Math.hypot(...rb);
      A.push(ra.map((x) => x / na));
      B.push(rb.map((x) => x / nb));
      at.push(j * cols + i);
    }
  // Best rotation R (B ~ R A) by Gauss-Newton on small rotations.
  let R = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const apply = (M: number[], x: number[]) => [M[0] * x[0] + M[1] * x[1] + M[2] * x[2], M[3] * x[0] + M[4] * x[1] + M[5] * x[2], M[6] * x[0] + M[7] * x[1] + M[8] * x[2]];
  for (let it = 0; it < 10; it++) {
    const N = [0, 0, 0, 0, 0, 0, 0, 0, 0], g = [0, 0, 0];
    A.forEach((x, n) => {
      const y = apply(R, x), e = [B[n][0] - y[0], B[n][1] - y[1], B[n][2] - y[2]];
      const J = [[0, y[2], -y[1]], [-y[2], 0, y[0]], [y[1], -y[0], 0]]; // d(exp([w]x) y)/dw = -[y]x
      for (let r = 0; r < 3; r++)
        for (let c = 0; c < 3; c++) {
          g[c] += J[r][c] * e[r];
          for (let d = 0; d < 3; d++) N[3 * c + d] += J[r][c] * J[r][d];
        }
    });
    const w = solve3(N, g);
    if (!w) break;
    const dR = rodrigues(w);
    R = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => dR[3 * r] * R[c] + dR[3 * r + 1] * R[3 + c] + dR[3 * r + 2] * R[6 + c]));
    if (Math.hypot(...w) < 1e-12) break;
  }
  const f = centralPinhole(ma, fa)[0];
  const diff = new Array(cols * rows).fill(NaN);
  A.forEach((x, n) => {
    const y = apply(R, x);
    diff[at[n]] = Math.acos(Math.min(1, y[0] * B[n][0] + y[1] * B[n][1] + y[2] * B[n][2])) * f;
  });
  const fin = diff.filter(Number.isFinite).sort((a, b) => a - b);
  return { cols, rows, diff, median: fin[Math.floor(fin.length / 2)] ?? NaN, max: fin[fin.length - 1] ?? NaN };
}

function solve3(N: number[], g: number[]): number[] | null {
  const M = [[N[0], N[1], N[2], g[0]], [N[3], N[4], N[5], g[1]], [N[6], N[7], N[8], g[2]]];
  for (let c = 0; c < 3; c++) {
    if (Math.abs(M[c][c]) < 1e-30) return null;
    for (let r = c + 1; r < 3; r++) {
      const f = M[r][c] / M[c][c];
      for (let d = c; d < 4; d++) M[r][d] -= f * M[c][d];
    }
  }
  const w = [0, 0, 0];
  for (let c = 2; c >= 0; c--) {
    let s = M[c][3];
    for (let d = c + 1; d < 3; d++) s -= M[c][d] * w[d];
    w[c] = s / M[c][c];
  }
  return w;
}
