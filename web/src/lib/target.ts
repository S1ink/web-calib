// ChArUco calibration target: definition, validation and corner geometry.

/** OpenCV's predefined ArUco dictionaries (cv::aruco::PredefinedDictionaryType values). */
export const DICTIONARIES = {
  DICT_4X4_50: { id: 0, bits: 4, size: 50 },
  DICT_4X4_100: { id: 1, bits: 4, size: 100 },
  DICT_4X4_250: { id: 2, bits: 4, size: 250 },
  DICT_4X4_1000: { id: 3, bits: 4, size: 1000 },
  DICT_5X5_50: { id: 4, bits: 5, size: 50 },
  DICT_5X5_100: { id: 5, bits: 5, size: 100 },
  DICT_5X5_250: { id: 6, bits: 5, size: 250 },
  DICT_5X5_1000: { id: 7, bits: 5, size: 1000 },
  DICT_6X6_50: { id: 8, bits: 6, size: 50 },
  DICT_6X6_100: { id: 9, bits: 6, size: 100 },
  DICT_6X6_250: { id: 10, bits: 6, size: 250 },
  DICT_6X6_1000: { id: 11, bits: 6, size: 1000 },
  DICT_7X7_50: { id: 12, bits: 7, size: 50 },
  DICT_7X7_100: { id: 13, bits: 7, size: 100 },
  DICT_7X7_250: { id: 14, bits: 7, size: 250 },
  DICT_7X7_1000: { id: 15, bits: 7, size: 1000 },
} as const;

export type DictionaryName = keyof typeof DICTIONARIES;

export interface CharucoTarget {
  squaresX: number;
  squaresY: number;
  /** Chessboard square side, millimetres. The value used in the solve: enter what you measured on the print. */
  squareMm: number;
  /** ArUco marker side, millimetres. */
  markerMm: number;
  dictionary: DictionaryName;
}

/** Fits A4 and US Letter landscape with margin for the scale ruler. Must match scripts/render_demo_images.py. */
export const DEFAULT_TARGET: CharucoTarget = {
  squaresX: 10,
  squaresY: 7,
  squareMm: 25,
  markerMm: 18,
  dictionary: "DICT_5X5_100",
};

export const markerCount = (t: CharucoTarget) => Math.floor((t.squaresX * t.squaresY) / 2);
export const cornerCount = (t: CharucoTarget) => (t.squaresX - 1) * (t.squaresY - 1);

export function validateTarget(t: CharucoTarget): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(t.squaresX) || !Number.isInteger(t.squaresY) || t.squaresX < 3 || t.squaresY < 3)
    errors.push("The board needs at least 3 × 3 squares.");
  if (!(t.squareMm > 0)) errors.push("Square size must be positive.");
  if (!(t.markerMm > 0) || t.markerMm >= t.squareMm) errors.push("Marker size must be positive and smaller than the square.");
  const dict = DICTIONARIES[t.dictionary];
  if (dict && markerCount(t) > dict.size)
    errors.push(`${t.dictionary} has ${dict.size} markers; this board needs ${markerCount(t)}.`);
  return errors;
}

/**
 * Board-frame position (mm) of ChArUco corner `id`: OpenCV numbers the inner
 * chessboard corners row by row from the top-left, with the origin at the
 * board's top-left outer corner, x right, y down, z = 0.
 */
export function cornerPosition(t: CharucoTarget, id: number): [number, number, number] {
  const perRow = t.squaresX - 1;
  return [((id % perRow) + 1) * t.squareMm, (Math.floor(id / perRow) + 1) * t.squareMm, 0];
}

export const sameTarget = (a: CharucoTarget, b: CharucoTarget) =>
  a.squaresX === b.squaresX && a.squaresY === b.squaresY && a.dictionary === b.dictionary &&
  a.squareMm === b.squareMm && a.markerMm === b.markerMm;

/** Which squares are black and the bit pattern of each marker, sampled from OpenCV's own board image. */
export interface BoardLayout {
  squaresX: number;
  squaresY: number;
  /** [col, row] of each black square. */
  black: [number, number][];
  /** Each marker: its square and its (bits+2)^2 cells row-major, 1 = black (includes the 1-cell black border). */
  markers: { col: number; row: number; cells: number[] }[];
  cellsPerSide: number;
}
