// Showing the ChArUco target on a display instead of paper.
//
// A display's pixel grid is lithographically uniform and the glass is flat,
// so it makes a good target. The board is drawn in whole device pixels: every
// square is the same integer number of pixels, and so is every marker cell.
// Physical size = pixels x pixel pitch. The pitch only sets the target's
// scale, which does not affect the lens calibration (intrinsics and distortion
// are scale-invariant); it matters only for distances such as board poses.
import { DICTIONARIES, type CharucoTarget, type DictionaryName } from "./target";

export interface ScreenPreset {
  name: string;
  /** Landscape resolution in device pixels. */
  width: number;
  height: number;
  /** Pixel density from the spec sheet. */
  ppi: number;
}

/** Apple's published resolutions and pixel densities. */
export const SCREEN_PRESETS: ScreenPreset[] = [
  { name: "iPad 10.9\" (10th gen, A16)", width: 2360, height: 1640, ppi: 264 },
  { name: "iPad 10.2\" (7th–9th gen)", width: 2160, height: 1620, ppi: 264 },
  { name: "iPad Air 10.9\"/11\" (4th gen onward)", width: 2360, height: 1640, ppi: 264 },
  { name: "iPad Air 13\" (M2 onward)", width: 2732, height: 2048, ppi: 264 },
  { name: "iPad mini 8.3\" (6th gen onward)", width: 2266, height: 1488, ppi: 326 },
  { name: "iPad Pro 11\" (1st–4th gen)", width: 2388, height: 1668, ppi: 264 },
  { name: "iPad Pro 12.9\" (3rd–6th gen)", width: 2732, height: 2048, ppi: 264 },
  { name: "iPad Pro 11\" (M4)", width: 2420, height: 1668, ppi: 264 },
  { name: "iPad Pro 13\" (M4)", width: 2752, height: 2064, ppi: 264 },
];

export const pitchFromPpi = (ppi: number) => 25.4 / ppi;
/** Pixel pitch (mm) from a monitor's diagonal (inches) and resolution. Spec-sheet pitch is better when available. */
export const pitchFromDiagonal = (inches: number, w: number, h: number) => (inches * 25.4) / Math.hypot(w, h);

/** Everything the display needs to draw the board. Encoded in the link opened on the display. */
export interface ScreenBoard {
  squaresX: number;
  squaresY: number;
  dictionary: DictionaryName;
  /** Square and marker sizes in device pixels. */
  squarePx: number;
  markerPx: number;
}

/**
 * Largest board that fits the screen with a half-square white margin, using
 * whole device pixels: marker = (bits + 2) * k pixels, and an even number of
 * pixels between marker and square edge so the marker is exactly centred.
 */
export function fitBoard(
  width: number,
  height: number,
  squaresX: number,
  squaresY: number,
  dictionary: DictionaryName,
  markerRatio = 0.75,
): ScreenBoard | null {
  const n = DICTIONARIES[dictionary].bits + 2;
  let squarePx = Math.floor(Math.min(width / (squaresX + 1), height / (squaresY + 1)));
  for (; squarePx >= n + 2; squarePx--) {
    const k = Math.max(1, Math.round((markerRatio * squarePx) / n));
    const markerPx = k * n;
    if (markerPx < squarePx && (squarePx - markerPx) % 2 === 0) return { squaresX, squaresY, dictionary, squarePx, markerPx };
  }
  return null;
}

/** The CharucoTarget (in mm) that the capture side should use for a displayed board. */
export function screenTarget(b: ScreenBoard, pitchMm: number): CharucoTarget {
  const round = (v: number) => Math.round(v * 1e4) / 1e4;
  return {
    squaresX: b.squaresX,
    squaresY: b.squaresY,
    dictionary: b.dictionary,
    squareMm: round(b.squarePx * pitchMm),
    markerMm: round(b.markerPx * pitchMm),
  };
}

const HASH_PREFIX = "#screen=";

export function screenLink(b: ScreenBoard, baseHref = location.href): string {
  const url = new URL(baseHref);
  url.hash = `${HASH_PREFIX.slice(1)}${b.squaresX}x${b.squaresY},${b.dictionary},${b.squarePx},${b.markerPx}`;
  return url.href;
}

export function parseScreenHash(hash: string): ScreenBoard | null {
  if (!hash.startsWith(HASH_PREFIX)) return null;
  const m = decodeURIComponent(hash.slice(HASH_PREFIX.length)).match(/^(\d+)x(\d+),(DICT_\w+),(\d+),(\d+)$/);
  if (!m || !(m[3] in DICTIONARIES)) return null;
  const b: ScreenBoard = {
    squaresX: +m[1],
    squaresY: +m[2],
    dictionary: m[3] as DictionaryName,
    squarePx: +m[4],
    markerPx: +m[5],
  };
  return b.markerPx < b.squarePx && b.squaresX >= 3 && b.squaresY >= 3 ? b : null;
}
