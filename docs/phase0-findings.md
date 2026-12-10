# Phase 0 feasibility spike: findings

*Run 2026-12-09 on Linux x86-64, 12 logical cores, in the Claude desktop app's built-in browser (Chromium) and Node 22.*

**Verdict: the Pyodide route works and matches native Python, but OpenCV's solver is too slow in WASM for interactive use.** Keep Pyodide for exact parity and the less time-critical analysis. Plan to write our own block-sparse solver early, because Phase 2 needs a custom solver anyway.

## What ran

| Piece | Where |
|---|---|
| Spike page (Svelte + TS, Vite) | `web/src/App.svelte`, `web/src/spike/` |
| Pyodide worker | `web/src/spike/pyodide.worker.ts` |
| OpenCV.js probe worker | `web/public/spike/opencvjs-probe.js` |
| Shared Python benchmark (native and Pyodide run the same file) | `web/spike/synthetic_intrinsics.py` |
| Node runner for Pyodide (headless) | `web/spike/run_pyodide.mjs` |
| Native reference output | `web/spike/native_reference.json` |
| Wheel build (MRCalibration pinned at `d53907f`) | `scripts/build_mrcalibration_wheel.sh` |

The benchmark is MRCalibration's `calibrate_intrinsics()` on its default synthetic dataset: 100 views of a 9×6 checkerboard, 70 for training, OPENCV5 vs OPENCV8 model selection with cross-validation, and 10 bootstrap samples. One standalone OPENCV8 `calibrateCamera` call is also timed.

Native comparison: CPython 3.14.4, with OpenCV pinned to **4.11.0.86** and numpy to **2.4.6** to match Pyodide's versions.

## Checklist results

| Phase 0 item | Result |
|---|---|
| Pyodide page installs mrcalibration from a wheel and runs the synthetic pipeline | ✅ Works in the browser and in Node. Install with `micropip.install(..., deps=False)`, because the wheel pins `opencv-contrib-python-headless` and Pyodide ships the same module as `opencv-python`. `tqdm` comes from Pyodide's repo. |
| Pyodide `cv2` has `cv2.aruco.CharucoDetector`, version ≥ 4.10 | ✅ Pyodide 314.0.8 ships **OpenCV 4.11.0** with `aruco`, `CharucoDetector`, `CharucoBoard`, `calibrateCamera`, `findChessboardCornersSB` |
| OpenCV.js includes objdetect/aruco | ✅ The official builds at docs.opencv.org (4.11.0 and 4.12.0) expose `aruco_CharucoDetector`, `aruco_CharucoBoard`, `aruco_CharucoParameters`, `aruco_DetectorParameters`, `aruco_RefineParameters`, `getPredefinedDictionary`, `calibrateCameraExtended`, `solvePnP`, `projectPoints`, `undistort`, `initUndistortRectifyMap`. Functional test: a generated 7×5 board gave **24/24 corners, max error 0.015 px**. ⚠️ The build has **no `findChessboardCorners`/`SB` and no `cornerSubPix`**, so plain-checkerboard detection needs Pyodide or a custom build. |
| Numbers match native within 1e-6 | ✅ For the well-conditioned outputs: **max relative difference 2.8e-7** over 103 values (selected model K/dist/RMS/per-view RMS, split-model difference, bootstrap uncertainty, OPENCV8 K and RMS). See the note on OPENCV8 below. |
| Measure first-load size and time, solve time, bootstrap time | See below |

### OPENCV8 parity note
OPENCV8's raw rational coefficients (k1–k6) **differ** between native and WASM. For example, k1 is −0.00896 natively and −0.01396 in WASM. On this data they are nearly unidentifiable: numerator and denominator terms trade off. RMS agrees to 1e-9 and K to 1e-6 px. The *projection* agrees to a median of **6e-7 px**, but a max of **2.4e-3 px** at the extreme image corners, where the model extrapolates. Compare models by their projections, never by raw coefficients. This is also a small demonstration of the plan's argument for better-conditioned lens models.

## Measurements

### First load (browser, cold cache)
| Stage | Time |
|---|---|
| Pyodide boot | 1.65 s |
| numpy + opencv-python | 0.87 s |
| scipy, matplotlib, pyyaml, jinja2, micropip (+ deps) | 1.46 s |
| tqdm + MRCalibration wheel | 0.27 s |
| **Total to ready** | **≈ 4.3 s** |

That transferred **44.2 MB** over the wire (52.0 MB decoded, 25 files) on a fast connection. Expect tens of seconds on slower links. OpenCV.js alone is **3.5–3.9 MB gzipped** (10.9–11.4 MB raw).

### Solve time
| Step | Native | Pyodide (browser) | Pyodide (Node) |
|---|---|---|---|
| `import mrcalibration` | 0.96 s | 3.04 s | 3.35 s |
| One OPENCV8 `calibrateCamera` (70 views) | 2.1–6.1 s ¹ | **36.9 s** | 38.3 s |
| Full intrinsic stage (2 models × fit + CV, 10 bootstraps) | 34.1 s | **229.7 s** | 240.1 s |

¹ 6.1 s in the reference run, 2.1 s when re-timed alone with either 1 or 12 OpenCV threads, so threads are not the difference. WASM is about **6–18× slower** than native for this solve.

`crossOriginIsolated` is false, and nothing in the spike needs threads, so coi-serviceworker is not needed yet.

## What this means for the architecture

1. **Detection:** use **OpenCV.js for live ChArUco** in the browser. It is small (3.5 MB) and fast, and the official build is sufficient, so no custom Emscripten build is needed for ChArUco. For **plain checkerboards** (no `findChessboardCorners` in OpenCV.js), use Pyodide's `cv2.findChessboardCornersSB` on uploaded or still images. Alternatively, make a custom OpenCV.js build later, or move to mrgingham-WASM in Phase 6.
2. **Solving:** `cv2.calibrateCamera` in WASM is too slow for an interactive UI: 37 s per OPENCV8 solve, and almost 4 minutes for the default model-selection + bootstrap stage. The cause is OpenCV's dense LM over all 6·N pose parameters, not Python overhead. **Recommendation:** pull forward the plan's "custom LM in TS that uses the block structure" item. A Schur-complement LM (intrinsics + 6 per frame) should cut this by orders of magnitude, and Phase 2's splined model and board warp need it anyway. Until then, use `calibrateCamera` (Pyodide or OpenCV.js `calibrateCameraExtended`) for the Phase 1 MVP with a progress indicator, and keep bootstrap counts low.
3. **Parity:** the "run MRCalibration in Pyodide" decision holds for correctness: same numbers as native to 3e-7. Keep Pyodide as the **reference implementation** and regression oracle while hot paths move to TS.
4. **Load size:** 44 MB is acceptable if loaded lazily (only when the user reaches the solve step) and cached by a service worker. The OpenCV.js-only quick mode in the risk table is viable for capture and detection.

## Not done in this spike
- A real ChArUco photo through Pyodide's `CharucoDetector` vs OpenCV.js on the same image (this spike only used a generated board in OpenCV.js).
- Timing of OpenCV.js `calibrateCameraExtended` on the same synthetic data, to see whether it is faster than Pyodide's `calibrateCamera`.
- Other browsers (Firefox, Safari) and a mobile device.

## Reproducing
```bash
scripts/build_mrcalibration_wheel.sh          # -> web/public/wheels/*.whl
cd web && npm install && npm run dev           # open the page, click the buttons
node spike/run_pyodide.mjs public/wheels/mrcalibration-0.1.0-py3-none-any.whl spike/default.yaml out.json
python spike/compare.py spike/native_reference.json out.json
```
