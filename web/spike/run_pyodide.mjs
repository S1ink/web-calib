// Phase 0 spike: run spike/synthetic_intrinsics.py inside Pyodide (Node) and
// print timings + the result JSON.
//   node spike/run_pyodide.mjs <mrcalibration.whl> <config.yaml> [out.json]
import { loadPyodide } from "pyodide";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [wheelPath, configPath, outPath] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url));
const ms = (a, b) => Math.round(b - a);

const t0 = performance.now();
const py = await loadPyodide();
const tBoot = performance.now();
await py.loadPackage(
  ["micropip", "numpy", "scipy", "opencv-python", "matplotlib", "pyyaml", "jinja2"],
  { messageCallback: () => {} },
);
const tPkgs = performance.now();

py.FS.mkdirTree("/spike");
const wheelName = basename(wheelPath);
py.FS.writeFile(`/spike/${wheelName}`, readFileSync(wheelPath));
py.FS.writeFile("/spike/config.yaml", readFileSync(configPath));
py.FS.writeFile("/spike/synthetic_intrinsics.py", readFileSync(join(here, "synthetic_intrinsics.py")));
const micropip = py.pyimport("micropip");
try {
  await micropip.install("tqdm");
  // deps=False: the wheel pins opencv-contrib-python-headless, which Pyodide ships as opencv-python.
  await micropip.install.callKwargs(`emfs:/spike/${wheelName}`, { deps: false });
} catch (e) {
  console.error("install failed:", String(e.message ?? e).slice(-3000));
  process.exit(1);
}
const tInstall = performance.now();

py.runPython("import sys; sys.path.insert(0, '/spike')");
let json;
try {
  json = py.runPython(`
import json, synthetic_intrinsics
json.dumps(synthetic_intrinsics.run('/spike/config.yaml'))
`);
} catch (e) {
  console.error("run failed:", String(e.message ?? e).slice(-3000));
  process.exit(1);
}
const tRun = performance.now();

const result = JSON.parse(json);
result.load_timings_ms = {
  pyodide_boot: ms(t0, tBoot),
  load_packages: ms(tBoot, tPkgs),
  micropip_installs: ms(tPkgs, tInstall),
  total_run: ms(tInstall, tRun),
};
if (outPath) writeFileSync(outPath, JSON.stringify(result));
console.log(JSON.stringify({ load_timings_ms: result.load_timings_ms, timings: result.timings, cv2: result.cv2, numpy: result.numpy }, null, 1));
