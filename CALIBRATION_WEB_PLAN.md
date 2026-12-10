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
- [x] GitHub Action that builds, tests and deploys to Pages (`.github/workflows/deploy.yml`)
- [x] Pattern generator: ChArUco → vector PDF/SVG at true scale, with a 100 mm ruler (verified: 25.0 mm squares, 100.0 mm ruler at 254 dpi). Checkerboard and circle grid not yet: official OpenCV.js has no `findChessboardCorners`/`findCirclesGrid`
- [x] Input: webcam (max resolution, focus lock via `focusMode: manual` where supported, live corner overlay) plus drag-and-drop images, plus 24 bundled synthetic sample images with known truth. Webcam not yet tested on real hardware
- [x] Detection in a worker (OpenCV.js 4.12, self-hosted and checksummed); overlay detected corners
- [x] Calibrate with OPENCV4/5/8 using the TS solver (re-solves automatically when inputs change)
- [x] Results: K, distortion ±1σ, RMS, residual scatter and per-frame residual vectors, per-frame RMS (click to exclude), coverage heatmap
- [x] Undistortion preview (before/after slider on a captured frame). Live webcam undistortion not yet
- [x] Export: OpenCV YAML (round-trips through `cv2.FileStorage`), JSON, ROS `camera_info`
- Done when: a real webcam is calibrated end to end; matches native OpenCV on the same images
- [x] Screen targets (iPad / monitor): board drawn in whole device pixels from a `#screen=` link, iPad presets, mm from pixel pitch. Detection of the on-screen canvas: all 54 corners, spread ±0.008 px
- [x] "Download session" ZIP + `scripts/check_native.py`: on the sample set, browser vs native detections within 0.0001 px, solver vs `cv2.calibrateCamera` within 5e-7 px
- [x] **Real camera, 2026-12-09:** USB webcam (cx 992, cy 584, so likely 1920×1080; f 787 px gives ~101° horizontal FOV at that width) with an iPad 10.9" screen target, 27 frames, 1225 corners, OPENCV8 RMS 0.414 px, solved in 81 ms. `check_native.py`: same points → browser and `cv2.calibrateCamera` agree to 3e-7 px (**done-when criterion met**). Detections agree with native OpenCV 4.10 at median 0.006 px (3 corners differ by ~5 px). Without outlier rejection a fully native run differs by 0.56 px median; with it (below), by 0.23 px.
- **Status 2026-12-09:** the sample images calibrate end to end in the browser and match native OpenCV on the same images to within 0.06 px (fx 904.66, fy 902.62, cx 645.54, cy 478.67; truth 905 / 903 / 645.5 / 478). **Still open:** a real webcam, live undistortion, and checkerboard/circle-grid targets.

### Phase 2: Lens models that actually fit (mrcal features 1, 4, 5, 6)
- [ ] Move the splined stereographic model from `docsfig/models.py` into the library (B-spline correction on stereographic projection, with regularization)
- [x] Solver: custom LM in TS that uses the block structure (intrinsics + 6 per frame), done early; see `docs/ts-solver.md`. 59–212 ms in the browser, matches cv2's converged results. Board warp still to add.
- [ ] Board warp (already in `target/warp.py`) included in the joint solve
- [x] Outlier rejection inside the solve (repeat kσ rejection). Threshold per view: k · max(σ, σ of that view), σ from the inliers' median residual (Rayleigh). The per-view term matters on real data: one hand-held, slightly blurred frame (uniform 0.6–1 px residuals, random directions) lost 30 of 50 corners with a single global σ, and none with the per-view one. On the real session at 5σ: 11 of 1225 corners rejected, RMS 0.414 → 0.274 px, browser = `cv2.calibrateCamera` on the same inliers to 4e-8 px. Shown in the UI (setting, counts, red dots per frame, magenta circles in the frame viewer), in the session ZIP and JSON export, and mirrored in `check_native.py`. Caveat surfaced in the UI: with a model that does not fit (OPENCV5 on this lens, σ 1.4 px), rejection removes good edge corners.
- [x] Model comparison by cross-validation (`calib/crossval.ts`, "Which lens model?" panel): 5 interleaved folds; each held-out frame gets its pose refitted with the lens fixed (same kσ rule, threshold ≥ k·σ of the training fit). Recommendation: the fewest coefficients not significantly worse than the best, paired over frames on log(MSE ratio) (within 2 SE) and within 10% of the best. The first version used raw MSE differences and recommended OPENCV5 at 20× OPENCV8's held-out error, because a few frames where OPENCV5 extrapolated badly inflated the SE. Real webcam: held-out RMS OPENCV4 4.57, OPENCV5 6.38, OPENCV8 0.318 px (fit 0.274), OPENCV8 recommended, 1.2 s. Synthetic OPENCV5 lens: OPENCV5 recommended (OPENCV8 as good, more coefficients); synthetic rational lens: OPENCV8.
- [x] Live undistortion of the webcam feed (WebGL2): each frame is resampled through the `buildUndistortMap` map in a shader, so any model works unchanged; GPU output = CPU remap within 1 grey level on every pixel. Before/after split, field-of-view zoom, grid. Asks the camera for the calibrated resolution and refuses a different aspect ratio.
- [x] Splined model = mrcal's `LENSMODEL_SPLINED_STEREOGRAPHIC_order=3` exactly (projection and both gradients match `mrcal.project` to 1e-9; knots h = 2·u_max/(Nx−3), u_max = 2·tan(fov_x/4); params fx fy cx cy then (dx, dy) per control point, y-major). fov_x and Ny chosen so the fully supported region covers the image under a stereographic core fit; the core is then held fixed (the spline absorbs constant/linear changes exactly — leaving them free is a gauge freedom that made LM crawl and fx drift to 14 000). Regularisation: second differences (0.005·f) + magnitude (0.002·f). Solver: sparse intrinsics Jacobians and per-view active rows in the Schur complement; ~0.5–0.9 s per fit at Nx = 10–12. Exports mrcal `.cameramodel` (mrcal loads it and projects identically, 2e-13 px); OpenCV/ROS formats disabled for splines. Undistortion now targets the lens's central pinhole (the spline core alone gave fx 821 vs fy 865 on the webcam).
  - **Finding:** on the 27-frame webcam session the spline fits better (0.237 vs 0.274 px) but predicts held-out frames worse (0.556 vs 0.318 px), so the comparison recommends OPENCV8. Coarser/smoother splines were worse still (this lens is far from stereographic: corrections up to 215 px). With 120 synthetic frames the spline reaches the noise floor on held-out frames (0.279 px), so this is data, not code: splines need many frames covering the whole image.
- [ ] Residual diagnostics: vector field, binned residual grid, worst frames, residual-direction plot
- [ ] Model selection table: OPENCV5/8/12 vs spline grid sizes (RMS vs cross-validation)
- Done when: reproduces the README numbers on synthetic data (spline 11×8 true error ≈0.07 px)

### Phase 3: Knowing how far to trust it (mrcal features 2, 3, 7)
- [x] Covariance-based projection uncertainty: mrcal's mean-pcam method (`calib/uncertainty.ts`). Var(b) = σ²H⁻¹HₒH⁻¹ over free intrinsics + board poses, then average over boards when re-projecting, which handles the reference frame shifting between solves. σ per axis from the residuals, as mrcal does. **Done-when met:** on mrcal-generated synthetic data (`web/spike/export_uncertainty_fixture.py`) the worst-direction σ matches `mrcal.projection_uncertainty` to a ratio of 1.0000–1.0001 at every pixel, OPENCV5 and OPENCV8, at 1 m and at infinity. Bootstrap check not done (the exact match made it less urgent).
- [x] Uncertainty map over the image, at infinity and at the boards' median distance; computed with every solve (75 ms OPENCV8, 0.3 s spline). Hover tooltip, log colour scale, threshold contour, and a capture hint from each image ninth's worst cell. Real webcam (OPENCV8): 0.23–0.30 px over most of the image at infinity, 6.6 px in the uncovered top-left corner; the spline: median 0.40 px, 95% within 1 px (vs 99%).
- [ ] Valid-intrinsics region: the contour is drawn; still to do: polygon export (mrcal `valid_intrinsics_region`) and including residuals
- [ ] Calibration comparison (`show-projection-diff` style): split A/B or two sessions; fit the small rotation between them, then map the projection difference
- [ ] HTML certificate (Jinja2 template from `viz/report.py`) as a download
- Done when: uncertainty matches mrcal on the same synthetic data within about 10%

### Phase 4: Capture assistant (mrcal feature 8)
- [x] Live guidance from the current uncertainty map: hints under the video ("put the board in the top-left (up to 3.6 px)", "tilt more" from the solved poses, "bring it closer" from how much of the image the board fills), and an "Aim here" box on the video. The calibration re-solves in the background while capturing.
- [x] Live score of the view in front of the camera (`calib/guidance.ts`, `workers/guide.worker.ts`): its tilt, distance, and how much it would cut the lens uncertainty, from the information it adds with its own pose marginalised out (no re-solve). Predicted vs. re-solved matches to 0.1% (median), Spearman 0.99 over 33 candidate views.
- [x] Auto-capture (on by default): before 5 views, when ≥30% of the board lands on new parts of the image; after, when the view would cut the uncertainty by ≥5%. Only while the board is held still, 1.5 s apart, never while the previous capture is still being detected or solved. Tested in headless Brave with the sample images as a fake camera: 5 coverage captures, then captures of the high-gain views (−10 to −16%), straight-on and far views skipped (−1 to −3%); top-left uncertainty 5.9 → 2.5 px.
- [ ] Data-collection simulator page using the synthetic generator (distance / tilt / frame-count study)

### Phase 5: Robots and multiple cameras
- [ ] Hand-eye (eye-in-hand / eye-to-hand): upload robot poses as CSV/JSON; run the 5 OpenCV solvers, then refine (`robot/handeye.py`, `refinement.py`); 3D frame-graph view
- [ ] Stereo / multi-camera joint solve with triangulation uncertainty
- [ ] Optional: live robot poses via rosbridge (watch out for mixed-content: wss:// needed)

### Phase 6: Extras
- [x] Export `.cameramodel` (mrcal format); converting to OpenCV models still to do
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
Phases 0 and 1 are mostly done (see the Phase 1 status lines). Next steps:
1. Try the capture assistant with a real board (iPad) and the IMX179s: tune MIN_GAIN (5%) and the stillness test on real hand-held video; the guidance score leaves out the board-pose terms of the map's uncertainty, so check the ranking still holds there.
2. Rest of Phase 3: valid-intrinsics region export, calibration comparison (two sessions or A/B split, fit the rotation, map the projection difference), HTML report.
3. Splined model with more data: re-run the comparison once the capture assistant has filled the corners.
4. Checkerboard targets: Pyodide `findChessboardCornersSB` on uploads, or a custom OpenCV.js build.
