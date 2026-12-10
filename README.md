# Camera calibration in the browser

A static web app that takes you from printing a calibration target to a calibration you can export, with everything running in the browser: images never leave your computer.

1. **Target:** generate a ChArUco board as a true-scale vector PDF (with a 100 mm check ruler) or SVG, or **show it on an iPad or monitor**: the board is drawn in whole device pixels from a link opened on the display, and its size in mm comes from the pixel pitch.
2. **Capture:** upload photos, use a webcam (live corner overlay, space to capture; hands-free: focus and exposure remembered per camera, the lens swept and locked by itself on the first steady board, "too close / too far" hints, a beep per capture; a live focus readout keeps blurred views out), or try the bundled sample images. ChArUco detection runs in OpenCV.js in a worker. A coverage map shows which parts of the image still need corners.
3. **Calibrate:** OPENCV4/5/8 and mrcal's splined stereographic lens models, solved by a TypeScript block-sparse Levenberg–Marquardt solver (tens of milliseconds). Rejects outlier corners (kσ, per frame) and shows which. Compares the lens models on held-out frames (cross-validation) and recommends the simplest one that predicts as well as the best. Maps the projection uncertainty over the image (mrcal's method, matched to mrcal exactly) and says where to capture more. While capturing from a webcam it plans the next board pose (where, how big, how tilted) and draws it over the video as an outline to match, scores the view in front of the camera, and captures useful views automatically; a large view fills the window. Shows parameter uncertainties, residuals, per-frame RMS (click a bar to exclude a frame), coverage, a before/after undistortion slider, and live undistortion of the webcam feed (WebGL).
4. **Export:** OpenCV `FileStorage` YAML, JSON, ROS `camera_info` YAML, and mrcal `.cameramodel`.

The plan, phases and design decisions are in [CALIBRATION_WEB_PLAN.md](CALIBRATION_WEB_PLAN.md). The findings behind them are in [docs/phase0-findings.md](docs/phase0-findings.md) (Pyodide and OpenCV.js feasibility) and [docs/ts-solver.md](docs/ts-solver.md) (the solver and its comparison with OpenCV).

## Running it

```bash
cd web
npm install
npm run dev        # downloads OpenCV.js 4.12.0 into public/vendor/ on first run (checksummed)
npm test           # solver vs cv2 fixtures, target geometry, PDF, exports
npm run check      # svelte-check + tsc
npm run build      # static site in web/dist/
```

`.github/workflows/deploy.yml` builds, tests and publishes `web/dist` to GitHub Pages on every push to `main`. One-time setup: in the repository settings, set Pages → Source to "GitHub Actions". The build uses relative paths, so it works under `https://<user>.github.io/<repo>/`.

## Using an iPad or monitor as the target

Choose "Show on a screen" on the Target step, pick the iPad model (or enter a monitor's resolution and pixel pitch), and open the link on that display. To reach the dev server from an iPad, run `npm run dev:lan` and open the app on your computer at the network address Vite prints; the link then works on the iPad. For a second monitor on the same computer, open the link in a window there and press Full screen.

The physical scale does not change the lens calibration: focal length, principal point and distortion are the same at any target scale. The pixel pitch only sets the units of the board poses.

## Checking a session against native OpenCV

"Download session" (Capture or Calibrate step) saves the images, the browser's detections and the result as a ZIP. Then:

```bash
python scripts/check_native.py calibration_session.zip
```

It re-detects the corners with native OpenCV, re-solves with `cv2.calibrateCamera` on the browser's own detections, and reports the differences. On the sample set: detections agree within 0.0001 px, and the solves within 5e-7 px.

## Layout

| Path | What |
|---|---|
| `web/src/calib/` | Solver: lens models with analytic Jacobians, initialisation, LM with Schur complement, covariance |
| `web/src/lib/` | Target geometry, PDF/SVG writer, vision-worker client, frame handling, exports, undistortion |
| `web/src/workers/` | `vision.worker.ts` (OpenCV.js: detection, board layout) and `calibrate.worker.ts` (solver) |
| `web/src/components/` | The four steps and their charts |
| `web/public/demo/` | 24 synthetic sample photos through a known lens (`truth.json`), from `scripts/render_demo_images.py` |
| `web/public/fixtures/` | Solver test fixtures with native `cv2.calibrateCamera` results, from `web/spike/export_fixture.py` |
| `web/spike.html`, `web/src/spike/`, `web/spike/` | Phase 0 feasibility spike (Pyodide + MRCalibration, OpenCV.js probe, solver benchmark) |
| `scripts/` | Native OpenCV session check, demo image renderer, MRCalibration wheel build (for the spike) |

## Credits

Based on [MRCalibration](https://github.com/gitbharrat/MRCalibration) (MIT) and the ideas in [mrcal](https://mrcal.secretsauce.net/) (Apache-2.0). Detection uses the official [OpenCV.js](https://docs.opencv.org/4.12.0/opencv.js) build (Apache-2.0).
