// Capture guidance: how much would one more view improve the calibration, and
// which board pose would improve it most?
//
// The lens information S (per unit pixel variance) comes from the current
// solve: the inverse of the free-intrinsics block of H^-1, i.e. the
// intrinsics' information with the board poses marginalised out (spline
// regularisation included, so it is invertible). A view at a known pose adds
//
//   dS = Ji^T Ji - Ji^T Jp (Jp^T Jp)^-1 Jp^T Ji
//
// (Ji, Jp: the view's Jacobians with respect to the free intrinsics and its
// 6-dof pose). The uncertainty proxy is the intrinsics-only projection
// uncertainty at infinity, sigma * sqrt(lambda_max(A S^-1 A^T)), averaged over
// a grid of pixels; a view's gain is its relative drop. That ranks views
// without a re-solve, both views in front of the camera (pose fitted with the
// current lens) and imagined ones: the planner tries board poses of several
// positions, sizes and tilts and proposes the most useful as the next target.
// It leaves out the board-pose terms of the mean-pcam uncertainty on the map,
// so absolute values differ from the map's; the ranking is what matters here.

import { cholesky, choleskyInverse, choleskySolve } from "./linalg";
import { centralPinhole, type LensModel } from "./lensmodels";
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
  /** Per grid pixel, d(pixel)/d(free intrinsics) at infinity (2 x nf), and the pixel. */
  A: Float64Array[];
  Apix: [number, number][];
  sigma: number;
  /** Uncertainty proxy (px) now, and per grid pixel. */
  before: number;
  perPixel: number[];
  /** Focal length (px) of the lens at its centre. */
  focalPx: number;
}

/** The physical board: outline size and all inner corners (target units). */
export interface BoardGeometry {
  width: number;
  height: number;
  corners: Float64Array;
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
  /** RMS (px) of the pose fit with the current lens. */
  fitRms: number;
}

export interface PoseTarget {
  /** Board pose: p_cam = R X + t. */
  R: number[];
  t: number[];
  /** Projected board outline, closed polyline [x, y, ...] (curved by the lens). */
  outline: number[];
  /** Projected outline corners: board (0,0), (w,0), (w,h), (0,h). */
  quad: number[];
  gain: number;
  /** Board width as a fraction of the image width. */
  sizeFrac: number;
  distance: number;
  /** Rotation about the camera's x axis (positive: bottom edge away) and y axis (positive: right edge away), degrees. */
  tiltX: number;
  tiltY: number;
}

const GRID_COLS = 12;
const OUTLINE_SEG = 10;

export function guideContext(
  views: View[],
  model: LensModel,
  params: ArrayLike<number>,
  poses: Pose[],
  imageSize: [number, number],
  sigma: number,
  inliers?: Uint8Array[],
  prior?: ArrayLike<number>,
): GuideContext {
  const ctx = uncertaintyContext(views, model, params, poses, { inliers, prior });
  const nf = ctx.free.length;
  const C = ctx.hinvFree.slice();
  if (!cholesky(C, nf)) throw new Error("Lens information is not positive definite");
  const S = choleskyInverse(C, nf);
  const p = ctx.params;
  const ni = p.length;
  const rows = Math.max(2, Math.round((GRID_COLS * imageSize[1]) / imageSize[0]));
  const A: Float64Array[] = [], Apix: [number, number][] = [];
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
      Apix.push([u, v]);
    }
  const g: GuideContext = { model, params: p, imageSize, free: ctx.free, S, A, Apix, sigma, before: 0, perPixel: [], focalPx: centralPinhole(model, p)[0] };
  const pr = proxy(g, S, true);
  g.before = pr.mean;
  g.perPixel = pr.perPixel;
  return g;
}

/** Mean over the grid of the worst-direction intrinsics-only uncertainty (px) for information S. */
function proxy(g: GuideContext, S: Float64Array, keep = false): { mean: number; perPixel: number[] } {
  const nf = g.free.length;
  const L = S.slice();
  if (!cholesky(L, nf)) return { mean: Infinity, perPixel: [] };
  let sum = 0;
  const perPixel: number[] = [];
  const x0 = new Float64Array(nf), x1 = new Float64Array(nf);
  for (const a of g.A) {
    // a S^-1 a^T by two solves
    x0.set(a.subarray(0, nf));
    x1.set(a.subarray(nf, 2 * nf));
    choleskySolve(L, nf, x0, 0);
    choleskySolve(L, nf, x1, 0);
    let v00 = 0, v01 = 0, v11 = 0;
    for (let k = 0; k < nf; k++) {
      v00 += a[k] * x0[k];
      v01 += a[k] * x1[k];
      v11 += a[nf + k] * x1[k];
    }
    const tr = (v00 + v11) / 2, det = Math.sqrt(((v00 - v11) / 2) ** 2 + v01 * v01);
    const s = g.sigma * Math.sqrt(Math.max(0, tr + det));
    sum += s;
    if (keep) perPixel.push(s);
  }
  return { mean: sum / Math.max(1, g.A.length), perPixel };
}

/** Uncertainty proxy after adding a view of board points `obj` at pose (R, t). Infinity if it adds nothing usable. */
function afterAdding(g: GuideContext, obj: ArrayLike<number>, R: ArrayLike<number>, t: ArrayLike<number>): number {
  const { model, params, free } = g;
  const ni = params.length;
  const nf = free.length;
  const Jii = new Float64Array(nf * nf), Jip = new Float64Array(nf * 6), Jpp = new Float64Array(36);
  const out = new Float64Array(2), jp = new Float64Array(6), ji = new Float64Array(2 * ni);
  const ri = new Float64Array(2 * nf), rp = new Float64Array(12);
  const nz: number[] = [];
  for (let k = 0; k < obj.length / 3; k++) {
    const X = obj[3 * k], Y = obj[3 * k + 1], Z = obj[3 * k + 2];
    const ax = R[0] * X + R[1] * Y + R[2] * Z, ay = R[3] * X + R[4] * Y + R[5] * Z, az = R[6] * X + R[7] * Y + R[8] * Z;
    model.project(params, ax + t[0], ay + t[1], az + t[2], out, jp, ji);
    nz.length = 0;
    free.forEach((kk, c) => {
      ri[c] = ji[kk];
      ri[nf + c] = ji[ni + kk];
      if (ri[c] !== 0 || ri[nf + c] !== 0) nz.push(c);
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
      for (const a of nz) {
        const va = ri[r * nf + a];
        for (const b of nz) Jii[a * nf + b] += va * ri[r * nf + b];
        for (let b = 0; b < 6; b++) Jip[a * 6 + b] += va * rp[6 * r + b];
      }
      for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) Jpp[a * 6 + b] += rp[6 * r + a] * rp[6 * r + b];
    }
  }
  // dS = Jii - Jip Jpp^-1 Jip^T
  const Lp = Jpp.slice();
  if (!cholesky(Lp, 6)) return Infinity;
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
  return proxy(g, S2).mean;
}

/**
 * Evaluate a candidate view (board points and their detected pixels): fit its
 * pose with the current lens, then its gain. null if the corners span fewer
 * than 3 rows or columns of the board: a line of corners leaves the board's
 * tilt undetermined (it showed as "tilt 90°"). The fit may be poor where an
 * early calibration extrapolates badly; those views are the useful ones.
 */
export function evaluateView(g: GuideContext, view: View): ViewEvaluation | null {
  const n = view.img.length / 2;
  const xs = new Set<number>(), ys = new Set<number>();
  for (let k = 0; k < n; k++) {
    xs.add(Math.round(view.obj[3 * k] * 1000));
    ys.add(Math.round(view.obj[3 * k + 1] * 1000));
  }
  if (xs.size < 3 || ys.size < 3) return null;
  const ni = g.params.length;
  let pose: Pose, fitRms: number;
  try {
    const r = calibrate([view], {
      model: g.model,
      imageSize: g.imageSize,
      init: g.params,
      fixed: Array.from({ length: ni }, (_, i) => i),
      staged: false,
      maxIterations: 30,
    });
    pose = r.poses[0];
    fitRms = r.rms;
  } catch {
    return null;
  }
  const R = rodrigues(pose.rvec);
  const t = pose.tvec;
  const after = afterAdding(g, view.obj, R, t);
  let cx = 0, cy = 0, cz = 0;
  for (let k = 0; k < n; k++) {
    const X = view.obj[3 * k], Y = view.obj[3 * k + 1], Z = view.obj[3 * k + 2];
    cx += R[0] * X + R[1] * Y + R[2] * Z + t[0];
    cy += R[3] * X + R[4] * Y + R[5] * Z + t[1];
    cz += R[6] * X + R[7] * Y + R[8] * Z + t[2];
  }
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
    fitRms,
  };
}

/** The board's outline projected at pose (R, t): closed polyline and its 4 corners. null if any of it is behind the camera. */
export function projectOutline(
  g: GuideContext,
  board: { width: number; height: number },
  R: ArrayLike<number>,
  t: ArrayLike<number>,
): { outline: number[]; quad: number[] } | null {
  const { width: w, height: h } = board;
  const corners = [[0, 0], [w, 0], [w, h], [0, h]];
  const outline: number[] = [], quad: number[] = [];
  const out = new Float64Array(2);
  for (let e = 0; e < 4; e++) {
    const [x0, y0] = corners[e], [x1, y1] = corners[(e + 1) % 4];
    for (let s = 0; s < OUTLINE_SEG; s++) {
      const f = s / OUTLINE_SEG, X = x0 + (x1 - x0) * f, Y = y0 + (y1 - y0) * f;
      const px = R[0] * X + R[1] * Y + t[0], py = R[3] * X + R[4] * Y + t[1], pz = R[6] * X + R[7] * Y + t[2];
      if (!(pz > 0)) return null;
      g.model.project(g.params, px, py, pz, out);
      if (!Number.isFinite(out[0]) || !Number.isFinite(out[1])) return null;
      outline.push(out[0], out[1]);
      if (s === 0) quad.push(out[0], out[1]);
    }
  }
  outline.push(outline[0], outline[1]);
  return { outline, quad };
}

/** Ry(b) Rx(a): positive a sends the board's bottom edge (+y) away, positive b its right edge (+x). */
function rotXY(tiltXDeg: number, tiltYDeg: number): number[] {
  const a = (tiltXDeg * Math.PI) / 180, b = (tiltYDeg * Math.PI) / 180;
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
  return [cb, sb * sa, sb * ca, 0, ca, -sa, -sb, cb * sa, cb * ca];
}

const SIZES = [0.25, 0.4, 0.6];
/** Where the board goes: pushed against this side of the image (0 left/top, 0.5 centre, 1 right/bottom). */
const ANCHORS = [0, 0.5, 1].flatMap((ay) => [0, 0.5, 1].map((ax) => [ax, ay] as const));
const TILTS: [number, number][] = [[0, 0], [35, 0], [-35, 0], [0, 35], [0, -35], [25, 25], [25, -25], [-25, 25], [-25, -25]];

/** Corner counts on a cols x rows grid over the image, for the coverage bonus. */
export interface Coverage {
  cols: number;
  rows: number;
  counts: number[];
}

/**
 * The most useful next board poses, best first. Candidates: boards of several
 * sizes (fraction of the image width) and tilts, pushed into each corner, to
 * each edge and in the centre of the image, whole board in view. Ranked by how
 * much they would cut the lens uncertainty, with a bonus for landing where no
 * captured corner is yet (`coverage`): variety of position guards against the
 * lens model being wrong where it has no data. Up to `count`, no two of the
 * same place and size.
 */
export function planTargets(g: GuideContext, board: BoardGeometry, count = 5, coverage?: Coverage): PoseTarget[] {
  const [W, H] = g.imageSize;
  const margin = 0.02 * Math.min(W, H);
  const cands: (PoseTarget & { pre: number; key: string; fresh: number })[] = [];
  const nf = g.free.length;
  const nCorners = board.corners.length / 3;
  const hw = board.width / 2, hh = board.height / 2;
  const at = (u: number, v: number, size: number, R: number[]) => {
    const ray = unproject(g.model, g.params, u, v);
    if (!ray) return null;
    const z = (g.focalPx * board.width) / (size * W);
    const centre = [ray[0] * z, ray[1] * z, z];
    const t = [centre[0] - (R[0] * hw + R[1] * hh), centre[1] - (R[3] * hw + R[4] * hh), centre[2] - (R[6] * hw + R[7] * hh)];
    const o = projectOutline(g, board, R, t);
    return o ? { t, centre, ...o } : null;
  };
  for (const size of SIZES)
    for (const [ax, ay] of ANCHORS)
      for (const [tx, ty] of TILTS) {
        const R = rotXY(tx, ty);
        // Place, then slide so the outline's bounding box meets the anchored side (twice: the lens bends it).
        let u = W / 2, v = H / 2;
        let c = at(u, v, size, R);
        for (let it = 0; it < 3 && c; it++) {
          let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
          for (let k = 0; k < c.outline.length; k += 2) {
            x0 = Math.min(x0, c.outline[k]);
            x1 = Math.max(x1, c.outline[k]);
            y0 = Math.min(y0, c.outline[k + 1]);
            y1 = Math.max(y1, c.outline[k + 1]);
          }
          u += ax === 0 ? margin * 1.5 - x0 : ax === 1 ? W - margin * 1.5 - x1 : W / 2 - (x0 + x1) / 2;
          v += ay === 0 ? margin * 1.5 - y0 : ay === 1 ? H - margin * 1.5 - y1 : H / 2 - (y0 + y1) / 2;
          c = at(u, v, size, R);
        }
        if (!c) continue;
        let inside = true;
        for (let k = 0; k < c.outline.length; k += 2)
          if (c.outline[k] < margin || c.outline[k] > W - margin || c.outline[k + 1] < margin || c.outline[k + 1] > H - margin) {
            inside = false;
            break;
          }
        if (!inside) continue;
        // Cheap pre-score (pinhole approximation of where the corners land): current uncertainty there,
        // more for tilted boards; and the share of corners on so far uncovered parts of the image.
        let pre = 0, fresh = 0, m = 0;
        for (let k = 0; k < nCorners; k += 2) {
          const X = board.corners[3 * k], Y = board.corners[3 * k + 1];
          const px = R[0] * X + R[1] * Y + c.t[0], py = R[3] * X + R[4] * Y + c.t[1], pz = R[6] * X + R[7] * Y + c.t[2];
          const qx = (g.focalPx * px) / pz + W / 2, qy = (g.focalPx * py) / pz + H / 2;
          pre += nearestUncertainty(g, qx, qy) ** 2;
          if (coverage) {
            const cell = Math.min(coverage.rows - 1, Math.max(0, Math.floor((coverage.rows * qy) / H))) * coverage.cols + Math.min(coverage.cols - 1, Math.max(0, Math.floor((coverage.cols * qx) / W)));
            if (coverage.counts[cell] < 4) fresh++;
          }
          m++;
        }
        fresh /= Math.max(1, m);
        pre *= (1 + Math.sin((Math.hypot(tx, ty) * Math.PI) / 180)) * (1 + fresh);
        cands.push({ R, t: c.t, outline: c.outline, quad: c.quad, gain: 0, sizeFrac: size, distance: Math.hypot(...c.centre), tiltX: tx, tiltY: ty, pre, fresh, key: `${ax},${ay},${size}` });
      }
  // Exact gain for the most promising (all of them for small models).
  cands.sort((a, b) => b.pre - a.pre);
  const exact = cands.slice(0, nf > 40 ? 40 : cands.length);
  for (const c of exact) {
    const after = afterAdding(g, board.corners, c.R, c.t);
    c.gain = Number.isFinite(after) && g.before > 0 ? 1 - after / g.before : 0;
  }
  const score = (c: (typeof exact)[number]) => c.gain * (1 + 0.75 * c.fresh);
  exact.sort((a, b) => score(b) - score(a));
  const seen = new Set<string>();
  const best: PoseTarget[] = [];
  for (const c of exact) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    const { pre: _pre, key: _key, fresh: _fresh, ...rest } = c;
    best.push(rest);
    if (best.length >= count) break;
  }
  return best;
}

function nearestUncertainty(g: GuideContext, u: number, v: number): number {
  let best = Infinity, val = 0;
  g.Apix.forEach(([x, y], i) => {
    const d = (x - u) ** 2 + (y - v) ** 2;
    if (d < best) {
      best = d;
      val = g.perPixel[i];
    }
  });
  return val;
}

/** A rough prior on the intrinsics (information per param, in guideContext's units) for planning before any calibration. */
export function nominalPrior(params: ArrayLike<number>, imageSize: [number, number], sigma: number): Float64Array {
  const pr = new Float64Array(params.length);
  for (let i = 0; i < params.length; i++) {
    const sd = i < 2 ? 0.3 * params[0] : i < 4 ? 0.1 * imageSize[0] : 0.5;
    pr[i] = (sigma / sd) ** 2;
  }
  return pr;
}

/** Fit each view's pose with the lens held fixed (for planning before there is a calibration). */
export function fitPoses(views: View[], model: LensModel, params: ArrayLike<number>, imageSize: [number, number]): Pose[] {
  const ni = params.length;
  return views.map((v) => {
    try {
      return calibrate([v], { model, imageSize, init: Float64Array.from(params), fixed: Array.from({ length: ni }, (_, i) => i), staged: false, maxIterations: 30 }).poses[0];
    } catch {
      return { rvec: [0, 0, 0], tvec: [0, 0, 1e9] };
    }
  });
}
