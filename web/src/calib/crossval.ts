// Lens model comparison by cross-validation over frames.
//
// RMS on the frames a model was fitted to always falls as parameters are
// added, so it cannot choose a model. Here each model is fitted on k-1 folds
// of the frames; each held-out frame then gets its own pose fitted with the
// lens held fixed, and its error is what the model predicts for an image it
// did not see. Extra coefficients that only fit noise make that error worse.

import type { LensModel } from "./lensmodels";
import { calibrate } from "./solver";
import type { View } from "./types";

export interface CrossValOptions {
  imageSize: [number, number];
  /** Outlier rejection, as in calibrate() (0 = off). Held-out frames use the same rule. */
  outlierSigma?: number;
  /** Number of folds (frames are assigned round-robin). Default 5, at most the number of views. */
  folds?: number;
  onProgress?: (done: number, total: number) => void;
}

export interface ModelScore {
  model: string;
  nParams: number;
  /** RMS of the fit to all frames (inliers). */
  fitRms: number;
  /** RMS of the held-out frames' residuals (inliers), over all folds. */
  cvRms: number;
  /** Held-out corners rejected as outliers. */
  cvRejected: number;
  /** Per view (in input order): held-out mean squared residual (px^2), NaN if the view could not be evaluated. */
  viewMse: number[];
  /** cvRms relative to the best model's, minus 1 (0 for the best). */
  relToBest: number;
  /**
   * Paired comparison with the best model over views: mean of log(MSE / best MSE)
   * and its standard error. Log ratios are scale-free, so a few views where a
   * model extrapolates badly cannot swamp the test the way raw MSE differences do.
   */
  diffMean: number;
  diffSe: number;
  /**
   * As good as the best: not significantly worse (mean log ratio <= 2 standard
   * errors) and held-out RMS within EQUIVALENT_MAX_REL of the best.
   */
  equivalent: boolean;
}

export interface CrossValResult {
  folds: number;
  scores: ModelScore[];
  /** The fewest-parameter model that is equivalent to the best. */
  recommended: string;
  best: string;
  timeMs: number;
}

/** A model whose held-out RMS is more than this fraction above the best is never "as good". */
export const EQUIVALENT_MAX_REL = 0.1;

export function crossValidate(views: View[], models: LensModel[], options: CrossValOptions): CrossValResult {
  const t0 = performance.now();
  const nv = views.length;
  const K = Math.min(options.folds ?? 5, nv);
  if (K < 2) throw new Error("Cross-validation needs at least 2 frames.");
  const k = options.outlierSigma ?? 0;
  const total = models.length * (K + 1);
  let done = 0;

  const raw = models.map((model) => {
    const ni = model.paramNames.length;
    const allFixed = Array.from({ length: ni }, (_, i) => i);
    const full = calibrate(views, { model, imageSize: options.imageSize, outlierSigma: k });
    options.onProgress?.(++done, total);
    const viewMse = new Array<number>(nv).fill(NaN);
    let sse = 0, count = 0, rejected = 0;
    for (let f = 0; f < K; f++) {
      const train: View[] = [], test: number[] = [];
      views.forEach((v, j) => (j % K === f ? test.push(j) : train.push(v)));
      const fit = calibrate(train, { model, imageSize: options.imageSize, outlierSigma: k });
      const lens = Float64Array.from(fit.params);
      for (const j of test) {
        try {
          const r = calibrate([views[j]], {
            model,
            imageSize: options.imageSize,
            init: lens,
            fixed: allFixed,
            staged: false,
            outlierSigma: k,
            sigmaFloorPx: fit.sigmaPx,
          });
          const n = r.inliers[0].reduce((s, x) => s + x, 0);
          if (!n || !Number.isFinite(r.rms)) continue;
          viewMse[j] = r.rms * r.rms;
          sse += r.rms * r.rms * n;
          count += n;
          rejected += r.inliers[0].length - n;
        } catch {
          // A held-out view whose pose cannot be fitted stays NaN.
        }
      }
      options.onProgress?.(++done, total);
    }
    return { model: model.name, nParams: ni, fitRms: full.rms, cvRms: Math.sqrt(sse / Math.max(1, count)), cvRejected: rejected, viewMse };
  });

  const bestIdx = raw.reduce((b, r, i) => (r.cvRms < raw[b].cvRms ? i : b), 0);
  const best = raw[bestIdx];
  const scores: ModelScore[] = raw.map((r) => {
    const d: number[] = [];
    r.viewMse.forEach((m, j) => {
      const b = best.viewMse[j];
      if (Number.isFinite(m) && Number.isFinite(b) && m > 0 && b > 0) d.push(Math.log(m / b));
    });
    const mean = d.reduce((s, x) => s + x, 0) / Math.max(1, d.length);
    const sd = Math.sqrt(d.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, d.length - 1));
    const se = sd / Math.sqrt(Math.max(1, d.length));
    const relToBest = r.cvRms / best.cvRms - 1;
    return {
      ...r,
      relToBest,
      diffMean: mean,
      diffSe: se,
      equivalent: r === best || (mean <= 2 * se && relToBest <= EQUIVALENT_MAX_REL),
    };
  });
  const recommended = [...scores].filter((s) => s.equivalent).sort((a, b) => a.nParams - b.nParams)[0].model;
  return { folds: K, scores, recommended, best: best.model, timeMs: performance.now() - t0 };
}
