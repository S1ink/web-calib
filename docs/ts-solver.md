# TypeScript calibration solver

*Written 2026-12-09. Code: `web/src/calib/`. Tests: `web/src/calib/calib.test.ts` (`npm test` in `web/`).*

Phase 0 found that `cv2.calibrateCamera` takes 37 s per OPENCV8 solve in Pyodide, too slow for an interactive page. This is the replacement: a block-sparse Levenberg–Marquardt solver in plain TypeScript. It is about **175× faster than Pyodide in the browser and 4–500× faster than native OpenCV**, and it reaches the same minimum.

## Design

| File | What |
|---|---|
| `solver.ts` | `calibrate(views, options)`: joint intrinsics + per-view pose LM with a Schur complement, staged starts, and intrinsics covariance |
| `lensmodels.ts` | `LensModel` interface (pixel, d pixel/d point, d pixel/d intrinsics); `OpenCVModel` for OPENCV4/5/8 with analytic Jacobians |
| `init.ts` | Normalised-DLT homographies, focal length from homographies (OpenCV's `initIntrinsicParams2D` approach), pose from homography |
| `rotation.ts`, `linalg.ts` | Rodrigues / log map; Cholesky, Jacobi eigen, 3×3 helpers |
| `fixtures.ts` | Fixture format and projection-difference helpers |

- **Block structure.** Each view's 6 pose parameters are eliminated with the Schur complement, leaving a dense solve only over the intrinsics (9–12 parameters). An iteration costs O(views · 6³), compared with OpenCV's dense solve over 6·views + intrinsics parameters.
- **Poses** update multiplicatively, `R ← exp([ω]×) R`, so there are no rotation-vector singularities.
- **Damping:** Marquardt (λ·diag) with Nielsen's λ update. The solver stops when an accepted step lowers the cost by less than 1e-14 relative, or when λ grows past 1e16.
- **Staged solving.** From a cold start, the solver first fits a pinhole model, then OPENCV5, then the full model. Without this, OPENCV8 on the wide-angle set falls into a local minimum at 2.78 px RMS instead of 0.27 px. Each `LensModel` declares its own stages, and the splined model will use the same hook.
- **Covariance.** At the solution, the Schur complement S is the intrinsics block of the information matrix. `σ̂² S⁻¹` (σ̂² = residual sum of squares / degrees of freedom) is returned as `covariance` and `paramStd`. This is the starting point for Phase 3's projection uncertainty.
- **Fixed parameters** are supported (`fixed: [indices]`).

## Results against `cv2.calibrateCamera` (OpenCV 4.11, native)

Fixtures come from `web/spike/export_fixture.py` and live in `web/public/fixtures/`:
- `mrcal_default`: MRCalibration's default synthetic set, 70 views, 3780 points, 0.01 px noise, mild distortion.
- `wide`: a wide-angle set with strong rational distortion, 40 views, 3520 points, 0.2 px noise.

OpenCV was run with its default stopping rule (30 iterations, which MRCalibration uses) and with a tight one (up to 2000 iterations). The TS solver gets the same float32-rounded points that OpenCV sees.

| Dataset | Model | TS (browser) | TS RMS | cv2 converged RMS | cv2 default RMS | cv2 native time (default / converged) | Max projection diff vs cv2 converged |
|---|---|---|---|---|---|---|---|
| mrcal_default | OPENCV5 | 59 ms | 0.0137517 | 0.0137517 | 0.0137517 | 0.97 s / 0.94 s | 5.6e-12 px |
| mrcal_default | OPENCV8 | 212 ms | **0.0137448** | 0.0137516 | 0.0137517 | 2.09 s / 107.6 s | 1.3e-2 px ¹ |
| wide | OPENCV5 | 151 ms | 0.8699071 | 0.8699071 | 0.8699116 | 0.58 s / 1.26 s | 1.0e-5 px |
| wide | OPENCV8 | 202 ms | 0.2746155 | 0.2746155 | **2.1380541** ² | 1.48 s / 2.05 s | 5.7e-10 px |

¹ **OPENCV8 on a mild lens is unidentifiable.** The cost has a long, flat valley where the numerator and denominator of the rational term cancel (the fit has k1 ≈ k4 ≈ −9, against true values of −0.08 and 0). Neither solver reaches a unique minimum. The TS solver ends lower than cv2, which was still moving after 2000 iterations and 107 s. The two models' projections agree within the 0.01 px noise. `paramStd` is NaN here, which honestly reports that the parameters cannot be identified.

² **OpenCV's default stopping rule fails on the wide-angle set.** After 30 iterations it returns 2.14 px RMS, against a minimum of 0.27 px. MRCalibration calls `calibrateCamera` with these defaults, so its OPENCV8 results on wide lenses can be far from converged.

**Covariance check:** on `wide` with OPENCV8 (the true model), the fitted intrinsics are within 0.1–1.8σ of the ground truth. These z-scores look like draws from a standard normal, so the uncertainties are about the right size.

## Not done yet
- Fisheye models and the splined stereographic model (Phase 2). They plug in through `LensModel`; the spline will want a sparse intrinsics Jacobian.
- Board-warp parameters in the joint solve (Phase 2).
- ~~Outlier rejection inside the solve (Phase 2).~~ Done: `outlierSigma` option, per-view kσ thresholds (see the plan's Phase 2 notes).
- Regularisation for degenerate models (the OPENCV8 valley above). mrcal regularises its distortion terms lightly.
- Projection uncertainty over the image from the covariance (Phase 3).
