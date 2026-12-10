// Adding frames (upload, webcam, sample set), detecting corners, and solving.
import { runCalibration, type CalibrationInput } from "./calibration";
import { BLUR_REFUSE } from "./subpix";
import { MIN_CORNERS, compareKey, includedFrames, session, solveKey, type Frame } from "./session.svelte";
import { runComparison } from "./compare";
import { cornerPosition, type CharucoTarget } from "./target";
import { vision } from "./vision";

let nextId = 1;
const THUMB_WIDTH = 240;

async function thumbnail(bitmapSource: Blob): Promise<string> {
  const bmp = await createImageBitmap(bitmapSource, { resizeWidth: THUMB_WIDTH, resizeQuality: "medium" });
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext("2d")!.drawImage(bmp, 0, 0);
  bmp.close();
  return URL.createObjectURL(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 }));
}

/** True if the corners span at least two rows and two columns (not collinear). */
export function cornersUsable(target: CharucoTarget, ids: Int32Array): boolean {
  if (ids.length < MIN_CORNERS) return false;
  const perRow = target.squaresX - 1;
  const rows = new Set<number>();
  const cols = new Set<number>();
  for (const id of ids) {
    rows.add(Math.floor(id / perRow));
    cols.add(id % perRow);
  }
  return rows.size >= 2 && cols.size >= 2;
}

/** Add images and detect corners in each, one at a time. */
export async function addImages(items: { blob: Blob; name: string; source: Frame["source"] }[]) {
  const added: Frame[] = [];
  for (const item of items) {
    session.frames.push({
      id: nextId++,
      name: item.name,
      source: item.source,
      blob: item.blob,
      thumbUrl: "",
      width: 0,
      height: 0,
      status: "detecting",
      ids: new Int32Array(),
      corners: new Float64Array(),
      included: true,
      layout: layoutKey(session.target),
    });
    added.push(session.frames[session.frames.length - 1]);
  }
  for (const frame of added) {
    try {
      const bitmap = await createImageBitmap(frame.blob);
      frame.width = bitmap.width;
      frame.height = bitmap.height;
      frame.thumbUrl = await thumbnail(frame.blob);
      const first = session.frames.find((f) => f.status === "ok" && f !== frame);
      if (first && (first.width !== frame.width || first.height !== frame.height)) {
        bitmap.close();
        frame.status = "error";
        frame.message = `Image is ${frame.width}×${frame.height}; earlier frames are ${first.width}×${first.height}. All frames must come from the same camera mode.`;
        continue;
      }
      const d = await vision.detect($state.snapshot(session.target), bitmap);
      frame.ids = d.ids;
      frame.corners = d.corners;
      frame.blur = d.blur;
      if (cornersUsable(session.target, d.ids)) {
        frame.status = "ok";
        frame.message = `${d.ids.length} corners`;
        // Blurred boards give corners several pixels off: leave them out (the user can include them again).
        if (d.blur > BLUR_REFUSE) {
          frame.included = false;
          frame.message += ` · out of focus (blur ${d.blur.toFixed(1)} px), left out`;
        }
      } else {
        frame.status = "too-few";
        frame.message = d.ids.length ? `Only ${d.ids.length} usable corners` : "No board found";
      }
    } catch (err) {
      frame.status = "error";
      frame.message = String((err as Error)?.message ?? err);
    }
  }
}

export function removeFrame(id: number) {
  const i = session.frames.findIndex((f) => f.id === id);
  if (i < 0) return;
  if (session.frames[i].thumbUrl) URL.revokeObjectURL(session.frames[i].thumbUrl);
  session.frames.splice(i, 1);
}

export function clearFrames() {
  for (const f of session.frames) if (f.thumbUrl) URL.revokeObjectURL(f.thumbUrl);
  session.frames.length = 0;
  session.result = null;
  session.resultKey = "";
  session.sampleTruth = null;
}

/** Fetch the bundled synthetic sample set (known lens, see public/demo/truth.json). */
export async function loadSampleImages() {
  const base = new URL(`${import.meta.env.BASE_URL}demo/`, document.baseURI).href;
  const truth = await (await fetch(`${base}truth.json`)).json();
  session.target = { ...truth.target };
  session.sampleTruth = { K: truth.K, dist: truth.dist };
  const items = await Promise.all(
    (truth.images as string[]).map(async (name) => ({ blob: await (await fetch(base + name)).blob(), name, source: "sample" as const })),
  );
  await addImages(items);
  return truth as { K: number[][]; dist: number[] };
}

export const MIN_FRAMES = 5;

/** Views and settings for the solver, from the given frames. */
export function solverInput(frames: Frame[]): Omit<CalibrationInput, "model"> {
  const target = $state.snapshot(session.target);
  return {
    imageSize: [frames[0].width, frames[0].height],
    outlierSigma: session.outlierSigma,
    splineNx: session.splineNx,
    views: frames.map((f) => {
      const obj = new Float64Array(f.ids.length * 3);
      f.ids.forEach((id, k) => obj.set(cornerPosition(target, id), 3 * k));
      return { frameId: f.id, obj, img: Float64Array.from(f.corners) };
    }),
  };
}

/** Frames needed for a comparison: 5 folds, each leaving at least MIN_FRAMES to fit. */
export const MIN_COMPARE_FRAMES = 8;

/** Compare the lens models by cross-validation over the included frames. */
export async function compareModels(): Promise<void> {
  const frames = includedFrames();
  if (frames.length < MIN_COMPARE_FRAMES) {
    session.compareError = `Comparing models needs at least ${MIN_COMPARE_FRAMES} frames; have ${frames.length}.`;
    return;
  }
  const key = compareKey();
  session.comparing = true;
  session.compareProgress = 0;
  session.compareError = null;
  try {
    const r = await runComparison({ models: ["opencv4", "opencv5", "opencv8", "splined"], ...solverInput(frames) }, (p) => (session.compareProgress = p));
    session.comparison = { ...r, key };
  } catch (err) {
    session.compareError = String((err as Error)?.message ?? err);
  } finally {
    session.comparing = false;
  }
}

/** Solve with the included frames. Returns false if there are not enough frames. */
export async function solve(): Promise<boolean> {
  const frames = includedFrames();
  if (frames.length < MIN_FRAMES) {
    session.solveError = `Need at least ${MIN_FRAMES} frames with a detected board; have ${frames.length}.`;
    return false;
  }
  const input: CalibrationInput = { model: session.model, ...solverInput(frames) };
  const key = solveKey();
  session.solving = true;
  session.solveError = null;
  try {
    session.result = await runCalibration(input);
    session.resultKey = key;
    return true;
  } catch (err) {
    session.solveError = String((err as Error)?.message ?? err);
    session.resultKey = key; // don't retry the same failing input in a loop
    return false;
  } finally {
    session.solving = false;
  }
}

/** Re-run detection on every frame (after the board layout or dictionary changed). */
export async function redetectAll() {
  const items = session.frames.map((f) => ({ blob: f.blob, name: f.name, source: f.source }));
  clearFrames();
  await addImages(items);
}

/** Changes that need re-detection, versus ones (square size) that only need a re-solve. */
export const layoutKey = (t: CharucoTarget) => `${t.squaresX}x${t.squaresY}:${t.dictionary}`;

/**
 * Everything needed to reproduce this session elsewhere: the images, the
 * browser's detections, the target and the latest result. Checked against
 * native OpenCV by scripts/check_native.py.
 */
export async function sessionZip(): Promise<Uint8Array> {
  const { zip } = await import("./zip");
  const target = $state.snapshot(session.target);
  const files: { name: string; data: Uint8Array }[] = [];
  const frames: { file: string; [k: string]: unknown }[] = [];
  for (const [i, f] of session.frames.entries()) {
    const ext = f.name.match(/\.(jpe?g|png|webp|bmp|tiff?)$/i)?.[0] ?? (f.blob.type === "image/png" ? ".png" : ".jpg");
    const file = `images/${String(i).padStart(3, "0")}_${f.name.replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_")}${ext}`;
    files.push({ name: file, data: new Uint8Array(await f.blob.arrayBuffer()) });
    frames.push({
      file,
      name: f.name,
      source: f.source,
      width: f.width,
      height: f.height,
      status: f.status,
      included: f.included,
      blur: f.blur ?? null,
      ids: Array.from(f.ids),
      corners: Array.from(f.corners),
    });
  }
  const r = session.result;
  const json = {
    format: "camera-calibration-session/1",
    created: new Date().toISOString(),
    target,
    medium: session.medium,
    camera: session.camera,
    frames,
    result: r
      ? {
          model: r.model,
          imageSize: r.imageSize,
          paramNames: r.paramNames,
          params: r.params,
          paramStd: r.paramStd,
          rms: r.rms,
          frameFiles: r.frameIds.map((id) => frames[session.frames.findIndex((f) => f.id === id)]?.file),
          perViewRms: r.perViewRms,
          outlierSigma: r.outlierSigma,
          outlierThresholdPx: r.outlierThresholdPx,
          viewThresholdsPx: r.viewThresholdsPx,
          /** Per entry of frameFiles: 1 = corner used, 0 = rejected, in the frame's corner order. */
          inliers: r.inliers.map((a) => Array.from(a)),
        }
      : null,
  };
  files.push({ name: "session.json", data: new TextEncoder().encode(JSON.stringify(json, null, 1)) });
  return zip(files);
}
