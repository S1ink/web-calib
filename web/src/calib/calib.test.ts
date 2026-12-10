import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OpenCVModel } from "./lensmodels";
import { rodrigues, rotationVector } from "./rotation";
import { calibrate } from "./solver";
import { fixtureViews, observedRays, paramsFromOpenCV, projectionDifference, type Fixture } from "./fixtures";
import type { View } from "./types";

const loadFixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`../../public/fixtures/${name}.json`, import.meta.url), "utf8"));

/** cv2.calibrateCamera saw float32 points (MRCalibration casts them), so compare on the same inputs. */
const asFloat32 = (views: View[]): View[] =>
  views.map((v) => ({ obj: v.obj.map(Math.fround), img: v.img.map(Math.fround) }));

describe("rotation", () => {
  it("round-trips rotation vectors, including near 0 and near pi", () => {
    for (const r of [
      [0.1, -0.2, 0.3],
      [1e-10, 0, -2e-10],
      [0, 0, Math.PI - 1e-9],
      [2.0, -1.0, 0.5],
    ]) {
      const back = rotationVector(rodrigues(r));
      back.forEach((v, i) => expect(v).toBeCloseTo(r[i], 7));
    }
  });
});

describe("OpenCV lens model Jacobians", () => {
  const model = new OpenCVModel(8);
  const params = Float64Array.of(900, 905, 640, 480, -0.3, 0.12, 0.001, -0.002, 0.01, 0.05, -0.02, 0.01);
  const point = [0.21, -0.13, 0.9];

  it("match central finite differences", () => {
    const out = new Float64Array(2);
    const jp = new Float64Array(6);
    const ji = new Float64Array(24);
    model.project(params, point[0], point[1], point[2], out, jp, ji);
    const a = new Float64Array(2);
    const b = new Float64Array(2);
    for (let c = 0; c < 3; c++) {
      const h = 1e-7;
      const p1 = [...point], p2 = [...point];
      p1[c] += h; p2[c] -= h;
      model.project(params, p1[0], p1[1], p1[2], a);
      model.project(params, p2[0], p2[1], p2[2], b);
      for (let r = 0; r < 2; r++) expect(jp[r * 3 + c]).toBeCloseTo((a[r] - b[r]) / (2 * h), 3);
    }
    for (let c = 0; c < 12; c++) {
      const h = 1e-6 * Math.max(1, Math.abs(params[c]));
      const q1 = Float64Array.from(params), q2 = Float64Array.from(params);
      q1[c] += h; q2[c] -= h;
      model.project(q1, point[0], point[1], point[2], a);
      model.project(q2, point[0], point[1], point[2], b);
      for (let r = 0; r < 2; r++) {
        const fd = (a[r] - b[r]) / (2 * h);
        expect(Math.abs(ji[r * 12 + c] - fd)).toBeLessThan(1e-5 * Math.max(1, Math.abs(fd)));
      }
    }
  });
});

describe.each(["mrcal_default", "wide"])("fixture %s vs cv2.calibrateCamera", (name) => {
  const fixture = loadFixture(name);
  const views = asFloat32(fixtureViews(fixture));

  describe.each([5, 8] as const)("OPENCV%d", (nDist) => {
    const model = new OpenCVModel(nDist);
    const key = `opencv${nDist}` as const;
    const tight = fixture.opencv[key].tight;
    const result = calibrate(views, { model, imageSize: fixture.image_size });
    const ours = Float64Array.from(result.params);
    const theirs = paramsFromOpenCV(tight.K, tight.dist, nDist);
    const rays = observedRays(views, result.poses);
    const diff = projectionDifference(model, ours, theirs, rays);

    it("converges", () => {
      console.log(
        `${name} ${key}: TS ${result.timeMs.toFixed(0)} ms, ${result.iterations} it, rms ${result.rms.toFixed(9)} | ` +
          `cv2 tight rms ${tight.rms.toFixed(9)} (${tight.time_s.toFixed(2)} s), cv2 default rms ${fixture.opencv[key].default.rms.toFixed(9)} ` +
          `(${fixture.opencv[key].default.time_s.toFixed(2)} s) | proj diff vs cv2 tight: max ${diff.max.toExponential(2)} px, median ${diff.median.toExponential(2)} px`,
      );
      expect(result.stopReason).toBe("converged");
    });

    // OPENCV8 on the mild default lens is nearly unidentifiable: k1..k3 and
    // k4..k6 cancel along a long, flat valley (k1 ~ k4 ~ -9 vs truth -0.08 / 0).
    // Neither solver reaches a unique minimum there; cv2 had not stopped after
    // 2000 iterations. Only require that we end at least as low, with
    // projections that agree to within the 0.01 px pixel noise.
    const degenerate = name === "mrcal_default" && nDist === 8;

    it("reaches cv2's converged RMS (or lower)", () => {
      expect(result.rms).toBeLessThanOrEqual(tight.rms * (1 + 1e-7));
      if (!degenerate) expect(Math.abs(result.rms - tight.rms) / tight.rms).toBeLessThan(1e-6);
    });

    it("projects the observed rays like cv2's converged model", () => {
      expect(diff.max).toBeLessThan(degenerate ? 0.02 : 1e-5);
    });

    it.skipIf(degenerate)("matches cv2's per-view RMS", () => {
      result.perViewRms.forEach((v, i) => expect(Math.abs(v - tight.per_view_rms[i])).toBeLessThan(1e-5));
    });

    it("reports parameter standard deviations (NaN only when unidentifiable)", () => {
      if (degenerate) return;
      result.paramStd.forEach((s) => expect(s).toBeGreaterThan(0));
    });
  });
});

describe("fixed parameters", () => {
  it("holds fixed intrinsics at their starting values", () => {
    const fixture = loadFixture("mrcal_default");
    const model = new OpenCVModel(5);
    const init = model.initialParams(930, 930, 640, 480);
    const r = calibrate(fixtureViews(fixture), { model, imageSize: fixture.image_size, init, fixed: [2, 3, 8] });
    expect(r.params[2]).toBe(640);
    expect(r.params[3]).toBe(480);
    expect(r.params[8]).toBe(0);
    expect(r.paramStd[2]).toBe(0);
  });
});

describe("covariance", () => {
  it("puts the true intrinsics within 4 sigma when the model is right (wide set, OPENCV8)", () => {
    const fixture = loadFixture("wide");
    const r = calibrate(fixtureViews(fixture), { model: new OpenCVModel(8), imageSize: fixture.image_size });
    const truth = paramsFromOpenCV(fixture.truth.K, fixture.truth.dist, 8);
    const z = r.params.map((p, i) => (p - truth[i]) / r.paramStd[i]);
    console.log("wide OPENCV8 z-scores vs truth:", z.map((v) => v.toFixed(2)).join(" "));
    z.forEach((v) => expect(Math.abs(v)).toBeLessThan(4));
  });
});

describe("outlier rejection", () => {
  const fixture = loadFixture("wide");
  const clean = fixtureViews(fixture);
  const model = new OpenCVModel(8);
  const base = calibrate(clean, { model, imageSize: fixture.image_size });

  // Corrupt 12 corners across 6 views by 3-15 px (like a mis-detected corner).
  const corrupted = clean.map((v) => ({ obj: v.obj, img: Float64Array.from(v.img) }));
  const injected = new Set<string>();
  let seed = 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let n = 0; n < 12; n++) {
    const j = (n * 7) % corrupted.length;
    const k = Math.floor(rand() * (corrupted[j].img.length / 2));
    const mag = 3 + 12 * rand();
    const ang = 2 * Math.PI * rand();
    corrupted[j].img[2 * k] += mag * Math.cos(ang);
    corrupted[j].img[2 * k + 1] += mag * Math.sin(ang);
    injected.add(`${j}:${k}`);
  }

  it("rejects nothing on clean data", () => {
    const r = calibrate(clean, { model, imageSize: fixture.image_size, outlierSigma: 5 });
    expect(r.outlierCount).toBeLessThanOrEqual(1);
    expect(r.sigmaPx).toBeCloseTo(0.2, 1); // the fixture's pixel noise
  });

  it("finds the corrupted corners and recovers the clean solution", () => {
    const off = calibrate(corrupted, { model, imageSize: fixture.image_size });
    const on = calibrate(corrupted, { model, imageSize: fixture.image_size, outlierSigma: 5 });
    const rejected = new Set<string>();
    on.inliers.forEach((a, j) => a.forEach((x, k) => !x && rejected.add(`${j}:${k}`)));
    for (const key of injected) expect(rejected.has(key)).toBe(true);
    expect(rejected.size).toBeLessThanOrEqual(injected.size + 2);
    const rays = observedRays(clean, base.poses);
    const errOn = projectionDifference(model, Float64Array.from(on.params), Float64Array.from(base.params), rays);
    const errOff = projectionDifference(model, Float64Array.from(off.params), Float64Array.from(base.params), rays);
    console.log(`outliers: without rejection ${errOff.max.toFixed(3)} px from the clean fit, with ${errOn.max.toFixed(4)} px; ${rejected.size} rejected`);
    expect(errOn.max).toBeLessThan(0.05);
    expect(errOn.max).toBeLessThan(errOff.max / 5);
  });
});

/** Synthetic captures of a 9x6-corner, 25 mm board through `truth`, with Gaussian pixel noise. */
function synthViews(truth: OpenCVModel, params: number[], size: [number, number], n: number, noise: number, seed: number): View[] {
  let s = seed;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
  const p = Float64Array.from(params);
  const [fx, fy, cx, cy] = params;
  const views: View[] = [];
  const out = new Float64Array(2);
  while (views.length < n) {
    const R = rodrigues([(rand() - 0.5) * 1.0, (rand() - 0.5) * 1.0, (rand() - 0.5) * 0.6]);
    const z = 250 + 350 * rand();
    const u = size[0] * (0.1 + 0.8 * rand()), v = size[1] * (0.1 + 0.8 * rand());
    const T = [((u - cx) / fx) * z, ((v - cy) / fy) * z, z];
    const obj: number[] = [], img: number[] = [];
    for (let r = 0; r < 6; r++)
      for (let c = 0; c < 9; c++) {
        const P = [(c - 4) * 25, (r - 2.5) * 25, 0];
        const X = R[0] * P[0] + R[1] * P[1] + T[0], Y = R[3] * P[0] + R[4] * P[1] + T[1], Z = R[6] * P[0] + R[7] * P[1] + T[2];
        if (Z <= 0) continue;
        truth.project(p, X, Y, Z, out);
        if (out[0] < 0 || out[1] < 0 || out[0] > size[0] || out[1] > size[1]) continue;
        obj.push(c * 25, r * 25, 0);
        img.push(out[0] + noise * gauss(), out[1] + noise * gauss());
      }
    if (img.length >= 2 * 20) views.push({ obj: Float64Array.from(obj), img: Float64Array.from(img) });
  }
  return views;
}

describe("model comparison by cross-validation", async () => {
  const { crossValidate } = await import("./crossval");

  const models = [new OpenCVModel(4), new OpenCVModel(5), new OpenCVModel(8)];

  it("prefers OPENCV5 for an OPENCV5 lens (OPENCV8 does not beat it on held-out frames)", () => {
    const size: [number, number] = [1280, 960];
    const views = synthViews(new OpenCVModel(5), [905, 903, 645, 478, -0.28, 0.095, 0.0008, -0.0005, -0.02], size, 24, 0.2, 7);
    const r = crossValidate(views, models, { imageSize: size, outlierSigma: 5 });
    console.log("opencv5 lens:", r.scores.map((s) => `${s.model} fit ${s.fitRms.toFixed(4)} cv ${s.cvRms.toFixed(4)}${s.equivalent ? " =" : ""}`).join(", "), `-> ${r.recommended} (${r.timeMs.toFixed(0)} ms)`);
    expect(r.recommended).toBe("opencv5");
    const [s4, s5, s8] = r.scores;
    expect(s8.fitRms).toBeLessThanOrEqual(s5.fitRms); // more parameters always fit better...
    expect(s4.equivalent).toBe(false);
    expect(s5.cvRms).toBeLessThan(0.3); // sqrt(2) * 0.2 px noise = 0.283
  });

  it("prefers OPENCV8 for a wide rational lens", () => {
    const size: [number, number] = [1920, 1080];
    const params = [787, 786.3, 991.6, 584.4, 0.633, 0.0584, 2e-5, 8e-5, 4e-4, 0.983, 0.191, 0.0053];
    const views = synthViews(new OpenCVModel(8), params, size, 24, 0.2, 11);
    const r = crossValidate(views, models, { imageSize: size, outlierSigma: 5 });
    console.log("opencv8 lens:", r.scores.map((s) => `${s.model} fit ${s.fitRms.toFixed(4)} cv ${s.cvRms.toFixed(4)}${s.equivalent ? " =" : ""}`).join(", "), `-> ${r.recommended} (${r.timeMs.toFixed(0)} ms)`);
    expect(r.recommended).toBe("opencv8");
    expect(r.scores[1].equivalent).toBe(false);
    expect(r.scores[2].cvRms).toBeLessThan(0.3);
  });
});

describe("model comparison guard", async () => {
  const { crossValidate } = await import("./crossval");
  it("never calls a far worse model equivalent, even with noisy per-frame errors", () => {
    const fixture = loadFixture("wide");
    const r = crossValidate(fixtureViews(fixture), [new OpenCVModel(4), new OpenCVModel(5), new OpenCVModel(8)], {
      imageSize: fixture.image_size,
      outlierSigma: 5,
    });
    const best = r.scores.find((s) => s.model === r.best)!;
    for (const s of r.scores) if (s.equivalent) expect(s.cvRms).toBeLessThanOrEqual(best.cvRms * 1.1);
    console.log("wide fixture:", r.scores.map((s) => `${s.model} fit ${s.fitRms.toFixed(4)} cv ${s.cvRms.toFixed(4)}${s.equivalent ? " =" : ""}`).join(", "), `-> ${r.recommended}`);
  });
});

describe("splined stereographic model (mrcal)", async () => {
  const { SplinedStereographicModel, parseSplineName } = await import("./splined");
  const fx = JSON.parse(readFileSync(new URL("../../public/fixtures/mrcal_spline.json", import.meta.url), "utf8"));

  it("matches mrcal.project, its point gradient and its intrinsics gradient", () => {
    for (const c of fx.cases) {
      const model = new SplinedStereographicModel(parseSplineName(c.lensmodel)!);
      expect(model.name).toBe(c.lensmodel);
      const p = Float64Array.from(c.intrinsics);
      const n = p.length;
      const out = new Float64Array(2), jp = new Float64Array(6), ji = new Float64Array(2 * n);
      let maxQ = 0, maxJp = 0, maxJi = 0;
      c.points.forEach((v: number[], i: number) => {
        model.project(p, v[0], v[1], v[2], out, jp, ji);
        maxQ = Math.max(maxQ, Math.abs(out[0] - c.pixels[i][0]), Math.abs(out[1] - c.pixels[i][1]));
        for (let r = 0; r < 2; r++) {
          for (let k = 0; k < 3; k++) maxJp = Math.max(maxJp, Math.abs(jp[3 * r + k] - c.dq_dp[i][r][k]));
          for (let k = 0; k < n; k++) maxJi = Math.max(maxJi, Math.abs(ji[r * n + k] - c.dq_dintrinsics[i][r][k]));
        }
        // the support list covers every nonzero intrinsics column
        const sup = new Set(model.support.subarray(0, model.supportCount));
        for (let k = 0; k < n; k++) if (ji[k] !== 0 || ji[n + k] !== 0) expect(sup.has(k)).toBe(true);
      });
      expect(maxQ).toBeLessThan(1e-9);
      expect(maxJp).toBeLessThan(1e-9);
      expect(maxJi).toBeLessThan(1e-9);
    }
  });
});

describe("splined model solve", async () => {
  const { splinedModelFor } = await import("./splined");
  it("fits a wide lens to the noise floor with the core fixed, in under a few seconds", { timeout: 30000 }, () => {
    const size: [number, number] = [1920, 1080];
    const params = [787, 786.3, 991.6, 584.4, 0.633, 0.0584, 2e-5, 8e-5, 4e-4, 0.983, 0.191, 0.0053];
    const views = synthViews(new OpenCVModel(8), params, size, 40, 0.2, 21);
    const model = splinedModelFor(views, size, 10);
    const r = calibrate(views, { model, imageSize: size, outlierSigma: 5 });
    console.log(`${model.name}: rms ${r.rms.toFixed(4)}, ${r.iterations} iterations, ${r.timeMs.toFixed(0)} ms`);
    expect(r.rms).toBeLessThan(0.3); // sqrt(2) * 0.2 px noise = 0.283
    expect(r.stopReason).toBe("converged");
    // the stereographic core is held at its staged values in the final solve
    expect(r.paramStd.slice(0, 4)).toEqual([0, 0, 0, 0]);
  });
});

describe("projection uncertainty (mrcal mean-pcam)", async () => {
  const { uncertaintyContext, projectionCovariance, worstDirectionStdev } = await import("./uncertainty");
  const { lensModelFromName } = await import("./models");
  const fx = JSON.parse(readFileSync(new URL("../../public/fixtures/mrcal_uncertainty.json", import.meta.url), "utf8"));

  for (const c of fx.cases) {
    it(`matches mrcal.projection_uncertainty for ${c.lensmodel}`, () => {
      const model = lensModelFromName(c.lensmodel.replace("LENSMODEL_", "").toLowerCase());
      const views: View[] = c.views.map((v: { obj: number[]; img: number[] }) => ({ obj: Float64Array.from(v.obj), img: Float64Array.from(v.img) }));
      const r = calibrate(views, { model, imageSize: c.imageSize });
      // same optimum as mrcal
      r.params.slice(0, 4).forEach((v, i) => expect(Math.abs(v - c.mrcal_intrinsics[i])).toBeLessThan(0.05));
      const ctx = uncertaintyContext(views, model, r.params, r.poses);
      let worst = 0, n = 0;
      const ratios: number[] = [];
      for (const [key, range] of [["infinity", Infinity], ["range", c.range_mm]] as const) {
        c.pixels.forEach((q: number[], i: number) => {
          const ref = c.uncertainty[key][i];
          if (ref.some((x: number) => !Number.isFinite(x))) return; // mrcal could not unproject there
          const cov = projectionCovariance(ctx, q[0], q[1], range, c.sigma);
          expect(cov).not.toBeNull();
          const ratio = worstDirectionStdev(cov!) / worstDirectionStdev(ref);
          ratios.push(ratio);
          worst = Math.max(worst, Math.abs(ratio - 1));
          n++;
        });
      }
      ratios.sort((a, b) => a - b);
      console.log(`${c.lensmodel}: ${n} pixels, worst-direction stdev ratio to mrcal ${ratios[0].toFixed(4)}..${ratios[ratios.length - 1].toFixed(4)}`);
      expect(worst).toBeLessThan(0.1); // the plan's "done when": within about 10%
    });
  }
});

describe("capture guidance (information gain of a view)", async () => {
  const { guideContext, evaluateView } = await import("./guidance");
  it("predicts the improvement of adding a view, and ranks views like a re-solve does", { timeout: 60000 }, () => {
    const fixture = loadFixture("wide");
    const all = fixtureViews(fixture);
    const size = fixture.image_size as [number, number];
    const model = new OpenCVModel(5);
    const base = all.slice(0, 8);
    // The prediction holds the pixel noise fixed, so the re-solve uses the same sigma: this compares information.
    let sigma = 0;
    const solve = (vs: View[]) => {
      const r = calibrate(vs, { model, imageSize: size });
      sigma ||= r.rms / Math.SQRT2;
      return guideContext(vs, model, r.params, r.poses, size, sigma);
    };
    const g = solve(base);
    const rows: [number, number][] = [];
    for (const cand of [...all.slice(8), base[0]]) {
      const ev = evaluateView(g, cand)!;
      const actual = solve([...base, cand]).before;
      rows.push([ev.after, actual]);
    }
    // predicted vs re-solved uncertainty proxy (the re-solve also moves sigma and the lens slightly)
    const rel = rows.map(([p, a]) => Math.abs(p / a - 1));
    console.log(`guidance: before ${g.before.toFixed(3)} px; predicted/re-solved after: ${rows.map(([p, a]) => `${p.toFixed(3)}/${a.toFixed(3)}`).join(" ")}`);
    // rank agreement (Spearman) between predicted and actual
    const rank = (xs: number[]) => { const o = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]); const r = new Array(xs.length); o.forEach(([, i], k) => (r[i] = k)); return r; };
    const rp = rank(rows.map((r) => r[0])), ra = rank(rows.map((r) => r[1]));
    const n = rows.length;
    const rho = 1 - (6 * rp.reduce((s, x, i) => s + (x - ra[i]) ** 2, 0)) / (n * (n * n - 1));
    console.log(`guidance: Spearman rho ${rho.toFixed(3)}, median |pred/actual - 1| ${rel.sort((a, b) => a - b)[Math.floor(n / 2)].toFixed(3)}`);
    expect(rho).toBeGreaterThan(0.7);
    // a repeat of a view already in the solve adds less than the typical new view
    const dupGain = 1 - rows[rows.length - 1][0] / g.before;
    const gains = rows.slice(0, -1).map(([p]) => 1 - p / g.before).sort((a, b) => a - b);
    expect(dupGain).toBeLessThan(gains[Math.floor(gains.length / 2)]);
  });
});
