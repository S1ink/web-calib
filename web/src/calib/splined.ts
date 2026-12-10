// mrcal's LENSMODEL_SPLINED_STEREOGRAPHIC_order=3, implemented to match mrcal
// exactly (checked against mrcal.project to 1e-13 px):
//
//   u = 2 (x, y) / (|p| + z)                 stereographic projection of p
//   q = f * (u + delta(u)) + c               per axis, f = (fx, fy), c = (cx, cy)
//
// delta is a uniform cubic B-spline surface over the u plane with Nx x Ny
// two-component control points, knots at ((i - (N - 1) / 2) * h), with
// h = 2 * umax / (Nx - 3), umax = 2 tan(fov_x / 4): fov_x spans the knots from
// the second to the second-to-last, where a cubic is fully supported. Outside,
// the edge segments' polynomials are extended.
//
// params = [fx, fy, cx, cy, then for iy in 0..Ny, ix in 0..Nx: (dx, dy)].

import type { LensModel } from "./lensmodels";
import { calibrate } from "./solver";
import type { View } from "./types";

export interface SplineConfig {
  nx: number;
  ny: number;
  fovXDeg: number;
}

export const splineName = (c: SplineConfig) =>
  `LENSMODEL_SPLINED_STEREOGRAPHIC_order=3_Nx=${c.nx}_Ny=${c.ny}_fov_x_deg=${c.fovXDeg}`;

export function parseSplineName(name: string): SplineConfig | null {
  const m = name.match(/^LENSMODEL_SPLINED_STEREOGRAPHIC_order=3_Nx=(\d+)_Ny=(\d+)_fov_x_deg=(\d+(?:\.\d+)?)$/);
  return m ? { nx: +m[1], ny: +m[2], fovXDeg: +m[3] } : null;
}

/** Uniform cubic B-spline weights (w) and their derivatives (d) at fractional position t. */
function basis(t: number, w: Float64Array, d: Float64Array) {
  const t2 = t * t, t3 = t2 * t, s = 1 - t;
  w[0] = (s * s * s) / 6;
  w[1] = (3 * t3 - 6 * t2 + 4) / 6;
  w[2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
  w[3] = t3 / 6;
  d[0] = (-s * s) / 2;
  d[1] = (3 * t2 - 4 * t) / 2;
  d[2] = (-3 * t2 + 2 * t + 1) / 2;
  d[3] = t2 / 2;
}

export interface SplineRegularization {
  /** Focal length (px) that converts u-plane values to pixels. */
  focalPx: number;
  /** Weight of second differences of neighbouring control points (smoothness). */
  smooth: number;
  /** Weight of the control points themselves (fixes the gauge with fx, fy, cx, cy). */
  magnitude: number;
}

export class SplinedStereographicModel implements LensModel {
  readonly name: string;
  readonly paramNames: string[];
  readonly stages: number[][];
  readonly support: Int32Array;
  supportCount = 0;
  readonly finalFixed = [0, 1, 2, 3];
  readonly regularization?: { idx: Int32Array[]; coef: Float64Array[] };
  /** Knot spacing in u. */
  readonly h: number;
  private readonly bx = new Float64Array(4);
  private readonly by = new Float64Array(4);
  private readonly dbx = new Float64Array(4);
  private readonly dby = new Float64Array(4);

  constructor(readonly config: SplineConfig, reg?: SplineRegularization) {
    const { nx, ny, fovXDeg } = config;
    if (nx < 4 || ny < 4) throw new Error("Cubic splines need Nx, Ny >= 4");
    this.name = splineName(config);
    this.h = (2 * 2 * Math.tan((fovXDeg * Math.PI) / 180 / 4)) / (nx - 3);
    this.paramNames = ["fx", "fy", "cx", "cy"];
    for (let iy = 0; iy < ny; iy++)
      for (let ix = 0; ix < nx; ix++) this.paramNames.push(`s${ix},${iy}.x`, `s${ix},${iy}.y`);
    const n = this.paramNames.length;
    // Fit the stereographic core first, with the spline held at zero.
    this.stages = [Array.from({ length: n - 4 }, (_, i) => 4 + i)];
    this.support = new Int32Array(4 + 32);
    if (reg) this.regularization = this.buildRegularization(reg);
  }

  initialParams(fx: number, fy: number, cx: number, cy: number): Float64Array {
    const p = new Float64Array(this.paramNames.length);
    p.set([fx, fy, cx, cy]);
    return p;
  }

  /** Index of the x component of control point (ix, iy); y is the next one. */
  ctrl(ix: number, iy: number) {
    return 4 + 2 * (iy * this.config.nx + ix);
  }

  project(params: Float64Array, X: number, Y: number, Z: number, out: Float64Array, jp?: Float64Array, ji?: Float64Array): void {
    const { nx, ny } = this.config;
    const h = this.h;
    const [fx, fy, cx, cy] = params;
    const nrm = Math.sqrt(X * X + Y * Y + Z * Z);
    const den = nrm + Z;
    const ux = (2 * X) / den, uy = (2 * Y) / den;

    const sx = ux / h + (nx - 1) / 2, sy = uy / h + (ny - 1) / 2;
    const ix = Math.min(Math.max(Math.floor(sx), 1), nx - 3);
    const iy = Math.min(Math.max(Math.floor(sy), 1), ny - 3);
    const { bx, by, dbx, dby } = this;
    basis(sx - ix, bx, dbx);
    basis(sy - iy, by, dby);
    let dx = 0, dy = 0, dxdux = 0, dxduy = 0, dydux = 0, dyduy = 0;
    for (let b = 0; b < 4; b++)
      for (let a = 0; a < 4; a++) {
        const k = this.ctrl(ix - 1 + a, iy - 1 + b);
        const cxv = params[k], cyv = params[k + 1];
        const w = bx[a] * by[b], wx = (dbx[a] * by[b]) / h, wy = (bx[a] * dby[b]) / h;
        dx += w * cxv;
        dy += w * cyv;
        dxdux += wx * cxv;
        dxduy += wy * cxv;
        dydux += wx * cyv;
        dyduy += wy * cyv;
      }
    out[0] = fx * (ux + dx) + cx;
    out[1] = fy * (uy + dy) + cy;

    if (jp) {
      // du/dp for u = 2 (x, y) / (|p| + z)
      const d2 = den * den;
      const gX = X / nrm, gY = Y / nrm, gZ = Z / nrm + 1; // d(den)/dp
      const ux_X = 2 / den - (2 * X * gX) / d2, ux_Y = (-2 * X * gY) / d2, ux_Z = (-2 * X * gZ) / d2;
      const uy_X = (-2 * Y * gX) / d2, uy_Y = 2 / den - (2 * Y * gY) / d2, uy_Z = (-2 * Y * gZ) / d2;
      const a00 = fx * (1 + dxdux), a01 = fx * dxduy, a10 = fy * dydux, a11 = fy * (1 + dyduy);
      jp[0] = a00 * ux_X + a01 * uy_X;
      jp[1] = a00 * ux_Y + a01 * uy_Y;
      jp[2] = a00 * ux_Z + a01 * uy_Z;
      jp[3] = a10 * ux_X + a11 * uy_X;
      jp[4] = a10 * ux_Y + a11 * uy_Y;
      jp[5] = a10 * ux_Z + a11 * uy_Z;
    }
    if (ji) {
      const m = this.paramNames.length;
      ji.fill(0);
      ji[0] = ux + dx;
      ji[m + 1] = uy + dy;
      ji[2] = 1;
      ji[m + 3] = 1;
      const s = this.support;
      s[0] = 0; s[1] = 1; s[2] = 2; s[3] = 3;
      let c = 4;
      for (let b = 0; b < 4; b++)
        for (let a = 0; a < 4; a++) {
          const k = this.ctrl(ix - 1 + a, iy - 1 + b);
          const w = bx[a] * by[b];
          ji[k] = fx * w;
          ji[m + k + 1] = fy * w;
          s[c++] = k;
          s[c++] = k + 1;
        }
      this.supportCount = c;
    }
  }

  /** Linear residuals: smoothness (second differences) and a small pull of every control point to 0. */
  private buildRegularization(reg: SplineRegularization) {
    const { nx, ny } = this.config;
    const idx: Int32Array[] = [], coef: Float64Array[] = [];
    const ws = reg.smooth * reg.focalPx, wm = reg.magnitude * reg.focalPx;
    for (let comp = 0; comp < 2; comp++) {
      for (let iy = 0; iy < ny; iy++)
        for (let ix = 1; ix < nx - 1; ix++) {
          idx.push(Int32Array.of(this.ctrl(ix - 1, iy) + comp, this.ctrl(ix, iy) + comp, this.ctrl(ix + 1, iy) + comp));
          coef.push(Float64Array.of(ws, -2 * ws, ws));
        }
      for (let ix = 0; ix < nx; ix++)
        for (let iy = 1; iy < ny - 1; iy++) {
          idx.push(Int32Array.of(this.ctrl(ix, iy - 1) + comp, this.ctrl(ix, iy) + comp, this.ctrl(ix, iy + 1) + comp));
          coef.push(Float64Array.of(ws, -2 * ws, ws));
        }
      for (let iy = 0; iy < ny; iy++)
        for (let ix = 0; ix < nx; ix++) {
          idx.push(Int32Array.of(this.ctrl(ix, iy) + comp));
          coef.push(Float64Array.of(wm));
        }
    }
    return { idx, coef };
  }
}

/** Default regularisation weights (u-plane differences scaled to pixels by the focal length). */
export const DEFAULT_SPLINE_REG = { smooth: 0.005, magnitude: 0.002 };

/**
 * A splined model sized for these views: fit the stereographic core (spline
 * held at zero), then choose fov_x and Ny so that the spline's fully supported
 * region covers the whole image under that core. Nx sets the density.
 */
export function splinedModelFor(
  views: View[],
  imageSize: [number, number],
  nx = 12,
  reg: { smooth: number; magnitude: number } = DEFAULT_SPLINE_REG,
): SplinedStereographicModel {
  const probe = new SplinedStereographicModel({ nx: 4, ny: 4, fovXDeg: 90 });
  const n = probe.paramNames.length;
  const core = calibrate(views, {
    model: probe,
    imageSize,
    fixed: Array.from({ length: n - 4 }, (_, i) => 4 + i),
    staged: false,
  });
  const [fx, fy, cx, cy] = core.params;
  const [w, h] = imageSize;
  const umaxX = 1.02 * Math.max(Math.abs((-0.5 - cx) / fx), Math.abs((w - 0.5 - cx) / fx));
  const umaxY = 1.02 * Math.max(Math.abs((-0.5 - cy) / fy), Math.abs((h - 0.5 - cy) / fy));
  const fovXDeg = Math.min(359, Math.ceil((4 * Math.atan(umaxX / 2) * 180) / Math.PI));
  const knot = (2 * 2 * Math.tan((fovXDeg * Math.PI) / 180 / 4)) / (nx - 3);
  const ny = Math.max(4, Math.ceil((2 * umaxY) / knot) + 3);
  return new SplinedStereographicModel({ nx, ny, fovXDeg }, { focalPx: fx, ...reg });
}
