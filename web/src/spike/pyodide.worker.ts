/// <reference lib="webworker" />
// Phase 0 spike worker: boot Pyodide, install MRCalibration from a local wheel,
// probe cv2, and run the synthetic intrinsics pipeline. Pyodide itself and its
// packages come from the jsDelivr CDN.
import type { PyodideInterface } from "pyodide";
import spikeScript from "../../spike/synthetic_intrinsics.py?raw";
import configYaml from "../../spike/default.yaml?raw";

export const PYODIDE_VERSION = "314.0.8";
const INDEX_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const WHEEL = "mrcalibration-0.1.0-py3-none-any.whl";

export type WorkerMessage =
  | { type: "log"; text: string }
  | { type: "stage"; name: string; ms: number }
  | { type: "probe"; data: Record<string, unknown> }
  | { type: "result"; data: Record<string, unknown> }
  | { type: "network"; bytes: { transfer: number; encoded: number; decoded: number; files: number } }
  | { type: "error"; text: string };

const post = (m: WorkerMessage) => self.postMessage(m);

async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t = performance.now();
  const out = await fn();
  post({ type: "stage", name, ms: performance.now() - t });
  return out;
}

function reportNetwork() {
  const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
  const sum = (k: "transferSize" | "encodedBodySize" | "decodedBodySize") =>
    entries.reduce((acc, e) => acc + (e[k] ?? 0), 0);
  post({
    type: "network",
    bytes: {
      transfer: sum("transferSize"),
      encoded: sum("encodedBodySize"),
      decoded: sum("decodedBodySize"),
      files: entries.length,
    },
  });
}

async function run(wheelBase: string, full: boolean) {
  performance.clearResourceTimings();
  performance.setResourceTimingBufferSize(1000);

  const py: PyodideInterface = await timed("Pyodide boot", async () => {
    const mod = await import(/* @vite-ignore */ `${INDEX_URL}pyodide.mjs`);
    return mod.loadPyodide({ indexURL: INDEX_URL }) as Promise<PyodideInterface>;
  });
  const log = (text: string) => post({ type: "log", text });
  py.setStdout({ batched: log });
  py.setStderr({ batched: log });

  await timed("Load numpy + opencv-python", () =>
    py.loadPackage(["numpy", "opencv-python"], { messageCallback: log }),
  );
  const probe = py.runPython(`
import cv2, json
info = {"cv2": cv2.__version__, "has_aruco": hasattr(cv2, "aruco")}
if info["has_aruco"]:
    info["CharucoDetector"] = hasattr(cv2.aruco, "CharucoDetector")
    info["CharucoBoard"] = hasattr(cv2.aruco, "CharucoBoard")
info["calibrateCamera"] = hasattr(cv2, "calibrateCamera")
info["findChessboardCornersSB"] = hasattr(cv2, "findChessboardCornersSB")
json.dumps(info)
`) as string;
  post({ type: "probe", data: JSON.parse(probe) });
  reportNetwork();
  if (!full) return;

  await timed("Load scipy, matplotlib, pyyaml, jinja2, micropip", () =>
    py.loadPackage(["micropip", "scipy", "matplotlib", "pyyaml", "jinja2"], {
      messageCallback: log,
    }),
  );
  await timed("Install tqdm + MRCalibration wheel", async () => {
    py.FS.mkdirTree("/spike");
    const wheel = new Uint8Array(await (await fetch(`${wheelBase}wheels/${WHEEL}`)).arrayBuffer());
    py.FS.writeFile(`/spike/${WHEEL}`, wheel);
    py.FS.writeFile("/spike/config.yaml", configYaml);
    py.FS.writeFile("/spike/synthetic_intrinsics.py", spikeScript);
    const micropip = py.pyimport("micropip");
    await micropip.install("tqdm");
    // deps=False: the wheel pins opencv-contrib-python-headless; Pyodide ships it as opencv-python.
    await micropip.install.callKwargs(`emfs:/spike/${WHEEL}`, { deps: false });
  });
  reportNetwork();

  const json = await timed("Synthetic intrinsics pipeline", async () =>
    py.runPython(`
import sys, json
sys.path.insert(0, "/spike")
import synthetic_intrinsics
json.dumps(synthetic_intrinsics.run("/spike/config.yaml"))
`) as string,
  );
  post({ type: "result", data: JSON.parse(json) });
}

self.onmessage = async (e: MessageEvent<{ wheelBase: string; full: boolean }>) => {
  try {
    await run(e.data.wheelBase, e.data.full);
  } catch (err) {
    post({ type: "error", text: String((err as Error)?.message ?? err).slice(-4000) });
  }
};
