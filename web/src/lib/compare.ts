// Client for the model-comparison worker (cross-validation over frames).
import type { CrossValResult } from "../calib/crossval";
import type { CalibrationInput, ModelName } from "./calibration";

export interface ComparisonInput extends Omit<CalibrationInput, "model"> {
  models: ModelName[];
}

export interface ModelComparison extends CrossValResult {
  frameIds: number[];
  outlierSigma: number;
}

let worker: Worker | null = null;

export function runComparison(input: ComparisonInput, onProgress: (fraction: number) => void): Promise<ModelComparison> {
  worker ??= new Worker(new URL("../workers/compare.worker.ts", import.meta.url), { type: "module" });
  const w = worker;
  return new Promise((resolve, reject) => {
    w.onmessage = (e) => {
      if (e.data.type === "progress") onProgress(e.data.fraction);
      else if (e.data.type === "result") resolve(e.data.result);
      else reject(new Error(e.data.text));
    };
    w.onerror = (e) => reject(new Error(e.message || "Comparison worker failed"));
    w.postMessage(input);
  });
}
