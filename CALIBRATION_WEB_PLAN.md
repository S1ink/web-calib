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
- [x] **Target poses (ghost board):** a planner (`planTargets` in `calib/guidance.ts`) tries boards of 3 sizes (25/40/60% of the image width), 9 tilts and 9 placements (pushed into each corner, to each edge, centre), keeps those fully in view, and ranks them by how much they would cut the lens uncertainty, with a bonus for landing on parts of the image no capture has reached. The best is drawn over the video as a ghost outline (curved by the lens), its far edge thick, with a plain-words instruction ("top-right, about 60% of the width, ~31 cm away, tilted 35° with its right edge farther away"); "Other target" (N) steps through the next best. Works from the first frame: before a calibration it plans with a rough default lens and a weak prior.
- [x] **Live score:** the view in front of the camera gets its tilt, distance, uncertainty cut (information it adds with its pose marginalised out, no re-solve: predicted vs. re-solved 0.1% median, Spearman 0.99) and how close it is to the target outline. Views whose corners span fewer than 3 rows or columns are not scored (a line of corners leaves the tilt undetermined; that was the "tilt 90°" readout).
- [x] **Auto-capture:** when the board is on the target, or anywhere it would help at least half as much as the best target; held reasonably still (median corner speed < 2.5% of the image width per second, was ~1 px per detection: far too strict by hand); not the same pose twice; not while the previous capture is detected or solved. Live detection runs on frames ≤1600 px wide (captures at full resolution).
- [x] **Validated by simulation** (`calib/guidance.test.ts`, IMX179-like lens, 15 views, 3 seeds): max projection error vs. truth 0.2–0.7 px following the planner (with ±5° / ±3% matching error), 1.2–1.8 px with random large boards, 1.9–11 px with small far boards like the user's first guided session (2–11% of the image at 0.4–1 m: OPENCV8 vs. spline disagreed by 4–8 px after the best rotation).
- [x] Large view (camera fills the window, Esc to leave) and a coverage overlay (captured corners, unreached areas shaded). Calibrate step warns when the median view covers <12% of the image.
- [x] Corners near the image edges: ChArUco corners now need one detected neighbouring marker instead of two, and missed markers are refined from the board layout: +36% corners near the edges on real webcam frames, same positions for the rest, extra ones 0.26 px median reprojection. Corners whose both neighbouring markers are cut off by the image edge are still lost (a ChArUco limit).
- [x] **Focus (second guided session, 2026-12-10: RMS 5.7 px).** Cause: the IMX179 lens sat at focus_absolute 0 (far), boards 1.7–4.8 px blurred. Now: (1) every detection measures the board's blur (Gaussian σ from edge contrast over the p99.5 gradient, `lib/subpix.ts`; sharp sessions read 1.0–1.6 px); (2) live, a "Focus: sharp/soft/out of focus" readout, and no auto-capture above 2.5 px; frames above 2.5 px are left out of the solve (can be put back); (3) on soft boards (>1.6 px) corners are refined again with `cornerSubPix` (ported, matches OpenCV to 0.000 px) with a window sized to the blur: on that session 5.3 → 1.8 px RMS. Not on sharp boards: it made the synthetic sample worse (0.24 → 0.34 px). The `minMarkers = 1` change had let blurred single-marker corners through; that is what the blur gate is for. (4) Focus and exposure controls under the video (Chrome/Brave expose `focusDistance` 0–255 = V4L2 focus_absolute, `exposureTime` in 100 µs), a "Focus on board" sweep (coarse 13 steps then fine, sharpest blur wins, ~12 s), the lens position and exposure saved with the frames and restored when the camera is reopened (also in live undistortion), and a warning when the lens has moved since the frames were captured. (5) A camera that never delivers frames (a hung IMX179 on the hub) times out after 10 s with "unplug it and plug it back in"; the last working camera is remembered.
- [x] **Hands-free capture** (third guided session: both hands hold the board, so nothing after "Start camera" may need a click; that session was captured with autofocus on because locking needed clicks). Focus and exposure saved per camera (localStorage) and applied at start (the session's own lens position wins when it has frames). With no saved focus: continuous autofocus for the preview, no capture, and the lens is swept and locked by itself the first time the board is held still at 28–55% of the width (sweep 11 coarse + 6 fine steps, ~5 s; tried again every 3 s if it saw no board). The board distance at the lock is kept: a blurred view says "too close / too far for the focus (sharp at about N cm)", the blurred distances seen on each side drop planner targets outside the sharp range, and "no board" says where the lens is focused. A target not reached in 30 s gives way to the next. Beep on capture, rising double beep on focus lock (Sound checkbox). Tested with an in-page stand-in camera whose blur follows the lens position: locked at 111 for a true best of 112; restart reapplied 111 without a sweep; after a blurred view at 32 cm the 34 cm target was replaced by 53 cm ones.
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
1. Hands-free guided session on the IMX179 (focus locks by itself on the first steady middle-sized board): does a 60%-width board stay sharp (blur < 2 px) across the poses? If not, cap the planner's sizes to the depth of field. Tune MATCH (6% of the diagonal) and STILL (2.5% of the width per second) on real hand-held video. A spare monitor may be sharper and larger than the iPad.
2. Rest of Phase 3: valid-intrinsics region export, calibration comparison (two sessions or A/B split, fit the rotation, map the projection difference), HTML report.
3. Splined model with more data: re-run the comparison once the capture assistant has filled the corners.
4. Checkerboard targets: Pyodide `findChessboardCornersSB` on uploads, or a custom OpenCV.js build.
