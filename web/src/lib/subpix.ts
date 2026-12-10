// Corner refinement and focus measurement on a grey image, in plain
// TypeScript (OpenCV.js is built without cornerSubPix).
//
// refineCorners: cv::cornerSubPix (matches it to 0.000 px on real frames).
// Within a window around the corner every image gradient g at pixel p is
// perpendicular to the line from the corner q to p, so q solves
//   sum(w g g^T) q = sum(w g g^T p)
// (w: Gaussian window weights); iterated with the window recentred on q.
// ChArUco's own refinement uses a small window, which fails on defocused
// boards: on a real blurred webcam session a window of 10% of a square cut
// the calibration RMS from 5.3 px to 1.8 px. On sharp boards it does not help
// (real: 0.31 vs 0.30 px) and on sharp synthetic ones it adds noise, so it is
// only used above REFINE_ABOVE.
//
// blurSigma: how defocused the board is, as the sigma (px) of a Gaussian
// blur. For a blurred step edge of contrast C the largest gradient is
// C / (sigma sqrt(2 pi)), so sigma = C / (sqrt(2 pi) * max gradient), with C
// and the maximum taken as robust percentiles over the board's bounding box.
// Real webcam sessions: 1.0-1.6 px calibrated to 0.3 px; 1.7-4.8 px failed.

/** Gradients as OpenCV's 3x3 Sobel / 8 (central difference, [1 2 1]/4 smoothing across). */
function grad(g: Uint8Array | Uint8ClampedArray, w: number, x: number, y: number): [number, number] {
  const i = y * w + x;
  const gx = (g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - 1] - g[i + w - 1]) / 8;
  const gy = (g[i + w - 1] + 2 * g[i + w] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - w] - g[i - w + 1]) / 8;
  return [gx, gy];
}

/** Bilinear sample with the border replicated (as cv::getRectSubPix). */
function bilinear(g: Uint8Array | Uint8ClampedArray, w: number, h: number, x: number, y: number): number {
  x = Math.min(w - 1, Math.max(0, x));
  y = Math.min(h - 1, Math.max(0, y));
  const x0 = Math.min(w - 2, Math.floor(x)), y0 = Math.min(h - 2, Math.floor(y)), fx = x - x0, fy = y - y0, i = y0 * w + x0;
  return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy;
}

/**
 * Refine corners (flat [x, y, ...], pixel centres at integer coordinates) in
 * place, with a (2 win + 1)^2 window: cv::cornerSubPix, step for step (window
 * sampled bilinearly around the estimate, Gaussian weights exp(-(d/win)^2) per
 * axis, border replicated). A corner that ends up more than `win` from where
 * it started, along either axis, is kept as it was.
 */
export function refineCorners(gray: Uint8Array | Uint8ClampedArray, width: number, height: number, corners: Float64Array | number[], win: number, iterations = 40, eps = 0.01): void {
  const n = 2 * win + 1;
  const mask = new Float64Array(n * n);
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) mask[i * n + j] = Math.exp(-(((i - win) / win) ** 2)) * Math.exp(-(((j - win) / win) ** 2));
  const sub = new Float64Array((n + 2) * (n + 2));
  for (let k = 0; k < corners.length / 2; k++) {
    const x0 = corners[2 * k], y0 = corners[2 * k + 1];
    let qx = x0, qy = y0;
    for (let it = 0; it < iterations; it++) {
      // Window (with a 1-pixel border for the gradients) centred on the estimate
      for (let i = 0; i < n + 2; i++)
        for (let j = 0; j < n + 2; j++) sub[i * (n + 2) + j] = bilinear(gray, width, height, qx + j - win - 1, qy + i - win - 1);
      let a = 0, b = 0, c = 0, bb1 = 0, bb2 = 0;
      for (let i = 0; i < n; i++) {
        const py = i - win;
        for (let j = 0; j < n; j++) {
          const o = (i + 1) * (n + 2) + j + 1;
          const gx = sub[o + 1] - sub[o - 1], gy = sub[o + n + 2] - sub[o - n - 2];
          const m = mask[i * n + j];
          const gxx = gx * gx * m, gxy = gx * gy * m, gyy = gy * gy * m;
          const px = j - win;
          a += gxx;
          b += gxy;
          c += gyy;
          bb1 += gxx * px + gxy * py;
          bb2 += gxy * px + gyy * py;
        }
      }
      const det = a * c - b * b;
      if (!(Math.abs(det) > 1e-12)) break;
      const nx = qx + (c * bb1 - b * bb2) / det, ny = qy + (a * bb2 - b * bb1) / det;
      const step2 = (nx - qx) ** 2 + (ny - qy) ** 2;
      qx = nx;
      qy = ny;
      if (qx < 0 || qx >= width || qy < 0 || qy >= height) break;
      if (step2 <= eps * eps) break;
    }
    if (Math.abs(qx - x0) <= win && Math.abs(qy - y0) <= win && qx >= 0 && qx < width && qy >= 0 && qy < height) {
      corners[2 * k] = qx;
      corners[2 * k + 1] = qy;
    }
  }
}

/** Typical spacing (px) of neighbouring ChArUco corners: median over horizontally and vertically adjacent ids. */
export function cornerSpacing(ids: ArrayLike<number>, corners: ArrayLike<number>, perRow: number): number {
  const at = new Map<number, number>();
  for (let k = 0; k < ids.length; k++) at.set(ids[k], k);
  const d: number[] = [];
  for (let k = 0; k < ids.length; k++) {
    const id = ids[k];
    for (const nb of [id % perRow !== perRow - 1 ? id + 1 : -1, id + perRow]) {
      const j = at.get(nb);
      if (j !== undefined) d.push(Math.hypot(corners[2 * j] - corners[2 * k], corners[2 * j + 1] - corners[2 * k + 1]));
    }
  }
  d.sort((x, y) => x - y);
  return d.length ? d[Math.floor(d.length / 2)] : NaN;
}

/** Blur sigma (px) of the board inside the corners' bounding box (plus a margin); NaN if too few corners or no contrast. */
export function blurSigma(gray: Uint8Array | Uint8ClampedArray, width: number, height: number, corners: ArrayLike<number>, margin = 20): number {
  if (corners.length < 8) return NaN;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < corners.length; k += 2) {
    x0 = Math.min(x0, corners[k]);
    x1 = Math.max(x1, corners[k]);
    y0 = Math.min(y0, corners[k + 1]);
    y1 = Math.max(y1, corners[k + 1]);
  }
  const xa = Math.max(1, Math.floor(x0 - margin)), xb = Math.min(width - 2, Math.ceil(x1 + margin));
  const ya = Math.max(1, Math.floor(y0 - margin)), yb = Math.min(height - 2, Math.ceil(y1 + margin));
  if (xb - xa < 8 || yb - ya < 8) return NaN;
  const ih = new Float64Array(256);
  const GB = 4; // gradient histogram: 1/4-level bins
  const gh = new Float64Array(256 * GB);
  let n = 0;
  for (let y = ya; y <= yb; y++)
    for (let x = xa; x <= xb; x++) {
      ih[gray[y * width + x]]++;
      const [gx, gy] = grad(gray, width, x, y);
      gh[Math.min(gh.length - 1, Math.floor(Math.hypot(gx, gy) * GB))]++;
      n++;
    }
  const pct = (h: Float64Array, p: number, scale: number) => {
    let acc = 0;
    const want = p * n;
    for (let i = 0; i < h.length; i++) {
      acc += h[i];
      if (acc >= want) return (i + 0.5) / scale;
    }
    return (h.length - 0.5) / scale;
  };
  const contrast = pct(ih, 0.97, 1) - pct(ih, 0.03, 1);
  const gmax = pct(gh, 0.995, GB);
  return contrast > 20 && gmax > 0 ? contrast / (Math.sqrt(2 * Math.PI) * gmax) : NaN;
}

/**
 * Refinement window half-size (px) for corners `spacing` px apart at blur
 * `blur`: 10% of a square (the best on real sessions), at least 2.5 blur
 * sigmas so a defocused edge fits in it, at most 30% of a square so it never
 * reaches the next corner.
 */
export function refineWindow(spacing: number, blur: number): number {
  const s = Number.isFinite(spacing) ? spacing : 40;
  const want = Math.max(Math.round(0.1 * s), Math.ceil(2.5 * (Number.isFinite(blur) ? blur : 1)));
  return Math.max(2, Math.min(want, Math.floor(0.3 * s), 30));
}

/** Refine corners again only on boards blurrier than this (px); sharp sessions measure 1.0-1.6. */
export const REFINE_ABOVE = 1.6;

/** Below this blur (px, full resolution) views calibrate well; above BLUR_REFUSE they are refused. */
export const BLUR_SHARP = 2;
export const BLUR_REFUSE = 2.5;
