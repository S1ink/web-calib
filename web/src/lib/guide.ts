// Client for the capture-guidance worker.
import type { BoardGeometry, PoseTarget, ViewEvaluation } from "../calib/guidance";
import type { Pose, View } from "../calib/types";
import { cornerPosition, type CharucoTarget } from "./target";

export type GuideRequest =
  | {
      type: "setResult";
      key: string;
      /** No calibration yet: plan with a rough default lens and the views' poses under it. */
      nominal?: boolean;
      model: string;
      params: number[];
      poses?: Pose[];
      inliers?: Uint8Array[];
      views: View[];
      imageSize: [number, number];
      sigma: number;
      board: BoardGeometry;
    }
  | { type: "evaluate"; id: number; view: View };

export interface Evaluation {
  ev: ViewEvaluation | null;
  /** The live board's outline under its fitted pose: closed polyline and its 4 corners. */
  outline: { outline: number[]; quad: number[] } | null;
}

export interface GuideReady {
  key: string;
  before: number;
  targets: PoseTarget[];
  error?: string;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, (r: Evaluation) => void>();
let onReady: ((r: GuideReady) => void) | null = null;

function w(): Worker {
  if (!worker) {
    worker = new Worker(new URL("../workers/guide.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === "evaluation") {
        pending.get(d.id)?.({ ev: d.ev, outline: d.outline });
        pending.delete(d.id);
      } else if (d.type === "ready") onReady?.(d);
    };
    worker.onerror = (e) => console.error("Capture guidance worker failed:", e.message);
    worker.onmessageerror = () => console.error("Capture guidance worker: message could not be read");
  }
  return worker;
}

/** The board's outline and all its inner corners, for planning. */
export function boardGeometry(t: CharucoTarget): BoardGeometry {
  const n = (t.squaresX - 1) * (t.squaresY - 1);
  const corners = new Float64Array(3 * n);
  for (let i = 0; i < n; i++) corners.set(cornerPosition(t, i), 3 * i);
  return { width: t.squaresX * t.squareMm, height: t.squaresY * t.squareMm, corners };
}

export const guide = {
  /** Load a calibration (or none: `nominal`) to plan and score views against. `cb` gets the plan. */
  setResult(req: Omit<Extract<GuideRequest, { type: "setResult" }>, "type">, cb: (r: GuideReady) => void) {
    onReady = cb;
    w().postMessage({ type: "setResult", ...req });
  },
  /** Score a view and fit its outline against the loaded calibration. */
  evaluate(view: View): Promise<Evaluation> {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      w().postMessage({ type: "evaluate", id, view });
    });
  },
};

/**
 * How far the live board is from a target pose: mean distance of the outline
 * corners as a fraction of the image diagonal, the better of the two ways
 * round (a board turned 180° has the same outline).
 */
export function outlineDistance(a: ArrayLike<number>, b: ArrayLike<number>, imageSize: [number, number]): number {
  const diag = Math.hypot(...imageSize);
  let best = Infinity;
  for (const shift of [0, 2]) {
    let s = 0;
    for (let k = 0; k < 4; k++) {
      const j = (k + shift) % 4;
      s += Math.hypot(a[2 * k] - b[2 * j], a[2 * k + 1] - b[2 * j + 1]);
    }
    best = Math.min(best, s / 4 / diag);
  }
  return best;
}

/** Plain-words description of a target pose. */
export function describeTarget(t: PoseTarget, imageSize: [number, number], regionName: string): string {
  const tilt: string[] = [];
  if (t.tiltY > 0) tilt.push("right edge");
  if (t.tiltY < 0) tilt.push("left edge");
  if (t.tiltX > 0) tilt.push("bottom edge");
  if (t.tiltX < 0) tilt.push("top edge");
  const angle = Math.round(Math.hypot(t.tiltX, t.tiltY) / 5) * 5;
  const how = tilt.length ? `tilted about ${angle}° with its ${tilt.join(" and ")} farther away` : "facing the camera squarely";
  return `Board in the ${regionName}, filling about ${Math.round(t.sizeFrac * 100)}% of the width (about ${Math.round(t.distance / 10)} cm away), ${how}.`;
}
