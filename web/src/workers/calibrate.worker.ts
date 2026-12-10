/// <reference lib="webworker" />
import { LENS_MODELS } from "../calib/lensmodels";
import { splinedModelFor } from "../calib/splined";
import { projectionCovariance, uncertaintyContext, worstDirectionStdev } from "../calib/uncertainty";
import type { UncertaintyGrid } from "../lib/calibration";
import { rodrigues } from "../calib/rotation";
import { calibrate } from "../calib/solver";
import type { CalibrationInput, CalibrationOutput } from "../lib/calibration";

self.onmessage = (e: MessageEvent<CalibrationInput>) => {
  try {
    const { model: name, imageSize, views, outlierSigma, splineNx } = e.data;
    const model = name === "splined" ? splinedModelFor(views, imageSize, splineNx) : LENS_MODELS[name]();
    const r = calibrate(views, { model, imageSize, outlierSigma });
    const params = Float64Array.from(r.params);
    /** Projection uncertainty on a grid over the image (mrcal mean-pcam). */
    const uncertaintyGrid = (): UncertaintyGrid | null => {
      try {
        const t0 = performance.now();
        const ctx = uncertaintyContext(views, model, r.params, r.poses, { inliers: r.inliers });
        // mrcal's noise estimate: per-axis sigma from the residuals, no dof correction
        const sigmaPx = r.rms / Math.SQRT2;
        const dists = r.poses.map((p) => Math.hypot(...p.tvec)).sort((a, b) => a - b);
        const rangeMm = dists[Math.floor(dists.length / 2)];
        const cols = 32, rows = Math.max(2, Math.round((cols * imageSize[1]) / imageSize[0]));
        const infinity: number[] = [], range: number[] = [];
        for (let j = 0; j < rows; j++)
          for (let i = 0; i < cols; i++) {
            const u = ((i + 0.5) * imageSize[0]) / cols - 0.5, v = ((j + 0.5) * imageSize[1]) / rows - 0.5;
            const ci = projectionCovariance(ctx, u, v, Infinity, sigmaPx);
            const cr = projectionCovariance(ctx, u, v, rangeMm, sigmaPx);
            infinity.push(ci ? worstDirectionStdev(ci) : NaN);
            range.push(cr ? worstDirectionStdev(cr) : NaN);
          }
        return { cols, rows, sigmaPx, rangeMm, infinity, range, timeMs: performance.now() - t0 };
      } catch {
        return null;
      }
    };
    const R = new Float64Array(9);
    const pix = new Float64Array(2);
    const residuals = views.map((v, j) => {
      rodrigues(r.poses[j].rvec, R);
      const t = r.poses[j].tvec;
      const out = new Float64Array(v.img.length);
      for (let k = 0; k < v.img.length / 2; k++) {
        const X = v.obj[3 * k], Y = v.obj[3 * k + 1], Z = v.obj[3 * k + 2];
        model.project(
          params,
          R[0] * X + R[1] * Y + R[2] * Z + t[0],
          R[3] * X + R[4] * Y + R[5] * Z + t[1],
          R[6] * X + R[7] * Y + R[8] * Z + t[2],
          pix,
        );
        out[2 * k] = v.img[2 * k] - pix[0];
        out[2 * k + 1] = v.img[2 * k + 1] - pix[1];
      }
      return out;
    });
    const [fx, fy, cx, cy] = r.params;
    const result: CalibrationOutput = {
      ...r,
      imageSize,
      frameIds: views.map((v) => v.frameId),
      residuals,
      pixels: views.map((v) => v.img),
      K: [fx, 0, cx, 0, fy, cy, 0, 0, 1],
      dist: r.params.slice(4),
      solvedAt: new Date().toISOString(),
      outlierSigma,
      uncertainty: uncertaintyGrid(),
    };
    self.postMessage({ type: "result", result });
  } catch (err) {
    self.postMessage({ type: "error", text: String((err as Error)?.message ?? err) });
  }
};
