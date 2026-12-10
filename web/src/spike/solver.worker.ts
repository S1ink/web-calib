/// <reference lib="webworker" />
// Runs the TypeScript calibration solver on the exported fixtures and compares
// with the native cv2.calibrateCamera results stored in each fixture.
import { OpenCVModel } from "../calib/lensmodels";
import { calibrate } from "../calib/solver";
import { fixtureViews, observedRays, paramsFromOpenCV, projectionDifference, type Fixture } from "../calib/fixtures";

export interface SolverRow {
  dataset: string;
  model: string;
  views: number;
  points: number;
  timeMs: number;
  iterations: number;
  rms: number;
  cvDefaultRms: number;
  cvDefaultS: number;
  cvTightRms: number;
  cvTightS: number;
  projDiffMaxPx: number;
  params: Record<string, [number, number]>;
}

self.onmessage = async (e: MessageEvent<{ base: string }>) => {
  try {
    for (const name of ["mrcal_default", "wide"]) {
      const fixture: Fixture = await (await fetch(`${e.data.base}fixtures/${name}.json`)).json();
      // cv2 saw float32 inputs; give the TS solver the same.
      const views = fixtureViews(fixture).map((v) => ({ obj: v.obj.map(Math.fround), img: v.img.map(Math.fround) }));
      for (const nDist of [5, 8] as const) {
        const model = new OpenCVModel(nDist);
        const r = calibrate(views, { model, imageSize: fixture.image_size });
        const cv = fixture.opencv[`opencv${nDist}`];
        const diff = projectionDifference(
          model,
          Float64Array.from(r.params),
          paramsFromOpenCV(cv.tight.K, cv.tight.dist, nDist),
          observedRays(views, r.poses),
        );
        const row: SolverRow = {
          dataset: name,
          model: model.name.toUpperCase(),
          views: views.length,
          points: views.reduce((s, v) => s + v.img.length / 2, 0),
          timeMs: r.timeMs,
          iterations: r.iterations,
          rms: r.rms,
          cvDefaultRms: cv.default.rms,
          cvDefaultS: cv.default.time_s,
          cvTightRms: cv.tight.rms,
          cvTightS: cv.tight.time_s,
          projDiffMaxPx: diff.max,
          params: Object.fromEntries(r.paramNames.map((n, i) => [n, [r.params[i], r.paramStd[i]]])),
        };
        self.postMessage({ type: "row", row });
      }
    }
    self.postMessage({ type: "done" });
  } catch (err) {
    self.postMessage({ type: "error", text: String((err as Error)?.message ?? err) });
  }
};
