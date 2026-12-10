// Capture guidance from what has been captured so far: which parts of the
// image need corners, whether the board has been tilted enough, whether it has
// been close enough. The live information gain of the current view comes from
// the guide worker (calib/guidance.ts).
import { rodrigues } from "../calib/rotation";
import type { CalibrationOutput } from "./calibration";
import type { CharucoTarget } from "./target";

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

/**
 * Angle (degrees) between each board's normal and the line of sight to its
 * centre, from the solved poses. Calibration needs tilted views: a board
 * facing the camera squarely says little about the focal length.
 */
export function boardTilts(r: CalibrationOutput, target: CharucoTarget): number[] {
  const c = [(target.squaresX * target.squareMm) / 2, (target.squaresY * target.squareMm) / 2, 0];
  return r.poses.map((p) => {
    const R = rodrigues(p.rvec);
    const x = R[0] * c[0] + R[1] * c[1] + p.tvec[0], y = R[3] * c[0] + R[4] * c[1] + p.tvec[1], z = R[6] * c[0] + R[7] * c[1] + p.tvec[2];
    const cos = Math.abs((R[2] * x + R[5] * y + R[8] * z) / Math.hypot(x, y, z));
    return (Math.acos(Math.min(1, cos)) * 180) / Math.PI;
  });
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

export interface Hint {
  text: string;
  /** Ninth of the image to aim for, if the hint is about a place. */
  region?: number;
}

/** What to do next, most useful first. */
export function captureHints(opts: {
  frames: { corners: ArrayLike<number>; width: number; height: number }[];
  result: CalibrationOutput | null;
  target: CharucoTarget;
  minFrames: number;
}): Hint[] {
  const { frames, result, target, minFrames } = opts;
  const hints: Hint[] = [];
  if (frames.length < minFrames) {
    hints.push({ text: `Capture at least ${minFrames} views (${frames.length} so far): the board in different parts of the image, some of them tilted.` });
  }
  // Where: the uncertainty map once there is a calibration, otherwise corner coverage.
  if (result?.uncertainty) {
    const weak = uncertainRegions(result, 1);
    if (weak.length)
      hints.push({
        text: `Put the board in the ${regionName(weak[0].k)} of the image (uncertainty there up to ${weak[0].worst < 10 ? weak[0].worst.toFixed(1) : ">10"} px)${weak.length > 1 ? `, then the ${weak.slice(1, 3).map((w) => regionName(w.k)).join(" and ")}` : ""}.`,
        region: weak[0].k,
      });
  } else if (frames.length) {
    const per = cornersPerNinth(frames);
    const empty = per.map((n, k) => ({ n, k })).sort((a, b) => a.n - b.n);
    if (empty[0].n < 10) hints.push({ text: `Put the board in the ${regionName(empty[0].k)} of the image: no corners there yet.`, region: empty[0].k });
  }
  if (result && frames.length >= minFrames) {
    const tilts = boardTilts(result, target);
    const tilted = tilts.filter((t) => t >= 25).length / Math.max(1, tilts.length);
    if (tilted < 0.4)
      hints.push({ text: `Tilt the board more: ${Math.round(tilted * 100)}% of views are tilted 25° or more; aim for about half, at 30–45° in different directions.` });
  }
  const fills = frames.map((f) => boardFill(f.corners, f.width, f.height)).sort((a, b) => a - b);
  if (fills.length >= 3 && fills[Math.floor(fills.length / 2)] < 0.15)
    hints.push({ text: "Bring the board closer: in most views it covers less than 15% of the image. Close views pin down the distortion." });
  return hints;
}
