// Phase 0 probe: does Pyodide's cv2 have ChArUco, and what version is it?
import { loadPyodide } from "pyodide";

const t0 = performance.now();
const py = await loadPyodide();
const tBoot = performance.now();
await py.loadPackage(["numpy", "opencv-python"]);
const tPkg = performance.now();
const out = py.runPython(`
import cv2, json
info = {"cv2": cv2.__version__, "has_aruco": hasattr(cv2, "aruco")}
if info["has_aruco"]:
    info["CharucoDetector"] = hasattr(cv2.aruco, "CharucoDetector")
    info["CharucoBoard"] = hasattr(cv2.aruco, "CharucoBoard")
info["calibrateCamera"] = hasattr(cv2, "calibrateCamera")
info["findChessboardCornersSB"] = hasattr(cv2, "findChessboardCornersSB")
info["modules"] = sorted(m for m in dir(cv2) if not m.startswith("_") and type(getattr(cv2, m)).__name__ == "module")
json.dumps(info)
`);
console.log(JSON.parse(out));
console.log({ boot_ms: Math.round(tBoot - t0), packages_ms: Math.round(tPkg - tBoot) });
