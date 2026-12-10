// Undistortion to a pinhole matching the lens at its optical axis (the same K
// for OpenCV models), by inverse mapping: for each output
// pixel, project its ray through the lens model and sample the source there.
import { centralPinhole, type LensModel } from "../calib/lensmodels";

export interface UndistortMap {
  width: number;
  height: number;
  /** Source pixel for each output pixel, flat [x, y, ...]; NaN where unavailable. */
  map: Float32Array;
}

/**
 * Map for an image of size (width, height) that is the calibrated image scaled
 * by `scale` (for previews of large images). The output is a pinhole camera
 * with the same principal point and focal length times `zoom` (below 1 shows
 * more of a wide lens's field of view). Pixel centres are at integer
 * coordinates, as in OpenCV.
 */
export function buildUndistortMap(
  model: LensModel,
  params: number[],
  width: number,
  height: number,
  scale = 1,
  zoom = 1,
): UndistortMap {
  const p = Float64Array.from(params);
  const [fx0, fy0, cx, cy] = centralPinhole(model, p);
  const fx = fx0 * zoom, fy = fy0 * zoom;
  const map = new Float32Array(width * height * 2);
  const out = new Float64Array(2);
  for (let v = 0; v < height; v++) {
    const y = ((v + 0.5) / scale - 0.5 - cy) / fy;
    for (let u = 0; u < width; u++) {
      model.project(p, ((u + 0.5) / scale - 0.5 - cx) / fx, y, 1, out);
      const i = 2 * (v * width + u);
      map[i] = (out[0] + 0.5) * scale - 0.5;
      map[i + 1] = (out[1] + 0.5) * scale - 0.5;
    }
  }
  return { width, height, map };
}

/** Bilinear remap of RGBA pixels. Output outside the source is transparent black. */
export function remap(src: ImageData, m: UndistortMap, dst: ImageData): void {
  const { width: sw, height: sh, data: s } = src;
  const d = dst.data;
  const { map } = m;
  for (let i = 0, n = m.width * m.height; i < n; i++) {
    const x = map[2 * i], y = map[2 * i + 1];
    const o = 4 * i;
    if (!(x >= 0 && y >= 0 && x <= sw - 1 && y <= sh - 1)) {
      d[o] = d[o + 1] = d[o + 2] = 0;
      d[o + 3] = 255;
      continue;
    }
    const x0 = Math.min(Math.floor(x), sw - 2), y0 = Math.min(Math.floor(y), sh - 2);
    const ax = x - x0, ay = y - y0;
    const a = 4 * (y0 * sw + x0), b = a + 4, c = a + 4 * sw, e = c + 4;
    for (let k = 0; k < 3; k++)
      d[o + k] = (s[a + k] * (1 - ax) + s[b + k] * ax) * (1 - ay) + (s[c + k] * (1 - ax) + s[e + k] * ax) * ay;
    d[o + 3] = 255;
  }
}
