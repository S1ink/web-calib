"""Projections and gradients from mrcal's splined stereographic model, for the TS tests.

Usage: python web/spike/export_spline_fixture.py web/public/fixtures/mrcal_spline.json  (needs mrcal)
"""
import json, sys
import mrcal, numpy as np

rng = np.random.default_rng(3)
cases = []
for nx, ny, fov in [(8, 6, 100), (16, 12, 140)]:
    model = f"LENSMODEL_SPLINED_STEREOGRAPHIC_order=3_Nx={nx}_Ny={ny}_fov_x_deg={fov}"
    intr = np.r_[700.0, 690.0, 640.0, 470.0, rng.normal(0, 0.03, 2 * nx * ny)]
    # in front of the camera, from near the axis to beyond the spline domain
    v = np.c_[rng.uniform(-1.6, 1.6, (25, 2)), rng.uniform(0.5, 2.0, 25)]
    q, dq_dv, dq_di = mrcal.project(v, model, intr, get_gradients=True)
    cases.append({"lensmodel": model, "intrinsics": intr.tolist(), "points": v.tolist(), "pixels": q.tolist(),
                  "dq_dp": dq_dv.tolist(), "dq_dintrinsics": dq_di.tolist()})
json.dump({"mrcal_version": getattr(mrcal, "__version__", "2.5.2"), "cases": cases}, open(sys.argv[1], "w"))
