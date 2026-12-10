// Lens models: project a camera-frame point to pixels, with analytic Jacobians.
//
// A LensModel owns a flat intrinsics vector. The solver only needs project():
// the pixel, d(pixel)/d(point in camera frame) and d(pixel)/d(intrinsics).
// The splined stereographic model (splined.ts) plugs in through the same interface.

export interface LensModel {
  readonly name: string;
  readonly paramNames: readonly string[];
  /**
   * Project camera-frame point p (z > 0). Writes pixel to out[0..1].
   * If jp is given, writes the 2x3 Jacobian d(pixel)/dp (row-major).
   * If ji is given, writes the 2xN Jacobian d(pixel)/d(intrinsics) (row-major, N = paramNames.length).
   */
  project(
    params: Float64Array,
    px: number,
    py: number,
    pz: number,
    out: Float64Array,
    jp?: Float64Array,
    ji?: Float64Array,
  ): void;
  /** Intrinsics vector from a pinhole guess, with zero distortion. */
  initialParams(fx: number, fy: number, cx: number, cy: number): Float64Array;
  /**
   * Staged solving from a cold start: each entry lists the parameter indices
   * held at their current values (zero distortion at first) for that stage;
   * a final stage frees everything. Flexible models fall into local minima
   * when every coefficient starts free.
   */
  readonly stages: readonly (readonly number[])[];
  /**
   * Optional, for models with many intrinsics of which each projection touches
   * few (splines): after project() with ji, the indices of the intrinsics with
   * nonzero Jacobian entries are support[0 .. supportCount). ji is still written
   * densely (zeros elsewhere).
   */
  readonly support?: Int32Array;
  /**
   * Optional: intrinsics held at their staged values in the final solve. The
   * splined model fixes its stereographic core there, since the spline can
   * absorb any constant or linear change of fx, fy, cx, cy exactly (a gauge
   * freedom that otherwise makes LM crawl).
   */
  readonly finalFixed?: readonly number[];
  readonly supportCount?: number;
  /**
   * Optional regularisation: extra residuals, each linear in the intrinsics,
   * r_i = sum_k coef[i][k] * params[idx[i][k]] (in pixels). Added to the cost
   * the solver minimises, not to the reported RMS.
   */
  readonly regularization?: { idx: Int32Array[]; coef: Float64Array[] };
}

/**
 * The pinhole camera that agrees with the lens at its optical axis: (fx, fy) =
 * d(pixel)/d(x/z, y/z) and (cx, cy) = the image of the axis. For OpenCV models
 * this is params[0..3]; for the splined model the core alone is not (the spline
 * changes the scale near the centre too). Used as the output camera when undistorting.
 */
export function centralPinhole(model: LensModel, params: number[] | Float64Array): [number, number, number, number] {
  const p = Float64Array.from(params);
  const q0 = new Float64Array(2), qx = new Float64Array(2), qy = new Float64Array(2);
  const e = 1e-4;
  model.project(p, 0, 0, 1, q0);
  model.project(p, e, 0, 1, qx);
  model.project(p, 0, e, 1, qy);
  return [(qx[0] - q0[0]) / e, (qy[1] - q0[1]) / e, q0[0], q0[1]];
}

/**
 * OpenCV's pinhole + distortion model (cv::projectPoints without thin-prism or tilt terms).
 * OPENCV4: k1 k2 p1 p2; OPENCV5: + k3; OPENCV8: + k4 k5 k6 (rational).
 * params = [fx, fy, cx, cy, k1, k2, p1, p2, k3, k4, k5, k6] truncated to the model's length.
 */
export class OpenCVModel implements LensModel {
  readonly name: string;
  readonly paramNames: readonly string[];
  readonly stages: readonly (readonly number[])[];
  private readonly nDist: number;

  constructor(nDist: 4 | 5 | 8) {
    this.nDist = nDist;
    this.name = `opencv${nDist}`;
    this.paramNames = ["fx", "fy", "cx", "cy", "k1", "k2", "p1", "p2", "k3", "k4", "k5", "k6"].slice(0, 4 + nDist);
    const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);
    // pinhole -> (OPENCV5 ->) full model
    this.stages = nDist === 8 ? [range(4, 12), range(9, 12)] : [range(4, 4 + nDist)];
  }

  initialParams(fx: number, fy: number, cx: number, cy: number): Float64Array {
    const p = new Float64Array(4 + this.nDist);
    p.set([fx, fy, cx, cy]);
    return p;
  }

  /** Split a flat params vector into OpenCV's K (3x3 row-major) and distortion coefficients. */
  toOpenCV(params: Float64Array): { K: number[]; dist: number[] } {
    const [fx, fy, cx, cy] = params;
    return { K: [fx, 0, cx, 0, fy, cy, 0, 0, 1], dist: Array.from(params.subarray(4)) };
  }

  project(
    params: Float64Array,
    X: number,
    Y: number,
    Z: number,
    out: Float64Array,
    jp?: Float64Array,
    ji?: Float64Array,
  ): void {
    const n = this.nDist;
    const fx = params[0], fy = params[1], cx = params[2], cy = params[3];
    const k1 = params[4], k2 = params[5], p1 = params[6], p2 = params[7];
    const k3 = n >= 5 ? params[8] : 0;
    const k4 = n >= 8 ? params[9] : 0;
    const k5 = n >= 8 ? params[10] : 0;
    const k6 = n >= 8 ? params[11] : 0;

    const iz = 1 / Z;
    const x = X * iz;
    const y = Y * iz;
    const r2 = x * x + y * y;
    const r4 = r2 * r2;
    const r6 = r4 * r2;
    const a = 1 + k1 * r2 + k2 * r4 + k3 * r6;
    const b = 1 + k4 * r2 + k5 * r4 + k6 * r6;
    const ib = 1 / b;
    const c = a * ib;
    const xy2 = 2 * x * y;
    const xd = x * c + p1 * xy2 + p2 * (r2 + 2 * x * x);
    const yd = y * c + p1 * (r2 + 2 * y * y) + p2 * xy2;
    out[0] = fx * xd + cx;
    out[1] = fy * yd + cy;

    if (jp) {
      // dc/dr2
      const da = k1 + 2 * k2 * r2 + 3 * k3 * r4;
      const db = k4 + 2 * k5 * r2 + 3 * k6 * r4;
      const dc = (da - c * db) * ib;
      const dxdx = c + 2 * x * x * dc + 2 * p1 * y + 6 * p2 * x;
      const dxdy = 2 * x * y * dc + 2 * p1 * x + 2 * p2 * y;
      const dydx = 2 * x * y * dc + 2 * p1 * x + 2 * p2 * y;
      const dydy = c + 2 * y * y * dc + 6 * p1 * y + 2 * p2 * x;
      // d(x,y)/d(X,Y,Z) = [[iz, 0, -x iz], [0, iz, -y iz]]
      const ux = fx * dxdx, uy = fx * dxdy, vx = fy * dydx, vy = fy * dydy;
      jp[0] = ux * iz;
      jp[1] = uy * iz;
      jp[2] = -(ux * x + uy * y) * iz;
      jp[3] = vx * iz;
      jp[4] = vy * iz;
      jp[5] = -(vx * x + vy * y) * iz;
    }

    if (ji) {
      const m = 4 + n;
      ji.fill(0, 0, 2 * m);
      ji[0] = xd; // du/dfx
      ji[2] = 1; // du/dcx
      ji[m + 1] = yd; // dv/dfy
      ji[m + 3] = 1; // dv/dcy
      // radial numerator terms
      ji[4] = fx * x * r2 * ib;
      ji[m + 4] = fy * y * r2 * ib;
      ji[5] = fx * x * r4 * ib;
      ji[m + 5] = fy * y * r4 * ib;
      // tangential
      ji[6] = fx * xy2;
      ji[m + 6] = fy * (r2 + 2 * y * y);
      ji[7] = fx * (r2 + 2 * x * x);
      ji[m + 7] = fy * xy2;
      if (n >= 5) {
        ji[8] = fx * x * r6 * ib;
        ji[m + 8] = fy * y * r6 * ib;
      }
      if (n >= 8) {
        // radial denominator terms: d(a/b)/dk = -a r^k / b^2 = -c r^k / b
        const cb = c * ib;
        ji[9] = -fx * x * r2 * cb;
        ji[m + 9] = -fy * y * r2 * cb;
        ji[10] = -fx * x * r4 * cb;
        ji[m + 10] = -fy * y * r4 * cb;
        ji[11] = -fx * x * r6 * cb;
        ji[m + 11] = -fy * y * r6 * cb;
      }
    }
  }
}

export const LENS_MODELS = {
  opencv4: () => new OpenCVModel(4),
  opencv5: () => new OpenCVModel(5),
  opencv8: () => new OpenCVModel(8),
} as const;

export type LensModelName = keyof typeof LENS_MODELS;
