"""mrcal's projection uncertainty (mean-pcam) on synthetic data, for the TS tests.

Usage: python web/spike/export_uncertainty_fixture.py web/public/fixtures/mrcal_uncertainty.json  (needs mrcal)

For each case: synthetic chessboard observations through a known lens with
Gaussian noise, solved by mrcal.optimize (no regularisation, no outlier
rejection, flat board), then mrcal.projection_uncertainty on a grid of pixels,
at a finite range and at infinity, with a fixed observed_pixel_uncertainty.
Lengths are written in mm (mrcal works in m here).
"""
import json, sys
import mrcal, numpy as np, numpysane as nps

SIGMA = 0.3
cases = []
rng_seed = 0
for lensmodel, intr, size, nframes, center_z, spread, which in [
    ("LENSMODEL_OPENCV5", [905, 903, 645.5, 478, -0.28, 0.095, 0.0008, -0.0005, -0.013], (1280, 960), 30, 0.6,
     (0.15, 0.1, 0.25), "all-cameras-must-see-full-board"),
    ("LENSMODEL_OPENCV8", [787, 786.3, 991.6, 584.4, 0.633, 0.0584, 2e-5, 8e-5, 4e-4, 0.983, 0.191, 0.0053], (1920, 1080), 40, 0.3,
     (0.3, 0.18, 0.12), "all-cameras-must-see-half-board"),
]:
    np.random.seed(rng_seed); rng_seed += 1
    truth = mrcal.cameramodel(intrinsics=(lensmodel, np.array(intr, float)), imagersize=size)
    W, H, spacing = 9, 6, 0.025
    q, Rt_ref_board = mrcal.synthesize_board_observations(
        [truth], object_width_n=W, object_height_n=H, object_spacing=spacing, calobject_warp=None,
        rt_ref_boardcenter=np.array((0, 0, 0, 0, 0, center_z)),
        rt_ref_boardcenter__noiseradius=np.array((np.pi / 180 * 30, np.pi / 180 * 30, np.pi / 180 * 20, *spread)),
        Nframes=nframes, which=which)
    q = q[:, 0] + np.random.normal(0, SIGMA, q[:, 0].shape)
    obs = nps.glue(q, np.ones(q.shape[:-1] + (1,)), axis=-1)
    obs[np.any(q < 0, axis=-1), 2] = -1.0
    obs[np.any(q >= np.array(size) - 1, axis=-1), 2] = -1.0
    inputs = dict(
        intrinsics=np.array([intr], float), rt_cam_ref=np.zeros((0, 6)),
        rt_ref_frame=mrcal.rt_from_Rt(Rt_ref_board), points=None,
        observations_board=obs,
        indices_frame_camintrinsics_camextrinsics=np.array([(i, 0, -1) for i in range(nframes)], dtype=np.int32),
        observations_point=None, indices_point_camintrinsics_camextrinsics=None,
        lensmodel=lensmodel, imagersizes=np.array([size], dtype=np.int32), calobject_warp=None,
        do_optimize_intrinsics_core=True, do_optimize_intrinsics_distortions=True, do_optimize_extrinsics=False,
        do_optimize_frames=True, do_optimize_calobject_warp=False, calibration_object_spacing=spacing,
        do_apply_outlier_rejection=False, do_apply_regularization=False, verbose=False)
    stats = mrcal.optimize(**inputs)
    model = mrcal.cameramodel(optimization_inputs=inputs, icam_intrinsics=0)
    gx, gy = np.meshgrid(np.linspace(40, size[0] - 40, 12), np.linspace(40, size[1] - 40, 7))
    qs = nps.glue(gx[..., None], gy[..., None], axis=-1).reshape(-1, 2)
    v = mrcal.unproject(qs, *model.intrinsics(), normalize=True)
    out = {"lensmodel": lensmodel, "imageSize": size, "sigma": SIGMA, "truth": intr,
           "mrcal_intrinsics": model.intrinsics()[1].tolist(), "mrcal_rms": float(stats["rms_reproj_error__pixels"]),
           "views": [], "pixels": qs.tolist(), "range_mm": 1000.0, "uncertainty": {}}
    for i in range(nframes):
        obj, img = [], []
        for r in range(H):
            for c in range(W):
                if obs[i, r, c, 2] < 0:
                    continue
                obj += [c * spacing * 1000, r * spacing * 1000, 0.0]
                img += q[i, r, c].tolist()
        out["views"].append({"obj": obj, "img": img})
    for key, atinf in (("infinity", True), ("range", False)):
        cov = mrcal.projection_uncertainty(v * 1.0, model=model, atinfinity=atinf, what="covariance",
                                           observed_pixel_uncertainty=SIGMA)
        # NaN where mrcal cannot unproject; JSON has no NaN, so null
        out["uncertainty"][key] = [[None if not np.isfinite(x) else float(x) for x in row] for row in cov.reshape(-1, 4)]
    cases.append(out)
    print(lensmodel, "rms", round(out["mrcal_rms"], 4), "worst stdev range:",
          np.round(np.nanmin(mrcal.worst_direction_stdev(np.array(out["uncertainty"]["infinity"], float).reshape(-1, 2, 2))), 4),
          np.round(np.nanmax(mrcal.worst_direction_stdev(np.array(out["uncertainty"]["infinity"], float).reshape(-1, 2, 2))), 4))
json.dump({"mrcal": "2.5.2", "method": "mean-pcam", "cases": cases}, open(sys.argv[1], "w"), allow_nan=False)
