/// <reference lib="webworker" />
// Capture guidance: holds the current calibration's lens information, plans
// the next board poses to aim for, and scores the view in front of the camera.
import { evaluateView, fitPoses, guideContext, nominalPrior, planTargets, projectOutline, type BoardGeometry, type GuideContext } from "../calib/guidance";
import { OpenCVModel } from "../calib/lensmodels";
import { lensModelFromName } from "../calib/models";
import { DEFAULT_SPLINE_REG, SplinedStereographicModel, parseSplineName } from "../calib/splined";
import { rodrigues } from "../calib/rotation";
import type { GuideRequest } from "../lib/guide";

let ctx: GuideContext | null = null;
let board: BoardGeometry | null = null;

self.onmessage = (e: MessageEvent<GuideRequest>) => {
  const m = e.data;
  if (m.type === "setResult") {
    try {
      board = m.board;
      if (m.nominal) {
        // No calibration yet: a rough lens (focal length 0.8 x image width, no distortion) and a weak prior.
        const model = new OpenCVModel(5);
        const [W, H] = m.imageSize;
        const params = Float64Array.from([0.8 * W, 0.8 * W, W / 2, H / 2, 0, 0, 0, 0, 0]);
        const sigma = 0.3;
        ctx = guideContext(m.views, model, params, fitPoses(m.views, model, params, m.imageSize), m.imageSize, sigma, undefined, nominalPrior(params, m.imageSize, sigma));
      } else {
        const sp = parseSplineName(m.model);
        // Splines need their regularisation here, or control points no frame touched leave the lens information singular.
        const model = sp ? new SplinedStereographicModel(sp, { focalPx: m.params[0], ...DEFAULT_SPLINE_REG }) : lensModelFromName(m.model);
        ctx = guideContext(m.views, model, m.params, m.poses!, m.imageSize, m.sigma, m.inliers);
      }
      // Captured corners on an 8 x 6 grid, for the planner's coverage bonus
      const [W, H] = m.imageSize;
      const coverage = { cols: 8, rows: 6, counts: new Array(48).fill(0) };
      for (const v of m.views)
        for (let k = 0; k < v.img.length / 2; k++)
          coverage.counts[Math.min(5, Math.max(0, Math.floor((6 * v.img[2 * k + 1]) / H))) * 8 + Math.min(7, Math.max(0, Math.floor((8 * v.img[2 * k]) / W)))]++;
      const targets = planTargets(ctx, board, 5, coverage);
      self.postMessage({ type: "ready", key: m.key, before: ctx.before, targets });
    } catch (err) {
      ctx = null;
      self.postMessage({ type: "ready", key: m.key, before: NaN, targets: [], error: String((err as Error)?.message ?? err) });
    }
  } else if (m.type === "evaluate") {
    let ev = null, outline = null;
    try {
      ev = ctx ? evaluateView(ctx, m.view) : null;
      if (ev && ctx && board) outline = projectOutline(ctx, board, rodrigues(ev.pose.rvec), ev.pose.tvec);
    } catch {
      ev = null;
    }
    self.postMessage({ type: "evaluation", id: m.id, ev, outline });
  }
};
