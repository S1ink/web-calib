// Fixture format written by spike/export_fixture.py, and helpers to compare models.
import type { LensModel } from "./lensmodels";
import { rodrigues } from "./rotation";
import { viewsFromArrays, type Pose, type View } from "./types";

export interface OpenCVRun {
  K: number[][];
  dist: number[];
  rms: number;
  per_view_rms: number[];
  rvecs: number[][];
  tvecs: number[][];
  time_s: number;
}

export interface Fixture {
  name: string;
  description: string;
  image_size: [number, number];
  truth: { K: number[][]; dist: number[] };
  obj: number[][][];
  img: number[][][];
  opencv: Record<"opencv5" | "opencv8", { default: OpenCVRun; tight: OpenCVRun }>;
  opencv_version: string;
}

export function fixtureViews(f: Fixture): View[] {
  return viewsFromArrays(f.obj, f.img);
}

/** OpenCV K + dist -> flat params for an OpenCVModel with nDist coefficients. */
export function paramsFromOpenCV(K: number[][], dist: number[], nDist: number): Float64Array {
  const p = new Float64Array(4 + nDist);
  p.set([K[0][0], K[1][1], K[0][2], K[1][2]]);
  for (let i = 0; i < nDist; i++) p[4 + i] = dist[i] ?? 0;
  return p;
}

/** Camera-frame directions (x/z, y/z) of every observed target point under the given poses. */
export function observedRays(views: View[], poses: Pose[]): Float64Array {
  const out: number[] = [];
  const R = new Float64Array(9);
  views.forEach((v, j) => {
    rodrigues(poses[j].rvec, R);
    const t = poses[j].tvec;
    for (let k = 0; k < v.obj.length / 3; k++) {
      const X = v.obj[3 * k], Y = v.obj[3 * k + 1], Z = v.obj[3 * k + 2];
      const z = R[6] * X + R[7] * Y + R[8] * Z + t[2];
      out.push((R[0] * X + R[1] * Y + R[2] * Z + t[0]) / z, (R[3] * X + R[4] * Y + R[5] * Z + t[1]) / z);
    }
  });
  return Float64Array.from(out);
}

/**
 * Pixel distance between two models' projections of the same rays. Note: this
 * does not fit the small rotation between the two solves' camera frames (that
 * is Phase 3's comparison), so it is an upper bound on the intrinsic difference.
 */
export function projectionDifference(
  model: LensModel,
  a: Float64Array,
  b: Float64Array,
  rays: Float64Array,
): { max: number; median: number } {
  const pa = new Float64Array(2);
  const pb = new Float64Array(2);
  const d: number[] = [];
  for (let i = 0; i < rays.length / 2; i++) {
    model.project(a, rays[2 * i], rays[2 * i + 1], 1, pa);
    model.project(b, rays[2 * i], rays[2 * i + 1], 1, pb);
    d.push(Math.hypot(pa[0] - pb[0], pa[1] - pb[1]));
  }
  d.sort((x, y) => x - y);
  return { max: d[d.length - 1], median: d[Math.floor(d.length / 2)] };
}
