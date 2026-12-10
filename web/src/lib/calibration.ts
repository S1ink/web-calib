// Calibration request/response types and the main-thread client for the solver worker.
import type { CalibrationResult } from "../calib/solver";

export const MODELS = {
  opencv4: { label: "OPENCV4 (k1 k2 p1 p2)", ros: "plumb_bob" },
  opencv5: { label: "OPENCV5 (k1 k2 p1 p2 k3)", ros: "plumb_bob" },
  opencv8: { label: "OPENCV8 (rational: k1–k6 p1 p2)", ros: "rational_polynomial" },
  splined: { label: "Splined stereographic (mrcal)", ros: null },
} as const;
export type ModelName = keyof typeof MODELS;

export interface CalibrationInput {
  model: ModelName;
  imageSize: [number, number];
  outlierSigma: number;
  /** Control points across, for the splined model. */
  splineNx: number;
  /** Per frame: object points (mm, flat xyz) and pixels (flat uv). */
  views: { frameId: number; obj: Float64Array; img: Float64Array }[];
}

export interface CalibrationOutput extends CalibrationResult {
  imageSize: [number, number];
  frameIds: number[];
  /** Per frame, the residual (observed - projected) of each point, flat [du, dv, ...]. */
  residuals: Float64Array[];
  /** Per frame, the observed pixels (as passed in), for plots. */
  pixels: Float64Array[];
  K: number[];
  dist: number[];
  solvedAt: string;
  outlierSigma: number;
  /** Projection uncertainty over the image (null if it could not be computed). */
  uncertainty: UncertaintyGrid | null;
}

/**
 * Worst-direction standard deviation of projection (px) at the centres of a
 * cols x rows grid over the image, row-major; NaN where the lens model cannot
 * be inverted. mrcal's mean-pcam method, for per-axis pixel noise sigmaPx.
 */
export interface UncertaintyGrid {
  cols: number;
  rows: number;
  sigmaPx: number;
  /** Typical board distance (median over views), in target units (mm). */
  rangeMm: number;
  infinity: number[];
  range: number[];
  timeMs: number;
}

let worker: Worker | null = null;

export function runCalibration(input: CalibrationInput): Promise<CalibrationOutput> {
  worker ??= new Worker(new URL("../workers/calibrate.worker.ts", import.meta.url), { type: "module" });
  const w = worker;
  return new Promise((resolve, reject) => {
    w.onmessage = (e) => (e.data.type === "result" ? resolve(e.data.result) : reject(new Error(e.data.text)));
    w.onerror = (e) => reject(new Error(e.message || "Solver worker failed"));
    w.postMessage(input);
  });
}
