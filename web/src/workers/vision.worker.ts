/// <reference lib="webworker" />
// OpenCV.js worker: ChArUco detection and board-layout sampling for the PDF.
// OpenCV.js is the official build, self-hosted under public/vendor/ (see
// scripts/fetch-opencv.mjs). It is a UMD script; module workers cannot
// importScripts, so it is fetched and evaluated in global scope.
import { DICTIONARIES, type BoardLayout, type CharucoTarget } from "../lib/target";
import type { VisionRequest, VisionResponse } from "../lib/vision";
import { REFINE_ABOVE, blurSigma, cornerSpacing, refineCorners, refineWindow } from "../lib/subpix";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CV = any;
// Held in a wrapper: the Emscripten module object has its own `then`, so
// returning or awaiting it directly makes Promise resolution loop forever.
let cvPromise: Promise<{ cv: CV }> | null = null;

function loadOpenCV(url: string): Promise<{ cv: CV }> {
  cvPromise ??= (async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not load OpenCV.js from ${url} (HTTP ${res.status})`);
    const text = await res.text();
    if (text.trimStart().startsWith("<")) throw new Error(`${url} is not OpenCV.js (got HTML). Run npm run fetch-opencv.`);
    (0, eval)(text);
    const cv = (globalThis as { cv?: CV }).cv;
    if (!cv) throw new Error("OpenCV.js did not define cv");
    if (!cv.Mat) await new Promise<void>((resolve) => (cv.onRuntimeInitialized = () => resolve()));
    return { cv };
  })();
  return cvPromise;
}

interface Detector {
  key: string;
  board: CV;
  detector: CV;
}
let current: Detector | null = null;

function detectorFor(cv: CV, t: CharucoTarget): Detector {
  const key = JSON.stringify(t);
  if (current?.key === key) return current;
  if (current) {
    current.detector.delete();
    current.board.delete();
  }
  const dict = cv.getPredefinedDictionary(DICTIONARIES[t.dictionary].id);
  const ids = new cv.Mat();
  const board = new cv.aruco_CharucoBoard(new cv.Size(t.squaresX, t.squaresY), t.squareMm, t.markerMm, dict, ids);
  ids.delete();
  const charucoParams = new cv.aruco_CharucoParameters();
  // A corner needs only one detected neighbouring marker (default two), and
  // missed markers are looked for again from the board layout: more corners
  // near the image edges and on partly visible boards. On real webcam frames
  // +36% corners near the edges, at the same accuracy (outlier rejection
  // catches the occasional bad one).
  charucoParams.minMarkers = 1;
  charucoParams.tryRefineMarkers = true;
  const detectorParams = new cv.aruco_DetectorParameters();
  const refineParams = new cv.aruco_RefineParameters(10, 3, true);
  const detector = new cv.aruco_CharucoDetector(board, charucoParams, detectorParams, refineParams);
  current = { key, board, detector };
  return current;
}

function detect(cv: CV, t: CharucoTarget, bitmap: ImageBitmap) {
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = cv.matFromImageData(ctx.getImageData(0, 0, width, height));
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  const { detector } = detectorFor(cv, t);
  const corners = new cv.Mat();
  const cornerIds = new cv.Mat();
  const markerCorners = new cv.MatVector();
  const markerIds = new cv.Mat();
  try {
    detector.detectBoard(gray, corners, cornerIds, markerCorners, markerIds);
    const n = cornerIds.rows;
    const ids = Int32Array.from(n ? cornerIds.data32S.subarray(0, n) : []);
    const pts = Float64Array.from(n ? corners.data32F.subarray(0, 2 * n) : []);
    // How defocused the board is; on a soft board, refine the corners again with a window that fits the blur
    // (ChArUco's own small window leaves blurred corners pixels off; on sharp ones it is better than a wide one).
    const g = gray.data as Uint8Array;
    const blur = n >= 4 ? blurSigma(g, width, height, pts) : NaN;
    if (n && blur > REFINE_ABOVE) refineCorners(g, width, height, pts, refineWindow(cornerSpacing(ids, pts, t.squaresX - 1), blur));
    return { width, height, ids, corners: pts, markers: markerIds.rows, blur };
  } finally {
    [gray, corners, cornerIds, markerCorners, markerIds].forEach((m) => m.delete());
  }
}

/** Blur sigma (px of this bitmap) of the board whose corners (in bitmap pixels) are given. */
function blurOf(bitmap: ImageBitmap, corners: number[]): number {
  const { width, height } = bitmap;
  const ctx = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const g = new Uint8Array(width * height);
  for (let i = 0; i < g.length; i++) g[i] = (rgba[4 * i] * 77 + rgba[4 * i + 1] * 150 + rgba[4 * i + 2] * 29) >> 8;
  return blurSigma(g, width, height, corners);
}

/**
 * Sample OpenCV's own rendering of the board at a known geometry, so the PDF
 * reproduces exactly the pattern the detector expects (marker ids, bit order,
 * which squares are black) without relying on dictionary internals.
 */
function boardLayout(cv: CV, t: CharucoTarget): BoardLayout {
  const bits = DICTIONARIES[t.dictionary].bits;
  const n = bits + 2;
  const px = 24 * n; // pixels per square; marker cells are whole pixels
  const ratio = t.markerMm / t.squareMm;
  const dict = cv.getPredefinedDictionary(DICTIONARIES[t.dictionary].id);
  const ids = new cv.Mat();
  const board = new cv.aruco_CharucoBoard(new cv.Size(t.squaresX, t.squaresY), 1, ratio, dict, ids);
  const img = new cv.Mat();
  board.generateImage(new cv.Size(t.squaresX * px, t.squaresY * px), img, 0, 1);
  const W = img.cols;
  const at = (x: number, y: number) => img.data[Math.round(y) * W + Math.round(x)];
  const layout: BoardLayout = { squaresX: t.squaresX, squaresY: t.squaresY, black: [], markers: [], cellsPerSide: n };
  const markerPx = ratio * px;
  const inset = (px - markerPx) / 2;
  const cell = markerPx / n;
  for (let row = 0; row < t.squaresY; row++)
    for (let col = 0; col < t.squaresX; col++) {
      // Sample near the square's corner, outside any marker.
      const probe = at(col * px + inset / 2, row * px + inset / 2);
      if (probe < 128) {
        layout.black.push([col, row]);
        continue;
      }
      const cells: number[] = [];
      for (let i = 0; i < n; i++)
        for (let j = 0; j < n; j++)
          cells.push(at(col * px + inset + (j + 0.5) * cell, row * px + inset + (i + 0.5) * cell) < 128 ? 1 : 0);
      layout.markers.push({ col, row, cells });
    }
  [ids, img, board].forEach((m) => m.delete());
  return layout;
}

self.onmessage = async (e: MessageEvent<VisionRequest>) => {
  const msg = e.data;
  const reply = (r: VisionResponse, transfer: Transferable[] = []) => self.postMessage(r, transfer);
  try {
    const { cv } = await loadOpenCV(msg.opencvUrl);
    if (msg.type === "detect") {
      const d = detect(cv, msg.target, msg.bitmap);
      reply({ type: "detected", id: msg.id, ...d }, [d.ids.buffer, d.corners.buffer]);
    } else if (msg.type === "blur") {
      reply({ type: "blur", id: msg.id, blur: blurOf(msg.bitmap, msg.corners) });
    } else if (msg.type === "layout") {
      reply({ type: "layout", id: msg.id, layout: boardLayout(cv, msg.target) });
    } else if (msg.type === "init") {
      reply({ type: "ready", id: msg.id, version: String(cv.getBuildInformation?.().match(/General configuration for OpenCV ([\d.]+)/)?.[1] ?? "") });
    }
  } catch (err) {
    reply({ type: "error", id: msg.id, text: String((err as Error)?.message ?? err) });
  }
};
