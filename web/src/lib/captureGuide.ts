// Image-region and coverage helpers for the capture guidance (the planning
// itself is in calib/guidance.ts).
import type { CalibrationOutput } from "./calibration";

export const REGIONS = [
  ["top-left", "top", "top-right"],
  ["left", "centre", "right"],
  ["bottom-left", "bottom", "bottom-right"],
] as const;

/** Index 0..8 (row-major ninths) of pixel (x, y). */
export function ninth(x: number, y: number, w: number, h: number): number {
  return Math.min(2, Math.max(0, Math.floor((3 * y) / h))) * 3 + Math.min(2, Math.max(0, Math.floor((3 * x) / w)));
}
export const regionName = (k: number) => REGIONS[Math.floor(k / 3)][k % 3];

/** Ninths whose worst projection uncertainty (at infinity) is at least `threshold` px, worst first. */
export function uncertainRegions(r: CalibrationOutput, threshold = 1): { k: number; worst: number }[] {
  const g = r.uncertainty;
  if (!g) return [];
  const worst = new Array(9).fill(0);
  g.infinity.forEach((v, idx) => {
    const i = idx % g.cols, j = Math.floor(idx / g.cols);
    const k = ninth(((i + 0.5) * r.imageSize[0]) / g.cols, ((j + 0.5) * r.imageSize[1]) / g.rows, r.imageSize[0], r.imageSize[1]);
    worst[k] = Math.max(worst[k], Number.isFinite(v) ? v : Infinity);
  });
  return worst
    .map((w, k) => ({ k, worst: w }))
    .filter((x) => x.worst >= threshold)
    .sort((a, b) => b.worst - a.worst);
}

/** Corners captured per ninth of the image. */
export function cornersPerNinth(frames: { corners: ArrayLike<number>; width: number; height: number }[]): number[] {
  const n = new Array(9).fill(0);
  for (const f of frames)
    for (let k = 0; k < f.corners.length / 2; k++) n[ninth(f.corners[2 * k], f.corners[2 * k + 1], f.width, f.height)]++;
  return n;
}

/** Fraction of the image covered by the bounding box of a frame's corners. */
export function boardFill(corners: ArrayLike<number>, w: number, h: number): number {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < corners.length / 2; k++) {
    x0 = Math.min(x0, corners[2 * k]);
    x1 = Math.max(x1, corners[2 * k]);
    y0 = Math.min(y0, corners[2 * k + 1]);
    y1 = Math.max(y1, corners[2 * k + 1]);
  }
  return corners.length ? ((x1 - x0) * (y1 - y0)) / (w * h) : 0;
}

/** Coverage cells (cols x rows over the image) touched by corners. */
export function coverageCells(corners: ArrayLike<number>, w: number, h: number, cols = 8, rows = 6): Set<number> {
  const s = new Set<number>();
  for (let k = 0; k < corners.length / 2; k++)
    s.add(Math.min(rows - 1, Math.floor((rows * corners[2 * k + 1]) / h)) * cols + Math.min(cols - 1, Math.floor((cols * corners[2 * k]) / w)));
  return s;
}
