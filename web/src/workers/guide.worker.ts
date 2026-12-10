/// <reference lib="webworker" />
// Capture guidance: holds the current calibration's information matrix and
// scores candidate views (the board in the live video) by how much they would
// cut the lens uncertainty.
import { evaluateView, guideContext, type GuideContext } from "../calib/guidance";
import { lensModelFromName } from "../calib/models";
import { DEFAULT_SPLINE_REG, SplinedStereographicModel, parseSplineName } from "../calib/splined";
import type { GuideRequest } from "../lib/guide";

let ctx: GuideContext | null = null;

self.onmessage = (e: MessageEvent<GuideRequest>) => {
  const m = e.data;
  if (m.type === "setResult") {
    try {
      const sp = parseSplineName(m.model);
      // Splines need their regularisation here, or control points no frame touched make S singular.
      const model = sp ? new SplinedStereographicModel(sp, { focalPx: m.params[0], ...DEFAULT_SPLINE_REG }) : lensModelFromName(m.model);
      ctx = guideContext(m.views, model, m.params, m.poses, m.imageSize, m.sigma, m.inliers);
      self.postMessage({ type: "ready", key: m.key, before: ctx.before });
    } catch (err) {
      ctx = null;
      self.postMessage({ type: "ready", key: m.key, before: NaN, error: String((err as Error)?.message ?? err) });
    }
  } else if (m.type === "evaluate") {
    let ev = null;
    try {
      ev = ctx ? evaluateView(ctx, m.view) : null;
    } catch {
      ev = null;
    }
    self.postMessage({ type: "evaluation", id: m.id, ev });
  }
};
