/// <reference lib="webworker" />
import { crossValidate } from "../calib/crossval";
import { LENS_MODELS } from "../calib/lensmodels";
import { splinedModelFor } from "../calib/splined";
import type { ComparisonInput, ModelComparison } from "../lib/compare";

self.onmessage = (e: MessageEvent<ComparisonInput>) => {
  try {
    const { models, imageSize, views, outlierSigma, splineNx } = e.data;
    const r = crossValidate(
      views,
      models.map((m) => (m === "splined" ? splinedModelFor(views, imageSize, splineNx) : LENS_MODELS[m]())),
      { imageSize, outlierSigma, onProgress: (done, total) => self.postMessage({ type: "progress", fraction: done / total }) },
    );
    const result: ModelComparison = { ...r, frameIds: views.map((v) => v.frameId), outlierSigma };
    self.postMessage({ type: "result", result });
  } catch (err) {
    self.postMessage({ type: "error", text: String((err as Error)?.message ?? err) });
  }
};
