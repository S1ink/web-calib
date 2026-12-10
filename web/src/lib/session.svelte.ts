// App state: the target, captured frames (points only, plus a thumbnail and the
// source blob for previews), and the latest calibration.
import { DEFAULT_TARGET, type CharucoTarget } from "./target";
import type { ModelComparison } from "./compare";
import type { CalibrationOutput, ModelName } from "./calibration";

export type FrameStatus = "detecting" | "ok" | "too-few" | "error";

export interface Frame {
  id: number;
  name: string;
  source: "upload" | "webcam" | "sample";
  /** Full-resolution image, kept as the compressed blob (File for uploads). */
  blob: Blob;
  thumbUrl: string;
  width: number;
  height: number;
  status: FrameStatus;
  message?: string;
  ids: Int32Array;
  corners: Float64Array;
  /** Defocus of the board (Gaussian sigma, px); blurred frames are left out of the solve. */
  blur?: number;
  /** Included in the solve (the user can exclude frames). */
  included: boolean;
  /** Board layout (squares + dictionary) the detection used; see layoutKey(). */
  layout: string;
}

/** Minimum ChArUco corners, spanning at least two rows and two columns, for a frame to be used. */
export const MIN_CORNERS = 8;

export const session = $state({
  target: { ...DEFAULT_TARGET } as CharucoTarget,
  model: "opencv5" as ModelName,
  /** Reject corners with residuals above k sigma (0 = off). */
  outlierSigma: 5,
  /** The webcam the captured frames came from (the live view defaults to it). */
  camera: null as {
    deviceId: string;
    label: string;
    width: number;
    height: number;
    /** Lens position (manual focus) the frames were captured at: the calibration only holds at this focus. */
    focusDistance?: number;
    /** Board distance (board units, mm) the lens was focused at. */
    focusMm?: number;
    /** Fixed exposure time (100 µs units), if one was set. */
    exposureTime?: number;
  } | null,
  /** Spline density (control points across) for the splined model. */
  splineNx: 12,
  frames: [] as Frame[],
  result: null as CalibrationOutput | null,
  /** solveKey() of the inputs that produced `result`. */
  resultKey: "",
  /** Ground truth when the bundled sample images are loaded. */
  sampleTruth: null as { K: number[][]; dist: number[] } | null,
  solving: false,
  solveError: null as string | null,
  /** Cross-validated model comparison, for the inputs in compareKey(). */
  comparison: null as (ModelComparison & { key: string }) | null,
  comparing: false,
  /** Fraction done while comparing. */
  compareProgress: 0,
  compareError: null as string | null,
  step: "target" as "target" | "capture" | "calibrate" | "export",
  /** Print the target, or show it on a display (iPad, monitor). */
  medium: "print" as "print" | "screen",
  /** Display used as the target: landscape device pixels and pixel pitch (mm). */
  screen: { preset: 0 as number | "custom", width: 2360, height: 1640, pitchMm: 25.4 / 264, diagonalIn: 0 },
});

/** Frames that can enter the solve. */
export const usableFrames = () => session.frames.filter((f) => f.status === "ok");
export const includedFrames = () => usableFrames().filter((f) => f.included);

/** The image size all frames must share: the first usable frame's. */
export const imageSize = (): [number, number] | null => {
  const f = usableFrames()[0];
  return f ? [f.width, f.height] : null;
};

/** Everything the solve depends on; a change means the result is out of date. */
export const solveKey = () => [session.model, compareKey()].join("|");

/** Everything a model comparison depends on (the solve inputs except the model). */
export const compareKey = () =>
  [
    session.outlierSigma,
    session.splineNx,
    session.target.squaresX,
    session.target.squaresY,
    session.target.squareMm,
    includedFrames().map((f) => f.id).join(","),
  ].join("|");
