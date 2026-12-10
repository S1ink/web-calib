// Joint intrinsics + per-view pose calibration by Levenberg-Marquardt, using
// the problem's block structure. The normal equations are
//
//   [ U    W ] [di]   [gi]        U  : intrinsics x intrinsics (dense, small)
//   [ W^T  V ] [dp] = [gp]        V  : block-diagonal, one 6x6 block per view
//                                 W  : intrinsics x 6 per view
//
// and the pose blocks are eliminated with the Schur complement
//   S = U - sum_j W_j V_j^-1 W_j^T,
// so each iteration costs O(views * (6^3 + n_intrinsics^2 * 6)) instead of a
// dense solve over all 6 * views + n_intrinsics parameters (what
// cv::calibrateCamera does).
//
// Poses are updated multiplicatively, R <- exp([w]x) R, t <- t + dt.
import { cholesky, choleskyInverse, choleskySolve } from "./linalg";
import { focalFromHomographies, homography, poseFromHomography } from "./init";
import type { LensModel } from "./lensmodels";
import { rodrigues, rotationVector } from "./rotation";
import type { Pose, View } from "./types";

export interface CalibrateOptions {
  model: LensModel;
  imageSize: [number, number];
  /**
   * Starting intrinsics. "homography" (default) estimates the focal length from
   * the views' homographies with the principal point at the image centre, and
   * falls back to "guess" (f = 0.8 * width, MRCalibration's default) if that fails.
   */
  init?: "homography" | "guess" | Float64Array;
  /** Intrinsics to hold fixed, by index into model.paramNames. */
  fixed?: number[];
  /**
   * Solve in the model's stages (pinhole first, then more coefficients) before
   * the full solve. Default: true unless init is an explicit params vector.
   */
  staged?: boolean;
  /**
   * Outlier rejection: after solving, drop corners whose residual exceeds
   * k * max(sigma, sigma of their view), with sigmas estimated robustly from the
   * inliers' residuals, re-solve, and repeat until the inlier set stops
   * changing. The per-view term keeps a uniformly noisier view (slight blur)
   * from losing its corners: only points that stand out within their own view
   * go. 0 or undefined: off.
   */
  outlierSigma?: number;
  /**
   * Lower bound for the global sigma used by outlier rejection (px). For
   * evaluating held-out views with a lens fitted elsewhere: their threshold is
   * then at least k times the fit's sigma, as it would have been in the fit.
   */
  sigmaFloorPx?: number;
  maxIterations?: number;
  /** Stop when an accepted step lowers the cost by less than this fraction. */
  costTolerance?: number;
  onIteration?: (info: { iteration: number; rms: number; lambda: number }) => void;
}

export interface CalibrationResult {
  model: string;
  paramNames: string[];
  params: number[];
  /** Standard deviation of each intrinsic, from the posterior covariance (sigma estimated from the residuals). */
  paramStd: number[];
  /** Intrinsics covariance (row-major), marginalised over poses. */
  covariance: number[];
  /** RMS over the inliers (all points when rejection is off). */
  rms: number;
  /** Per-view RMS over that view's inliers (NaN if a view has none). */
  perViewRms: number[];
  poses: Pose[];
  /** Per view, 1 for each point used in the final solve, 0 for rejected outliers. */
  inliers: Uint8Array[];
  outlierCount: number;
  /** Lowest per-view rejection threshold, k * sigma (px); 0 if rejection is off. */
  outlierThresholdPx: number;
  /** Per view, the rejection threshold used (px); 0 if rejection is off. */
  viewThresholdsPx: number[];
  /** Robust per-axis residual sigma of the inliers (px). */
  sigmaPx: number;
  /** Views left with too few inliers to constrain a pose; they no longer affect the solve. */
  droppedViews: number[];
  /** Total LM iterations, over all stages. */
  iterations: number;
  stopReason: "converged" | "max-iterations" | "no-progress";
  timeMs: number;
  /** RMS after each accepted step, starting with the initial estimate. */
  rmsHistory: number[];
  initialParams: number[];
}

const POSE = 6;

export function calibrate(views: View[], options: CalibrateOptions): CalibrationResult {
  const t0 = performance.now();
  const { model, imageSize } = options;
  const nv = views.length;

  // ---- initial estimate ----
  const [w, h] = imageSize;
  const hs = views.map(homography);
  let params: Float64Array;
  if (options.init instanceof Float64Array) {
    params = Float64Array.from(options.init);
  } else {
    const f = options.init === "guess" ? null : focalFromHomographies(hs, w / 2, h / 2);
    params = f ? model.initialParams(f.fx, f.fy, w / 2, h / 2) : model.initialParams(0.8 * w, 0.8 * w, w / 2, h / 2);
  }
  const initialParams = Array.from(params);
  const R = new Float64Array(9 * nv);
  const t = new Float64Array(3 * nv);
  hs.forEach((H, j) => {
    const pose = poseFromHomography(H, params[0], params[1], params[2], params[3]);
    R.set(pose.R, 9 * j);
    t.set(pose.t, 3 * j);
  });

  const staged = options.staged ?? !(options.init instanceof Float64Array);
  const userFixed = options.fixed ?? [];
  let iterations = 0;
  const rmsHistory: number[] = [];
  if (staged) {
    for (const stage of model.stages) {
      const r = refine(views, options, params, R, t, [...userFixed, ...stage], false);
      iterations += r.iterations;
      rmsHistory.push(...r.rmsHistory);
    }
  }
  const active = views.map((v) => new Uint8Array(v.img.length / 2).fill(1));
  // Models may fix some intrinsics in the final solve, but only after staging (or init) gave them values.
  const finalFixed = staged || options.init instanceof Float64Array ? [...userFixed, ...(model.finalFixed ?? [])] : userFixed;
  let result = refine(views, options, params, R, t, finalFixed, true, active);
  iterations += result.iterations;
  rmsHistory.push(...result.rmsHistory);
  let threshold = 0;
  let viewThresholds = views.map(() => 0);
  const k = options.outlierSigma ?? 0;
  if (k > 0) {
    for (let round = 0; round < 10; round++) {
      const res = residualNorms(views, options.model, params, R, t);
      const sigma = Math.max(robustSigma(res, active), options.sigmaFloorPx ?? 0);
      threshold = k * sigma;
      viewThresholds = res.map((n, j) => {
        const sv = robustSigma([n], [active[j]], MIN_VIEW_SIGMA_POINTS);
        return k * Math.max(sigma, sv);
      });
      let changed = false;
      res.forEach((norms, j) => {
        const thr = viewThresholds[j];
        let n = 0;
        for (let i = 0; i < norms.length; i++) n += norms[i] <= thr ? 1 : 0;
        const keepView = n >= MIN_VIEW_POINTS;
        for (let i = 0; i < norms.length; i++) {
          const a = keepView && norms[i] <= thr ? 1 : 0;
          if (a !== active[j][i]) changed = true;
          active[j][i] = a;
        }
      });
      if (!changed) break;
      result = refine(views, options, params, R, t, finalFixed, true, active);
      iterations += result.iterations;
      rmsHistory.push(...result.rmsHistory);
    }
  }
  const outlierCount = active.reduce((s, a) => s + a.length - a.reduce((x, y) => x + y, 0), 0);
  return {
    ...result,
    inliers: active,
    outlierCount,
    outlierThresholdPx: threshold,
    viewThresholdsPx: viewThresholds,
    sigmaPx: robustSigma(residualNorms(views, options.model, params, R, t), active),
    droppedViews: active.flatMap((a, j) => (a.some((x) => x) ? [] : [j])),
    iterations,
    rmsHistory,
    initialParams,
    timeMs: performance.now() - t0,
  };
}

/** Fewer inliers than this and a view's pose is not trusted: the whole view is dropped. */
const MIN_VIEW_POINTS = 6;
/** A view's own sigma is used only when it has at least this many inliers. */
const MIN_VIEW_SIGMA_POINTS = 12;

/** Residual (du, dv) of every point under the given estimate, flat per view. */
export function residualVectors(views: View[], model: LensModel, params: Float64Array, R: Float64Array, t: Float64Array): Float64Array[] {
  const pix = new Float64Array(2);
  return views.map((v, j) => {
    const out = new Float64Array(v.img.length);
    const r = 9 * j, q = 3 * j;
    for (let k = 0; k < v.img.length / 2; k++) {
      const X = v.obj[3 * k], Y = v.obj[3 * k + 1], Z = v.obj[3 * k + 2];
      model.project(
        params,
        R[r] * X + R[r + 1] * Y + R[r + 2] * Z + t[q],
        R[r + 3] * X + R[r + 4] * Y + R[r + 5] * Z + t[q + 1],
        R[r + 6] * X + R[r + 7] * Y + R[r + 8] * Z + t[q + 2],
        pix,
      );
      out[2 * k] = v.img[2 * k] - pix[0];
      out[2 * k + 1] = v.img[2 * k + 1] - pix[1];
    }
    return out;
  });
}

function residualNorms(views: View[], model: LensModel, params: Float64Array, R: Float64Array, t: Float64Array): Float64Array[] {
  return residualVectors(views, model, params, R, t).map((r) => {
    const n = new Float64Array(r.length / 2);
    for (let k = 0; k < n.length; k++) n[k] = Math.hypot(r[2 * k], r[2 * k + 1]);
    return n;
  });
}

/**
 * Robust per-axis sigma from residual magnitudes of the active points: for 2D
 * Gaussian noise the magnitude is Rayleigh distributed, median = sigma * sqrt(2 ln 2).
 */
function robustSigma(norms: Float64Array[], active: Uint8Array[], minPoints = 1): number {
  const vals: number[] = [];
  norms.forEach((n, j) => n.forEach((v, i) => active[j][i] && vals.push(v)));
  if (vals.length < minPoints) return 0;
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)] / Math.sqrt(2 * Math.LN2);
}

/** One LM solve from (params, R, t), updated in place. */
function refine(
  views: View[],
  options: CalibrateOptions,
  params: Float64Array,
  R: Float64Array,
  t: Float64Array,
  fixedList: number[],
  final: boolean,
  active?: Uint8Array[],
): Omit<CalibrationResult, "initialParams" | "timeMs" | "inliers" | "outlierCount" | "outlierThresholdPx" | "viewThresholdsPx" | "sigmaPx" | "droppedViews"> {
  const { model } = options;
  const ni = model.paramNames.length;
  const nv = views.length;
  const maxIterations = options.maxIterations ?? 500;
  const costTolerance = options.costTolerance ?? 1e-14;
  const fixed = new Set(fixedList);
  const on = (j: number, k: number) => !active || active[j][k] === 1;
  const nPoints = views.reduce((s, v, j) => {
    let n = 0;
    for (let k = 0; k < v.img.length / 2; k++) n += on(j, k) ? 1 : 0;
    return s + n;
  }, 0);
  // Views with no active points keep their pose; their blocks are made trivially invertible.
  const viewOn = views.map((v, j) => {
    for (let k = 0; k < v.img.length / 2; k++) if (on(j, k)) return true;
    return false;
  });

  // ---- buffers ----
  const U = new Float64Array(ni * ni);
  const gi = new Float64Array(ni);
  const V = new Float64Array(36 * nv);
  const W = new Float64Array(ni * POSE * nv);
  const gp = new Float64Array(POSE * nv);
  const S = new Float64Array(ni * ni);
  const rhs = new Float64Array(ni);
  const Vinv = new Float64Array(36 * nv);
  const WVinv = new Float64Array(ni * POSE);
  const di = new Float64Array(ni);
  const dp = new Float64Array(POSE * nv);
  const pix = new Float64Array(2);
  const jp = new Float64Array(6);
  const ji = new Float64Array(2 * ni);
  const jpose = new Float64Array(12);
  const trialParams = new Float64Array(ni);
  const trialR = new Float64Array(9 * nv);
  const trialT = new Float64Array(3 * nv);
  const dR = new Float64Array(9);
  const sparse = !!model.support;
  /** Per view, which intrinsics rows of W are nonzero (all for dense models). */
  const allRows = Int32Array.from({ length: ni }, (_, a) => a);
  const viewRows: Int32Array[] = views.map(() => allRows);
  const rowMark = new Uint8Array(ni);

  const reg = model.regularization;
  /** Sum of squared regularisation residuals (0 for models without). */
  function regCost(p: Float64Array): number {
    if (!reg) return 0;
    let total = 0;
    for (let i = 0; i < reg.idx.length; i++) {
      const idx = reg.idx[i], c = reg.coef[i];
      let r = 0;
      for (let k = 0; k < idx.length; k++) r += c[k] * p[idx[k]];
      total += r * r;
    }
    return total;
  }

  /** Sum of squared residuals plus regularisation; Infinity if any point is behind the camera. */
  function cost(p: Float64Array, Rs: Float64Array, ts: Float64Array, perView?: number[]): number {
    let total = regCost(p);
    for (let j = 0; j < nv; j++) {
      const { obj, img } = views[j];
      const r = 9 * j, q = 3 * j;
      let sum = 0;
      let count = 0;
      for (let k = 0, n = img.length / 2; k < n; k++) {
        if (!on(j, k)) continue;
        count++;
        const X = obj[3 * k], Y = obj[3 * k + 1], Z = obj[3 * k + 2];
        const px = Rs[r] * X + Rs[r + 1] * Y + Rs[r + 2] * Z + ts[q];
        const py = Rs[r + 3] * X + Rs[r + 4] * Y + Rs[r + 5] * Z + ts[q + 1];
        const pz = Rs[r + 6] * X + Rs[r + 7] * Y + Rs[r + 8] * Z + ts[q + 2];
        if (!(pz > 0)) return Infinity;
        model.project(p, px, py, pz, pix);
        const eu = pix[0] - img[2 * k], ev = pix[1] - img[2 * k + 1];
        sum += eu * eu + ev * ev;
      }
      if (perView) perView.push(count ? Math.sqrt(sum / count) : NaN);
      total += sum;
    }
    return total;
  }

  /** Build U, W, V and gradients at the current estimate. */
  function buildNormalEquations() {
    U.fill(0); gi.fill(0); V.fill(0); W.fill(0); gp.fill(0);
    for (let j = 0; j < nv; j++) {
      const { obj, img } = views[j];
      const r = 9 * j, q = 3 * j;
      const Vj = 36 * j, Wj = ni * POSE * j, gj = POSE * j;
      for (let k = 0, n = img.length / 2; k < n; k++) {
        if (!on(j, k)) continue;
        const X = obj[3 * k], Y = obj[3 * k + 1], Z = obj[3 * k + 2];
        const ax = R[r] * X + R[r + 1] * Y + R[r + 2] * Z;
        const ay = R[r + 3] * X + R[r + 4] * Y + R[r + 5] * Z;
        const az = R[r + 6] * X + R[r + 7] * Y + R[r + 8] * Z;
        model.project(params, ax + t[q], ay + t[q + 1], az + t[q + 2], pix, jp, ji);
        const e0 = pix[0] - img[2 * k], e1 = pix[1] - img[2 * k + 1];
        // d(point)/d(w) = -[a]x  =>  rows of jp times [[0, az, -ay], [-az, 0, ax], [ay, -ax, 0]]
        for (let row = 0; row < 2; row++) {
          const j0 = jp[3 * row], j1 = jp[3 * row + 1], j2 = jp[3 * row + 2];
          const o = 6 * row;
          jpose[o] = -j1 * az + j2 * ay;
          jpose[o + 1] = j0 * az - j2 * ax;
          jpose[o + 2] = -j0 * ay + j1 * ax;
          jpose[o + 3] = j0;
          jpose[o + 4] = j1;
          jpose[o + 5] = j2;
        }
        for (const f of fixed) { ji[f] = 0; ji[ni + f] = 0; }
        if (sparse) {
          const sup = model.support!, ns = model.supportCount!;
          for (let x = 0; x < ns; x++) {
            const a = sup[x];
            const ja0 = ji[a], ja1 = ji[ni + a];
            if (ja0 === 0 && ja1 === 0) continue;
            rowMark[a] = 1;
            gi[a] += ja0 * e0 + ja1 * e1;
            for (let y = 0; y < ns; y++) {
              const b = sup[y];
              if (b >= a) U[a * ni + b] += ja0 * ji[b] + ja1 * ji[ni + b];
            }
            for (let b = 0; b < POSE; b++) W[Wj + a * POSE + b] += ja0 * jpose[b] + ja1 * jpose[6 + b];
          }
        } else {
          // U += Ji^T Ji, gi += Ji^T e
          for (let a = 0; a < ni; a++) {
            const ja0 = ji[a], ja1 = ji[ni + a];
            if (ja0 === 0 && ja1 === 0) continue;
            gi[a] += ja0 * e0 + ja1 * e1;
            for (let b = a; b < ni; b++) U[a * ni + b] += ja0 * ji[b] + ja1 * ji[ni + b];
            // W += Ji^T Jpose
            for (let b = 0; b < POSE; b++) W[Wj + a * POSE + b] += ja0 * jpose[b] + ja1 * jpose[6 + b];
          }
        }
        // V += Jpose^T Jpose, gp += Jpose^T e
        for (let a = 0; a < POSE; a++) {
          const pa0 = jpose[a], pa1 = jpose[6 + a];
          gp[gj + a] += pa0 * e0 + pa1 * e1;
          for (let b = a; b < POSE; b++) V[Vj + a * 6 + b] += pa0 * jpose[b] + pa1 * jpose[6 + b];
        }
      }
      for (let a = 0; a < POSE; a++) for (let b = 0; b < a; b++) V[Vj + a * 6 + b] = V[Vj + b * 6 + a];
      if (!viewOn[j]) for (let a = 0; a < POSE; a++) V[Vj + a * 7] = 1;
      if (sparse) {
        const rows: number[] = [];
        for (let a = 0; a < ni; a++) if (rowMark[a]) { rows.push(a); rowMark[a] = 0; }
        viewRows[j] = Int32Array.from(rows);
      }
    }
    if (reg) {
      // Linear residuals r = c . p[idx]: U += c c^T, gi += c r
      for (let i = 0; i < reg.idx.length; i++) {
        const idx = reg.idx[i], c = reg.coef[i];
        let r = 0;
        for (let k = 0; k < idx.length; k++) r += c[k] * params[idx[k]];
        for (let k = 0; k < idx.length; k++) {
          const a = idx[k];
          gi[a] += c[k] * r;
          for (let l = 0; l < idx.length; l++) if (idx[l] >= a) U[a * ni + idx[l]] += c[k] * c[l];
        }
      }
    }
    for (let a = 0; a < ni; a++) for (let b = 0; b < a; b++) U[a * ni + b] = U[b * ni + a];
    for (const f of fixed) U[f * ni + f] = 1;
  }

  /**
   * Solve (H + lambda * diag(H)) d = -g via the Schur complement. Writes di, dp.
   * With lambda = 0 and wantCovariance, returns S^-1 (the intrinsics block of H^-1).
   */
  function solveStep(lambda: number, wantCovariance = false): Float64Array | null {
    S.set(U);
    for (let a = 0; a < ni; a++) S[a * ni + a] *= 1 + lambda;
    for (let a = 0; a < ni; a++) rhs[a] = -gi[a];
    const Vj = new Float64Array(36);
    for (let j = 0; j < nv; j++) {
      Vj.set(V.subarray(36 * j, 36 * j + 36));
      for (let a = 0; a < POSE; a++) Vj[a * 6 + a] *= 1 + lambda;
      if (!cholesky(Vj, POSE)) return null;
      const inv = choleskyInverse(Vj, POSE);
      Vinv.set(inv, 36 * j);
      const Wj = ni * POSE * j;
      const rows = viewRows[j];
      // WVinv = W_j V_j^-1 (rows of W_j outside `rows` are zero)
      for (const a of rows)
        for (let b = 0; b < POSE; b++) {
          let s = 0;
          for (let c = 0; c < POSE; c++) s += W[Wj + a * POSE + c] * inv[c * 6 + b];
          WVinv[a * POSE + b] = s;
        }
      // S -= WVinv W_j^T ; rhs -= WVinv * (-gp_j)
      for (const a of rows) {
        for (const b of rows) {
          let s = 0;
          for (let c = 0; c < POSE; c++) s += WVinv[a * POSE + c] * W[Wj + b * POSE + c];
          S[a * ni + b] -= s;
        }
        let s = 0;
        for (let c = 0; c < POSE; c++) s += WVinv[a * POSE + c] * gp[POSE * j + c];
        rhs[a] += s;
      }
    }
    for (const f of fixed) {
      for (let a = 0; a < ni; a++) { S[f * ni + a] = 0; S[a * ni + f] = 0; }
      S[f * ni + f] = 1;
      rhs[f] = 0;
    }
    if (!cholesky(S, ni)) return null;
    di.set(rhs);
    choleskySolve(S, ni, di);
    // dp_j = V_j^-1 (-gp_j - W_j^T di)
    for (let j = 0; j < nv; j++) {
      const Wj = ni * POSE * j;
      const b6 = new Float64Array(6);
      for (let c = 0; c < POSE; c++) {
        let s = -gp[POSE * j + c];
        for (let a = 0; a < ni; a++) s -= W[Wj + a * POSE + c] * di[a];
        b6[c] = s;
      }
      for (let a = 0; a < POSE; a++) {
        let s = 0;
        for (let c = 0; c < POSE; c++) s += Vinv[36 * j + a * 6 + c] * b6[c];
        dp[POSE * j + a] = s;
      }
    }
    return wantCovariance ? choleskyInverse(S, ni) : di;
  }

  function applyStep() {
    for (let a = 0; a < ni; a++) trialParams[a] = params[a] + di[a];
    for (let j = 0; j < nv; j++) {
      rodrigues(dp.subarray(POSE * j, POSE * j + 3), dR);
      const r = 9 * j;
      for (let a = 0; a < 3; a++)
        for (let b = 0; b < 3; b++)
          trialR[r + a * 3 + b] = dR[a * 3] * R[r + b] + dR[a * 3 + 1] * R[r + 3 + b] + dR[a * 3 + 2] * R[r + 6 + b];
      for (let a = 0; a < 3; a++) trialT[3 * j + a] = t[3 * j + a] + dp[POSE * j + 3 + a];
    }
  }

  // ---- LM loop (Nielsen damping update) ----
  let F = cost(params, R, t);
  if (!Number.isFinite(F)) throw new Error("Initial poses put target points behind the camera");
  const dataRms = (total: number, p: Float64Array) => Math.sqrt(Math.max(0, total - regCost(p)) / nPoints);
  const rmsHistory = [dataRms(F, params)];
  let lambda = 1e-3;
  let nu = 2;
  let iterations = 0;
  let stopReason: CalibrationResult["stopReason"] = "max-iterations";
  let needBuild = true;

  while (iterations < maxIterations) {
    iterations++;
    if (needBuild) buildNormalEquations();
    const step = solveStep(lambda);
    if (!step) {
      lambda *= nu;
      nu *= 2;
      needBuild = false;
      if (lambda > 1e16) { stopReason = "no-progress"; break; }
      continue;
    }
    applyStep();
    const Fnew = cost(trialParams, trialR, trialT);
    // Predicted reduction of 0.5*|e|^2: 0.5 * d^T (lambda * D d - g)
    let pred = 0;
    for (let a = 0; a < ni; a++) pred += di[a] * (lambda * U[a * ni + a] * di[a] - gi[a]);
    for (let j = 0; j < nv; j++)
      for (let a = 0; a < POSE; a++) {
        const d = dp[POSE * j + a];
        pred += d * (lambda * V[36 * j + a * 7] * d - gp[POSE * j + a]);
      }
    pred *= 0.5;
    const actual = 0.5 * (F - Fnew);
    const rho = pred > 0 ? actual / pred : -1;
    if (Number.isFinite(Fnew) && rho > 0) {
      params.set(trialParams);
      R.set(trialR);
      t.set(trialT);
      const relative = (F - Fnew) / F;
      F = Fnew;
      rmsHistory.push(dataRms(F, params));
      lambda *= Math.max(1 / 3, 1 - (2 * rho - 1) ** 3);
      nu = 2;
      needBuild = true;
      if (final) options.onIteration?.({ iteration: iterations, rms: dataRms(F, params), lambda });
      if (relative < costTolerance) { stopReason = "converged"; break; }
    } else {
      lambda *= nu;
      nu *= 2;
      needBuild = false;
      if (lambda > 1e16) { stopReason = "converged"; break; } // no descent direction left at machine precision
    }
  }

  // ---- outputs ----
  buildNormalEquations();
  const covUnit = solveStep(0, true);
  const dof = Math.max(1, 2 * nPoints - (ni - fixed.size) - POSE * viewOn.filter(Boolean).length);
  const sigma2 = Math.max(0, F - regCost(params)) / dof;
  const covariance = covUnit ? Array.from(covUnit, (v) => v * sigma2) : new Array(ni * ni).fill(NaN);
  for (const f of fixed) for (let a = 0; a < ni; a++) { covariance[f * ni + a] = 0; covariance[a * ni + f] = 0; }
  const perViewRms: number[] = [];
  cost(params, R, t, perViewRms);
  const poses: Pose[] = [];
  for (let j = 0; j < nv; j++)
    poses.push({ rvec: Array.from(rotationVector(R.subarray(9 * j, 9 * j + 9))), tvec: Array.from(t.subarray(3 * j, 3 * j + 3)) });

  return {
    model: model.name,
    paramNames: [...model.paramNames],
    params: Array.from(params),
    paramStd: Array.from({ length: ni }, (_, a) => Math.sqrt(Math.max(0, covariance[a * ni + a]))),
    covariance,
    rms: dataRms(F, params),
    perViewRms,
    poses,
    iterations,
    stopReason,
    rmsHistory,
  };
}
