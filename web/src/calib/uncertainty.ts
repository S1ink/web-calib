// Projection uncertainty, mrcal's "mean-pcam" method
// (https://mrcal.secretsauce.net/docs-3.0/uncertainty-mean-pcam.html).
//
// Pixel noise sigma on the observations propagates through the solve to the
// state b = (free intrinsics, 6-dof pose of every board view):
//
//   Var(b) = sigma^2 H^-1 Hobs H^-1,   H = J^T J (with regularisation), Hobs = Jobs^T Jobs
//
// To project a camera-frame point p "with a perturbed calibration", p is taken
// into each board's frame with the solved pose, brought back with that board's
// perturbed pose, the results are averaged, and projected with the perturbed
// intrinsics. Linearised, that gives dq/db, and Var(q) = dq/db Var(b) dq/db^T.
// The averaging is what makes the result independent of the camera frame
// shifting between solves. At infinity only rotations matter.
//
// Pose perturbations are the solver's own: p_cam = exp([w]x) R X + t + dt. The
// result does not depend on that choice (it matches mrcal's Rodrigues one to
// first order).

import { cholesky, choleskyInverse } from "./linalg";
import type { LensModel } from "./lensmodels";
import { rodrigues } from "./rotation";
import type { Pose, View } from "./types";

export interface UncertaintyContext {
  model: LensModel;
  params: Float64Array;
  /** Free intrinsics (state columns 0..nFree), by index into params. */
  free: number[];
  /** Views in the state (with at least one inlier), and their poses. */
  R: Float64Array[];
  t: Float64Array[];
  /** State covariance per unit pixel variance: H^-1 Hobs H^-1 (n x n, row-major). */
  covUnit: Float64Array;
  /**
   * Free-intrinsics block of H^-1 (H with regularisation): the inverse of the
   * lens information with the board poses marginalised out. Unlike covUnit's
   * block it is invertible even where only regularisation constrains a spline.
   */
  hinvFree: Float64Array;
  n: number;
}

/**
 * Builds the state covariance at a solution. `inliers` as in the solver's
 * result (all points if omitted). `fixed`: intrinsics held fixed in the final
 * solve (they are not part of the state).
 */
export function uncertaintyContext(
  views: View[],
  model: LensModel,
  params: ArrayLike<number>,
  poses: Pose[],
  options: {
    inliers?: Uint8Array[];
    fixed?: readonly number[];
    /** Extra information on each intrinsic (by params index, added to H's diagonal): a prior, for planning without a calibration. */
    prior?: ArrayLike<number>;
  } = {},
): UncertaintyContext {
  const p = Float64Array.from(params);
  const ni = p.length;
  const fixedSet = new Set([...(options.fixed ?? []), ...(model.finalFixed ?? [])]);
  const free = Array.from({ length: ni }, (_, i) => i).filter((i) => !fixedSet.has(i));
  const col = new Int32Array(ni).fill(-1);
  free.forEach((k, c) => (col[k] = c));
  const nf = free.length;
  const on = (j: number, k: number) => !options.inliers || options.inliers[j][k] === 1;
  const active = views.map((v, j) => v.img.length > 0 && Array.from({ length: v.img.length / 2 }, (_, k) => on(j, k)).some(Boolean));
  const viewCol = new Int32Array(views.length).fill(-1);
  let n = nf;
  active.forEach((a, j) => {
    if (a) {
      viewCol[j] = n;
      n += 6;
    }
  });

  const H = new Float64Array(n * n);
  const R: Float64Array[] = [], t: Float64Array[] = [];
  const out = new Float64Array(2), jp = new Float64Array(6), ji = new Float64Array(2 * ni);
  const idx = new Int32Array(nf + 6), val0 = new Float64Array(nf + 6), val1 = new Float64Array(nf + 6);
  views.forEach((v, j) => {
    if (!active[j]) return;
    const Rj = rodrigues(poses[j].rvec), tj = Float64Array.from(poses[j].tvec);
    R.push(Rj);
    t.push(tj);
    const vc = viewCol[j];
    for (let k = 0; k < v.img.length / 2; k++) {
      if (!on(j, k)) continue;
      const X = v.obj[3 * k], Y = v.obj[3 * k + 1], Z = v.obj[3 * k + 2];
      const ax = Rj[0] * X + Rj[1] * Y + Rj[2] * Z, ay = Rj[3] * X + Rj[4] * Y + Rj[5] * Z, az = Rj[6] * X + Rj[7] * Y + Rj[8] * Z;
      model.project(p, ax + tj[0], ay + tj[1], az + tj[2], out, jp, ji);
      // Sparse row pair: free intrinsics, then this view's pose.
      let m = 0;
      const sup = model.support ? model.support.subarray(0, model.supportCount) : null;
      const cand = sup ?? free;
      for (const kk of cand) {
        const c = col[kk];
        if (c < 0 || (ji[kk] === 0 && ji[ni + kk] === 0)) continue;
        idx[m] = c;
        val0[m] = ji[kk];
        val1[m] = ji[ni + kk];
        m++;
      }
      for (let r = 0; r < 2; r++) {
        const j0 = jp[3 * r], j1 = jp[3 * r + 1], j2 = jp[3 * r + 2];
        const vals = r === 0 ? val0 : val1;
        vals[m] = -j1 * az + j2 * ay;
        vals[m + 1] = j0 * az - j2 * ax;
        vals[m + 2] = -j0 * ay + j1 * ax;
        vals[m + 3] = j0;
        vals[m + 4] = j1;
        vals[m + 5] = j2;
      }
      for (let d = 0; d < 6; d++) idx[m + d] = vc + d;
      m += 6;
      for (let a = 0; a < m; a++)
        for (let b = 0; b < m; b++) H[idx[a] * n + idx[b]] += val0[a] * val0[b] + val1[a] * val1[b];
    }
  });
  const Hobs = H.slice();
  if (options.prior) free.forEach((k, c) => (H[c * n + c] += options.prior![k]));
  const reg = model.regularization;
  if (reg)
    for (let i = 0; i < reg.idx.length; i++) {
      const ix = reg.idx[i], c = reg.coef[i];
      for (let a = 0; a < ix.length; a++)
        for (let b = 0; b < ix.length; b++) {
          const ca = col[ix[a]], cb = col[ix[b]];
          if (ca >= 0 && cb >= 0) H[ca * n + cb] += c[a] * c[b];
        }
    }
  const L = H.slice();
  if (!cholesky(L, n)) throw new Error("The solve is degenerate: the uncertainty cannot be computed.");
  const Hinv = choleskyInverse(L, n);
  let covUnit: Float64Array;
  if (reg || options.prior) {
    const tmp = mul(Hinv, Hobs, n);
    covUnit = mul(tmp, Hinv, n);
  } else covUnit = Hinv;
  const hinvFree = new Float64Array(nf * nf);
  for (let a = 0; a < nf; a++) for (let b = 0; b < nf; b++) hinvFree[a * nf + b] = Hinv[a * n + b];
  return { model, params: p, free, R, t, covUnit, hinvFree, n };
}

function mul(a: Float64Array, b: Float64Array, n: number): Float64Array {
  const c = new Float64Array(n * n);
  for (let i = 0; i < n; i++)
    for (let k = 0; k < n; k++) {
      const aik = a[i * n + k];
      if (aik === 0) continue;
      for (let j = 0; j < n; j++) c[i * n + j] += aik * b[k * n + j];
    }
  return c;
}

/** The ray (x, y, 1) that projects to pixel (u, v), by Newton's method; null if it does not converge. */
export function unproject(model: LensModel, params: Float64Array, u: number, v: number): [number, number, number] | null {
  const out = new Float64Array(2), jp = new Float64Array(6);
  let x = (u - params[2]) / params[0], y = (v - params[3]) / params[1];
  for (let it = 0; it < 50; it++) {
    model.project(params, x, y, 1, out, jp);
    const eu = out[0] - u, ev = out[1] - v;
    if (Math.abs(eu) < 1e-9 && Math.abs(ev) < 1e-9) return [x, y, 1];
    const a = jp[0], b = jp[1], c = jp[3], d = jp[4];
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
    let dx = (d * eu - b * ev) / det, dy = (-c * eu + a * ev) / det;
    // Damp large steps (strong distortion far from the centre).
    const s = Math.hypot(dx, dy);
    if (s > 0.25) { dx *= 0.25 / s; dy *= 0.25 / s; }
    x -= dx;
    y -= dy;
  }
  model.project(params, x, y, 1, out);
  return Math.hypot(out[0] - u, out[1] - v) < 1e-6 ? [x, y, 1] : null;
}

/**
 * 2x2 covariance (px^2, row-major) of the projection of the point seen at pixel
 * (u, v), `range` along its ray (in board units; Infinity for a point at
 * infinity), for per-axis pixel noise `sigma`. null where unprojection fails.
 */
export function projectionCovariance(ctx: UncertaintyContext, u: number, v: number, range: number, sigma: number): Float64Array | null {
  const ray = unproject(ctx.model, ctx.params, u, v);
  if (!ray) return null;
  const nrm = Math.hypot(ray[0], ray[1], ray[2]);
  const inf = !Number.isFinite(range);
  const s = inf ? 1 / nrm : range / nrm;
  const P = [ray[0] * s, ray[1] * s, ray[2] * s];
  const { model, params, free, n } = ctx;
  const ni = params.length;
  const out = new Float64Array(2), jp = new Float64Array(6), ji = new Float64Array(2 * ni);
  model.project(params, P[0], P[1], P[2], out, jp, ji);
  const A = new Float64Array(2 * n);
  free.forEach((k, c) => {
    A[c] = ji[k];
    A[n + c] = ji[ni + k];
  });
  const N = ctx.R.length;
  let c = free.length;
  for (let j = 0; j < N; j++) {
    // a = p - t_j (finite) or the direction (infinity); d(p)/d(w) = -[a]x, d(p)/d(dt) = I
    const tj = ctx.t[j];
    const a0 = inf ? P[0] : P[0] - tj[0], a1 = inf ? P[1] : P[1] - tj[1], a2 = inf ? P[2] : P[2] - tj[2];
    for (let r = 0; r < 2; r++) {
      const j0 = jp[3 * r] / N, j1 = jp[3 * r + 1] / N, j2 = jp[3 * r + 2] / N;
      const o = r * n + c;
      A[o] = -j1 * a2 + j2 * a1;
      A[o + 1] = j0 * a2 - j2 * a0;
      A[o + 2] = -j0 * a1 + j1 * a0;
      if (!inf) {
        A[o + 3] = j0;
        A[o + 4] = j1;
        A[o + 5] = j2;
      }
    }
    c += 6;
  }
  // Var(q) = sigma^2 A C A^T
  const C = ctx.covUnit;
  const cov = new Float64Array(4);
  const tmp = new Float64Array(n);
  for (let r = 0; r < 2; r++) {
    tmp.fill(0);
    for (let k = 0; k < n; k++) {
      const ak = A[r * n + k];
      if (ak === 0) continue;
      for (let l = 0; l < n; l++) tmp[l] += ak * C[k * n + l];
    }
    for (let r2 = 0; r2 < 2; r2++) {
      let sum = 0;
      for (let l = 0; l < n; l++) sum += tmp[l] * A[r2 * n + l];
      cov[r * 2 + r2] = sigma * sigma * sum;
    }
  }
  return cov;
}

/** Standard deviation in the worst direction: sqrt of the larger eigenvalue of a 2x2 covariance. */
export function worstDirectionStdev(cov: ArrayLike<number>): number {
  const a = cov[0], b = 0.5 * (cov[1] + cov[2]), d = cov[3];
  return Math.sqrt((a + d) / 2 + Math.sqrt(((a - d) / 2) ** 2 + b * b));
}
