// Client for the capture-guidance worker.
import type { ViewEvaluation } from "../calib/guidance";
import type { Pose, View } from "../calib/types";

export type GuideRequest =
  | {
      type: "setResult";
      key: string;
      model: string;
      params: number[];
      poses: Pose[];
      inliers?: Uint8Array[];
      views: View[];
      imageSize: [number, number];
      sigma: number;
    }
  | { type: "evaluate"; id: number; view: View };

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, (ev: ViewEvaluation | null) => void>();
let readyKey = "";
let onReady: ((key: string, before: number, error?: string) => void) | null = null;

function w(): Worker {
  if (!worker) {
    worker = new Worker(new URL("../workers/guide.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === "evaluation") {
        pending.get(d.id)?.(d.ev);
        pending.delete(d.id);
      } else if (d.type === "ready") {
        readyKey = d.error ? "" : d.key;
        onReady?.(d.key, d.before, d.error);
      }
    };
  }
  return worker;
}

export const guide = {
  /** Load a calibration to score views against. `cb` runs when it is ready. */
  setResult(req: Omit<Extract<GuideRequest, { type: "setResult" }>, "type">, cb?: (key: string, before: number, error?: string) => void) {
    readyKey = "";
    onReady = cb ?? null;
    w().postMessage({ type: "setResult", ...req });
  },
  get readyKey() {
    return readyKey;
  },
  /** Predicted effect of adding this view to the loaded calibration (null without one). */
  evaluate(view: View): Promise<ViewEvaluation | null> {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      w().postMessage({ type: "evaluate", id, view });
    });
  },
};
