# Browser Camera Calibration Toolsuite: Implementation Plan

*Written 2026-12-09. A static site hosted on GitHub Pages. All processing runs in the browser.*

## Goal
A web app that takes a user from printing a calibration target, through capturing images, to a calibration they can trust. It matches the OpenCV baseline and adds mrcal-style improvements (splined lens model, projection uncertainty, valid-intrinsics region, comparing calibrations). It is based on **gitbharrat/MRCalibration** (MIT, Python) and the ideas in **dkogan/mrcal** (Apache-2.0).

## Sources
- MRCalibration: https://github.com/gitbharrat/MRCalibration
  - Library: `src/mrcalibration/` (camera, target, robot, validation, viz, data)
  - Splined model and covariance uncertainty are docs-only: `scripts/docsfig/models.py`, `uncertainty.py`, `lens.py`
  - Dependencies: numpy, scipy, matplotlib, opencv-contrib>=4.10, PyYAML, Jinja2, tqdm
- mrcal docs: https://mrcal.secretsauce.net/ (lens models, uncertainty, differencing, choreography)

## Architecture
```
GitHub Pages (static)
├── UI: Vite + TypeScript (Svelte or React)
├── OpenCV.js (WASM)  → live webcam detection (speed matters)
├── Pyodide worker    → mrcalibration package + new mrcal-style modules
│                       (numpy/scipy/opencv/Jinja2 in WASM)
├── three.js          → 3D views (board poses, robot poses, board warp)
├── Charts (Plotly / Observable Plot) → interactive diagnostics
└── coi-serviceworker → COOP/COEP headers (GH Pages can't set them) if threads needed
```
Key decision: **run the Python package in Pyodide** first (exact parity with the Python tool, little rewriting). Port hot paths to TS/WASM later only if profiling says so.

Data flow: capture/upload → detect corners (OpenCV.js or Pyodide) → keep only the points (free images) → solve in a worker → diagnostics → export.

## Phases

### Phase 0: Feasibility spike (do this first, about 1 day): done 2026-12-09, see `docs/phase0-findings.md`
- [x] Pyodide page: `micropip`-install mrcalibration (from a wheel built from the repo) and run the synthetic intrinsics pipeline end to end
- [x] **Check that Pyodide's `cv2` has `cv2.aruco.CharucoDetector`** and its OpenCV version is >=4.10. If not, do ChArUco detection in OpenCV.js and pass the points to Python.
- [x] Measure: first-load size/time, synthetic solve time, bootstrap time
- [x] Check that OpenCV.js includes `objdetect`/aruco; otherwise make a custom Emscripten build
- Done when: the synthetic calibration runs in the browser and gives the same numbers as native Python (within 1e-6)
- **Result:** works; 2.8e-7 max relative difference. Pyodide has OpenCV 4.11 with ChArUco; official OpenCV.js has ChArUco but no `findChessboardCorners`. 44 MB / ~4 s first load. `calibrateCamera` is 6–18× slower in WASM (37 s per OPENCV8 solve), so the block-sparse TS solver should come early.

### Phase 1: OpenCV baseline MVP
- [x] Vite + TS scaffold (Svelte, in `web/`)
- [ ] GitHub Action that deploys to Pages
- [ ] Pattern generator: checkerboard / circle grid / ChArUco → SVG/PDF at true scale, with a ruler for checking print scale
- [ ] Input: webcam (`getUserMedia`, ask for max resolution, try to lock focus with `ImageCapture`) plus drag-and-drop images
- [ ] Detection in a worker; overlay detected corners
- [ ] Calibrate with OPENCV5 / OPENCV8 (MRCalibration `camera/opencv_backend.py`)
- [ ] Results: K, distortion, RMS, per-frame RMS (click a frame to exclude it), coverage heatmap
- [ ] Undistortion preview (before/after slider, live webcam)
- [ ] Export: OpenCV YAML, JSON, ROS `camera_info`
- Done when: a real webcam is calibrated end to end; matches native OpenCV on the same images

### Phase 2: Lens models that actually fit (mrcal features 1, 4, 5, 6)
- [ ] Move the splined stereographic model from `docsfig/models.py` into the library (B-spline correction on stereographic projection, with regularization)
- [x] Solver: custom LM in TS that uses the block structure (intrinsics + 6 per frame), done early; see `docs/ts-solver.md`. 59–212 ms in the browser, matches cv2's converged results. Board warp still to add.
- [ ] Board warp (already in `target/warp.py`) included in the joint solve
- [ ] Outlier rejection inside the solve (repeat kσ rejection)
- [ ] Residual diagnostics: vector field, binned residual grid, worst frames, residual-direction plot
- [ ] Model selection table: OPENCV5/8/12 vs spline grid sizes (RMS vs cross-validation)
- Done when: reproduces the README numbers on synthetic data (spline 11×8 true error ≈0.07 px)

### Phase 3: Knowing how far to trust it (mrcal features 2, 3, 7)
- [ ] Covariance-based projection uncertainty (propagate pixel noise through the solve; account for the reference frame shifting between solves). Keep bootstrap as a check.
- [ ] Uncertainty map over the image, and uncertainty vs. range
- [ ] Valid-intrinsics region: contour where uncertainty and residuals are below a threshold; draw it and export it
- [ ] Calibration comparison (`show-projection-diff` style): split A/B or two sessions; fit the small rotation between them, then map the projection difference
- [ ] HTML certificate (Jinja2 template from `viz/report.py`) as a download
- Done when: uncertainty matches mrcal on the same synthetic data within about 10%

### Phase 4: Capture assistant (mrcal feature 8)
- [ ] Live guidance from the current uncertainty map: "move closer", "tilt more", "cover the top-left"
- [ ] Auto-capture when a new pose adds information (pose differs enough or uncertainty drops)
- [ ] Data-collection simulator page using the synthetic generator (distance / tilt / frame-count study)

### Phase 5: Robots and multiple cameras
- [ ] Hand-eye (eye-in-hand / eye-to-hand): upload robot poses as CSV/JSON; run the 5 OpenCV solvers, then refine (`robot/handeye.py`, `refinement.py`); 3D frame-graph view
- [ ] Stereo / multi-camera joint solve with triangulation uncertainty
- [ ] Optional: live robot poses via rosbridge (watch out for mixed-content: wss:// needed)

### Phase 6: Extras
- [ ] Export `.cameramodel` (mrcal format) and convert to OpenCV models
- [ ] More lens models (CAHVOR(E), lat/lon for stereo rectification)
- [ ] mrgingham compiled to WASM (better chessboard detection with per-corner quality weights)
- [ ] PWA/offline cache for the large WASM files
- [ ] Synthetic "demo mode" so the site works with no camera

## Risks and mitigations
| Risk | Mitigation |
|---|---|
| Pyodide + scientific stack is about 30–50 MB on first load | Lazy-load, service-worker cache, show progress; OpenCV.js-only "quick mode" |
| Slow solves (single-threaded WASM) | Workers; cap bootstrap count; port the LM to TS/Rust-WASM if needed |
| Browser webcams: downscaled stream, autofocus changes the intrinsics | Ask for max resolution; ImageCapture focus lock where supported; recommend uploading photos |
| Printer scaling | Ruler on the PDF; user enters the measured square size |
| Memory with many large images | Keep only the detected points; `Mat.delete()` diligently |
| Dataset downloader blocked by CORS | Users download datasets themselves and drop them in |
| Results differ slightly from mrcal | Regression tests against real mrcal on shared synthetic data |

## Not included
- The native mrcal backend (C + SuiteSparse); we reimplement the math instead
- Camera-IMU and camera-LiDAR calibration (in neither source)

## Licensing
- Keep MRCalibration's MIT notice and credit the original author
- Cite mrcal (Apache-2.0); include its license notice if any code is copied

## Next session: start here
Phase 0 is done (`docs/phase0-findings.md`), and the TS block-sparse solver exists (`docs/ts-solver.md`, `web/src/calib/`). Next steps:
1. Phase 1 MVP: pattern generator, upload/webcam input, ChArUco detection with OpenCV.js in a worker, **calibrate with the TS solver**, results and export. Add the GitHub Pages deploy Action. Pyodide becomes optional (a reference and a regression oracle), so the 44 MB load is no longer on the main path.
2. Extend the solver for Phase 2: board warp, kσ outlier rejection, the splined stereographic model, and light regularisation.
3. Open checks from the spike: real ChArUco photo through both detectors; Firefox/Safari/mobile.
