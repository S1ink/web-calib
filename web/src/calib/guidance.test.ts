import { describe, expect, it } from "vitest";
import { fitPoses, guideContext, nominalPrior, planTargets, type BoardGeometry } from "./guidance";
import { OpenCVModel } from "./lensmodels";
import { projectionDiff } from "./projdiff";
import { calibrate } from "./solver";
import type { View } from "./types";

// A lens like the user's IMX179 webcam (OPENCV5 fit of a real session), 10 x 7 board of 20 mm squares.
const W = 3264, H = 2448;
const truth = new OpenCVModel(5);
const truthParams = Float64Array.from([2578, 2581, 1609, 1233, 0.159, -0.597, 0.0013, -0.0022, 0.639]);
const SQ = 20, BX = 10, BY = 7;
const board: BoardGeometry = {
  width: BX * SQ,
  height: BY * SQ,
  corners: Float64Array.from(Array.from({ length: (BX - 1) * (BY - 1) }, (_, i) => [((i % (BX - 1)) + 1) * SQ, (Math.floor(i / (BX - 1)) + 1) * SQ, 0]).flat()),
};

function rng(seed: number) {
  let s = seed;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
  return { rand, gauss };
}

/** Board pose with its centre seen at pixel (u, v), board width `size` x image width, tilted (degrees, as planTargets). */
function poseAt(u: number, v: number, size: number, tx: number, ty: number): { R: number[]; t: number[] } {
  const [fx, fy, cx, cy] = truthParams;
  const z = (fx * board.width) / (size * W);
  const c = [((u - cx) / fx) * z, ((v - cy) / fy) * z, z];
  const a = (tx * Math.PI) / 180, b = (ty * Math.PI) / 180;
  const R = [Math.cos(b), Math.sin(b) * Math.sin(a), Math.sin(b) * Math.cos(a), 0, Math.cos(a), -Math.sin(a), -Math.sin(b), Math.cos(b) * Math.sin(a), Math.cos(b) * Math.cos(a)];
  const hw = board.width / 2, hh = board.height / 2;
  return { R, t: [c[0] - (R[0] * hw + R[1] * hh), c[1] - (R[3] * hw + R[4] * hh), c[2] - (R[6] * hw + R[7] * hh)] };
}

/** What the camera would detect: corners inside the image, with pixel noise. */
function observe(R: number[], t: number[], noise: number, gauss: () => number): View | null {
  const obj: number[] = [], img: number[] = [];
  const out = new Float64Array(2);
  for (let k = 0; k < board.corners.length / 3; k++) {
    const X = board.corners[3 * k], Y = board.corners[3 * k + 1];
    const px = R[0] * X + R[1] * Y + t[0], py = R[3] * X + R[4] * Y + t[1], pz = R[6] * X + R[7] * Y + t[2];
    if (pz <= 0) continue;
    truth.project(truthParams, px, py, pz, out);
    if (out[0] < 2 || out[1] < 2 || out[0] > W - 3 || out[1] > H - 3) continue;
    obj.push(X, Y, 0);
    img.push(out[0] + noise * gauss(), out[1] + noise * gauss());
  }
  return img.length >= 2 * 12 ? { obj: Float64Array.from(obj), img: Float64Array.from(img) } : null;
}

const NOISE = 0.25, N = 15;

function error(views: View[]): { median: number; max: number } {
  const model = new OpenCVModel(5);
  const r = calibrate(views, { model, imageSize: [W, H] });
  return projectionDiff(truth, truthParams, model, r.params, [W, H]);
}

function capture(strategy: "small" | "bigRandom" | "planned", seed: number): View[] {
  const { rand, gauss } = rng(seed);
  const views: View[] = [];
  const model = new OpenCVModel(5);
  while (views.length < N) {
    let pose: { R: number[]; t: number[] };
    if (strategy === "planned") {
      let g;
      if (views.length < 5) {
        const nominal = Float64Array.from([0.8 * W, 0.8 * W, W / 2, H / 2, 0, 0, 0, 0, 0]);
        g = guideContext(views, model, nominal, fitPoses(views, model, nominal, [W, H]), [W, H], NOISE, undefined, nominalPrior(nominal, [W, H], NOISE));
      } else {
        const r = calibrate(views, { model, imageSize: [W, H] });
        g = guideContext(views, model, r.params, r.poses, [W, H], r.rms / Math.SQRT2, r.inliers);
      }
      const coverage = { cols: 8, rows: 6, counts: new Array(48).fill(0) };
      for (const v of views) for (let k = 0; k < v.img.length / 2; k++) coverage.counts[Math.min(5, Math.floor((6 * v.img[2 * k + 1]) / H)) * 8 + Math.min(7, Math.floor((8 * v.img[2 * k]) / W))]++;
      const best = planTargets(g, board, 1, coverage)[0];
      // The person matches the ghost board only roughly.
      const jitter = poseAt(0, 0, 1, (rand() - 0.5) * 10, (rand() - 0.5) * 10).R;
      const R = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => jitter[3 * r] * best.R[c] + jitter[3 * r + 1] * best.R[3 + c] + jitter[3 * r + 2] * best.R[6 + c]));
      const t = best.t.map((x, i) => x + (rand() - 0.5) * 0.06 * best.distance * (i < 2 ? 1 : 0.5));
      pose = { R, t };
    } else {
      const size = strategy === "small" ? 0.1 + 0.12 * rand() : 0.45 + 0.15 * rand();
      const lim = strategy === "small" ? 0.42 : 0.2;
      pose = poseAt(W * (0.5 + (rand() * 2 - 1) * lim), H * (0.5 + (rand() * 2 - 1) * lim), size, (rand() - 0.5) * 70, (rand() - 0.5) * 70);
    }
    const v = observe(pose.R, pose.t, NOISE, gauss);
    if (v) views.push(v);
  }
  return views;
}

describe("capture planning", () => {
  it("plans large, tilted, close views first and stays in the image", () => {
    const model = new OpenCVModel(5);
    const nominal = Float64Array.from([0.8 * W, 0.8 * W, W / 2, H / 2, 0, 0, 0, 0, 0]);
    const g = guideContext([], model, nominal, [], [W, H], NOISE, undefined, nominalPrior(nominal, [W, H], NOISE));
    const plan = planTargets(g, board, 5);
    expect(plan.length).toBe(5);
    for (const p of plan) {
      for (let k = 0; k < p.outline.length; k += 2) {
        expect(p.outline[k]).toBeGreaterThan(0);
        expect(p.outline[k]).toBeLessThan(W);
        expect(p.outline[k + 1]).toBeGreaterThan(0);
        expect(p.outline[k + 1]).toBeLessThan(H);
      }
      expect(p.gain).toBeGreaterThan(0);
    }
    expect(Math.max(...plan.map((p) => p.sizeFrac))).toBeGreaterThanOrEqual(0.45);
    expect(plan.some((p) => p.tiltX !== 0 || p.tiltY !== 0)).toBe(true);
  });

  it(`following the plan calibrates better than small far boards, with the same ${N} views`, { timeout: 120000 }, () => {
    const res: Record<string, number[]> = { small: [], bigRandom: [], planned: [] };
    for (const seed of [11, 23, 37]) for (const s of ["small", "bigRandom", "planned"] as const) res[s].push(error(capture(s, seed)).max);
    const med = (a: number[]) => [...a].sort((x, y) => x - y)[1];
    console.log(`max projection error vs truth (px, 3 seeds): ${Object.entries(res).map(([k, v]) => `${k} ${v.map((x) => x.toFixed(2)).join("/")}`).join("; ")}`);
    expect(med(res.planned)).toBeLessThan(med(res.small) / 2);
    expect(med(res.planned)).toBeLessThan(med(res.bigRandom));
  });
});
