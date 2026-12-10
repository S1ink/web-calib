// Capture guidance: how much would one more view improve the calibration?
//
// The lens parameters' information matrix S (per unit pixel variance) comes
// from the current solve: the inverse of the intrinsics block of the state
// covariance. A candidate view, at the pose it has under the current lens,
// adds its own information with its pose marginalised out:
//
//   dS = Ji^T Ji - Ji^T Jp (Jp^T Jp)^-1 Jp^T Ji
//
// (Ji, Jp: the view's Jacobians with respect to the free intrinsics and its
// 6-dof pose.) The uncertainty proxy is the intrinsics-only projection
// uncertainty at infinity, sigma * sqrt(lambda_max(A S^-1 A^T)), averaged over
// a grid of pixels; the gain is its relative drop. This ranks views without a
// re-solve. It leaves out the board-pose terms of the mean-pcam uncertainty
// shown on the map, so its absolute values differ from the map's; the ranking
// is what matters here.

import { cholesky, choleskyInverse } from "./linalg";
import type { LensModel } from "./lensmodels";
import { rodrigues } from "./rotation";
import { calibrate } from "./solver";
import type { Pose, View } from "./types";
import { uncertaintyContext, unproject } from "./uncertainty";

export interface GuideContext {
  model: LensModel;
  params: Float64Array;
  imageSize: [number, number];
  free: number[];
  /** Information matrix of the free intrinsics (nf x nf). */
  S: Float64Array;
  /** Per grid pixel, d(pixel)/d(free intrinsics) at infinity (2 x nf). */
  A: Float64Array[];
  sigma: number;
  /** Uncertainty proxy (px) now. */
  before: number;
}

export interface ViewEvaluation {
  pose: Pose;
  /** Distance of the board's centre from the camera (target units). */
  distance: number;
  /** Angle between the board's normal and the line of sight to it (degrees). */
  tiltDeg: number;
  /** Uncertainty proxy before and after adding this view (px), and the relative drop. */
  before: number;
  after: number;
  gain: number;
}

const GRID_COLS = 12;

export function guideContext(
  views: View[],
  model: LensModel,
  params: ArrayLike<number>,
  poses: Pose[],
  imageSize: [number, number],
  sigma: number,
  inliers?: Uint8Array[],
): GuideContext {
  const ctx = uncertaintyContext(views, model, params, poses, { inliers });
  const nf = ctx.free.length;
  const C = new Float64Array(nf * nf);
  for (let a = 0; a < nf; a++) for (let b = 0; b < nf; b++) C[a * nf + b] = ctx.covUnit[a * ctx.n + b];
  if (!cholesky(C, nf)) throw new Error("Lens covariance is not positive definite");
  const S = choleskyInverse(C, nf);
  const p = ctx.params;
  const ni = p.length;
  const rows = Math.max(2, Math.round((GRID_COLS * imageSize[1]) / imageSize[0]));
  const A: Float64Array[] = [];
  const out = new Float64Array(2), jp = new Float64Array(6), ji = new Float64Array(2 * ni);
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < GRID_COLS; i++) {
      const u = ((i + 0.5) * imageSize[0]) / GRID_COLS, v = ((j + 0.5) * imageSize[1]) / rows;
      const ray = unproject(model, p, u, v);
      if (!ray) continue;
      model.project(p, ray[0], ray[1], ray[2], out, jp, ji);
      const a = new Float64Array(2 * nf);
      ctx.free.forEach((k, c) => {
        a[c] = ji[k];
        a[nf + c] = ji[ni + k];
      });
      A.push(a);
    }
  const g: GuideContext = { model, params: p, imageSize, free: ctx.free, S, A, sigma, before: 0 };
  g.before = proxy(g, S);
  return g;
}

/** Mean over the grid of the worst-direction intrinsics-only uncertainty (px) for information S. */
function proxy(g: GuideContext, S: Float64Array): number {
  const nf = g.free.length;
  const L = S.slice();
  if (!cholesky(L, nf)) return Infinity;
  const Cov = choleskyInverse(L, nf);
  let sum = 0;
  const tmp = new Float64Array(nf);
  for (const a of g.A) {
    const v = [0, 0, 0, 0];
    for (let r = 0; r < 2; r++) {
      tmp.fill(0);
      for (let k = 0; k < nf; k++) {
        const ak = a[r * nf + k];
        if (ak) for (let l = 0; l < nf; l++) tmp[l] += ak * Cov[k * nf + l];
      }
      for (let r2 = 0; r2 < 2; r2++) {
        let s = 0;
        for (let l = 0; l < nf; l++) s += tmp[l] * a[r2 * nf + l];
        v[r * 2 + r2] = s;
      }
    }
    const tr = (v[0] + v[3]) / 2, det = Math.sqrt(((v[0] - v[3]) / 2) ** 2 + v[1] * v[1]);
    sum += Math.sqrt(Math.max(0, tr + det));
  }
  return (g.sigma * sum) / Math.max(1, g.A.length);
}

/** Evaluate a candidate view (board points and their detected pixels). null if its pose cannot be found. */
export function evaluateView(g: GuideContext, view: View): ViewEvaluation | null {
  const { model, params, free } = g;
  const ni = params.length;
  const nf = free.length;
  let pose: Pose;
  try {
    const r = calibrate([view], {
      model,
      imageSize: g.imageSize,
      init: params,
      fixed: Array.from({ length: ni }, (_, i) => i),
      staged: false,
      maxIterations: 30,
    });
    pose = r.poses[0];
  } catch {
    return null;
  }
  const R = rodrigues(pose.rvec);
  const t = pose.tvec;
  // Jacobians of all the view's points: J^T J blocks for (free intrinsics, pose)
  const Jii = new Float64Array(nf * nf), Jip = new Float64Array(nf * 6), Jpp = new Float64Array(36);
  const out = new Float64Array(2), jp = new Float64Array(6), ji = new Float64Array(2 * ni);
  const ri = new Float64Array(2 * nf), rp = new Float64Array(12);
  let cx = 0, cy = 0, cz = 0;
  const n = view.img.length / 2;
  for (let k = 0; k < n; k++) {
    const X = view.obj[3 * k], Y = view.obj[3 * k + 1], Z = view.obj[3 * k + 2];
    const ax = R[0] * X + R[1] * Y + R[2] * Z, ay = R[3] * X + R[4] * Y + R[5] * Z, az = R[6] * X + R[7] * Y + R[8] * Z;
    cx += ax + t[0];
    cy += ay + t[1];
    cz += az + t[2];
    model.project(params, ax + t[0], ay + t[1], az + t[2], out, jp, ji);
    free.forEach((kk, c) => {
      ri[c] = ji[kk];
      ri[nf + c] = ji[ni + kk];
    });
    for (let r = 0; r < 2; r++) {
      const j0 = jp[3 * r], j1 = jp[3 * r + 1], j2 = jp[3 * r + 2], o = 6 * r;
      rp[o] = -j1 * az + j2 * ay;
      rp[o + 1] = j0 * az - j2 * ax;
      rp[o + 2] = -j0 * ay + j1 * ax;
      rp[o + 3] = j0;
      rp[o + 4] = j1;
      rp[o + 5] = j2;
    }
    for (let r = 0; r < 2; r++) {
      for (let a = 0; a < nf; a++) {
        const va = ri[r * nf + a];
        if (!va) continue;
        for (let b = 0; b < nf; b++) Jii[a * nf + b] += va * ri[r * nf + b];
        for (let b = 0; b < 6; b++) Jip[a * 6 + b] += va * rp[6 * r + b];
      }
      for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) Jpp[a * 6 + b] += rp[6 * r + a] * rp[6 * r + b];
    }
  }
  // dS = Jii - Jip Jpp^-1 Jip^T
  const Lp = Jpp.slice();
  if (!cholesky(Lp, 6)) return null;
  const Jppinv = choleskyInverse(Lp, 6);
  const S2 = g.S.slice();
  const tmp = new Float64Array(6);
  for (let a = 0; a < nf; a++) {
    for (let c = 0; c < 6; c++) {
      let s = 0;
      for (let d = 0; d < 6; d++) s += Jip[a * 6 + d] * Jppinv[d * 6 + c];
      tmp[c] = s;
    }
    for (let b = 0; b < nf; b++) {
      let s = 0;
      for (let c = 0; c < 6; c++) s += tmp[c] * Jip[b * 6 + c];
      S2[a * nf + b] += Jii[a * nf + b] - s;
    }
  }
  const after = proxy(g, S2);
  // Board geometry: distance of its centre, tilt of its normal against the line of sight
  cx /= n;
  cy /= n;
  cz /= n;
  const dist = Math.hypot(cx, cy, cz);
  const cosTilt = Math.abs((R[2] * cx + R[5] * cy + R[8] * cz) / dist);
  return {
    pose,
    distance: dist,
    tiltDeg: (Math.acos(Math.min(1, cosTilt)) * 180) / Math.PI,
    before: g.before,
    after,
    gain: Number.isFinite(after) && g.before > 0 ? 1 - after / g.before : 0,
  };
}
