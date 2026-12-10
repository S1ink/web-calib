"""Export calibration fixtures (observations + native OpenCV results) for the TS solver tests.

Two datasets:
  mrcal_default  MRCalibration's default synthetic dataset (training split), mild distortion
  wide           a harder wide-angle set: strong rational distortion, 0.2 px noise, steep tilts

For each, runs cv2.calibrateCamera for OPENCV5 and OPENCV8 twice: with OpenCV's
default stopping criteria (what MRCalibration uses) and with tight criteria
(converged), so the TS solver can be checked against the actual minimum.

Usage (native, with mrcalibration + opencv-contrib 4.11 installed):
  python export_fixture.py <mrcalibration default.yaml> <out_dir>
"""

import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np

DEFAULT_CRITERIA = (cv2.TERM_CRITERIA_COUNT + cv2.TERM_CRITERIA_EPS, 30, np.finfo(float).eps)
TIGHT_CRITERIA = (cv2.TERM_CRITERIA_COUNT + cv2.TERM_CRITERIA_EPS, 2000, 1e-15)


def initial_k(w, h):
    f = 0.8 * w
    return np.array([[f, 0, w / 2], [0, f, h / 2], [0, 0, 1.0]])


def calibrate(obj, img, size, model, criteria):
    n = 8 if model == "opencv8" else 5
    flags = cv2.CALIB_USE_INTRINSIC_GUESS | (cv2.CALIB_RATIONAL_MODEL if model == "opencv8" else 0)
    obj32 = [o.astype(np.float32) for o in obj]
    img32 = [i.astype(np.float32) for i in img]
    t0 = time.perf_counter()
    rms, K, dist, rvecs, tvecs = cv2.calibrateCamera(
        obj32, img32, size, initial_k(*size), np.zeros(n), flags=flags, criteria=criteria
    )
    elapsed = time.perf_counter() - t0
    per_view = []
    for o, i, r, t in zip(obj, img, rvecs, tvecs):
        p, _ = cv2.projectPoints(o, r, t, K, dist)
        e = np.linalg.norm(i - p.reshape(-1, 2), axis=1)
        per_view.append(float(np.sqrt(np.mean(e**2))))
    return {
        "K": K.tolist(),
        "dist": dist.ravel()[: (8 if model == "opencv8" else 5)].tolist(),
        "rms": float(rms),
        "per_view_rms": per_view,
        "rvecs": [r.ravel().tolist() for r in rvecs],
        "tvecs": [t.ravel().tolist() for t in tvecs],
        "time_s": elapsed,
    }


def results(obj, img, size):
    out = {}
    for model in ("opencv5", "opencv8"):
        out[model] = {
            "default": calibrate(obj, img, size, model, DEFAULT_CRITERIA),
            "tight": calibrate(obj, img, size, model, TIGHT_CRITERIA),
        }
    return out


def mrcal_default(config_path):
    from mrcalibration import MRCalibration

    calibration = MRCalibration(config_path)
    ds = calibration._load_dataset()
    views = [ds.observations[i] for i in ds.split.train]
    obj = [np.asarray(v.object_points, float) for v in views]
    img = [np.asarray(v.image_points, float) for v in views]
    return {
        "name": "mrcal_default",
        "description": "MRCalibration default synthetic dataset, training split (9x6 checkerboard, 0.01 px noise)",
        "image_size": list(ds.image_size),
        "truth": {"K": ds.camera_matrix.tolist(), "dist": ds.distortion.tolist()},
        "obj": obj,
        "img": img,
    }


def wide(seed=7):
    rng = np.random.default_rng(seed)
    w, h = 1280, 960
    K = np.array([[560.0, 0, 652.0], [0, 558.0, 471.0], [0, 0, 1]])
    dist = np.array([0.42, -0.08, 0.0006, -0.0004, 0.003, 0.78, 0.02, 0.012])
    xs, ys = np.meshgrid(np.arange(11) * 0.03, np.arange(8) * 0.03)
    board = np.column_stack([xs.ravel() - xs.mean(), ys.ravel() - ys.mean(), np.zeros(xs.size)])
    obj, img = [], []
    while len(obj) < 40:
        # Aim the board centre at a random pixel, at a random range and tilt.
        target = np.array([rng.uniform(0.1, 0.9) * w, rng.uniform(0.1, 0.9) * h])
        ray = np.linalg.solve(K, np.array([*target, 1.0]))
        ray /= np.linalg.norm(ray)
        t = ray * rng.uniform(0.25, 0.6)
        tilt = np.deg2rad(rng.uniform(0, 60))
        axis = rng.normal(size=3)
        axis[2] = 0
        axis /= np.linalg.norm(axis)
        R_tilt, _ = cv2.Rodrigues(axis * tilt)
        R_roll, _ = cv2.Rodrigues(np.array([0, 0, rng.uniform(-np.pi, np.pi)]))
        R = R_tilt @ R_roll
        pc = board @ R.T + t
        if np.any(pc[:, 2] < 0.05):
            continue
        rvec, _ = cv2.Rodrigues(R)
        p, _ = cv2.projectPoints(board, rvec, t, K, dist)
        p = p.reshape(-1, 2)
        # Keep views that are fully in frame and where the rational model is
        # still monotonic (no fold-over): reject if any point lands far outside.
        if p.min() < 5 or p[:, 0].max() > w - 5 or p[:, 1].max() > h - 5:
            continue
        obj.append(board.copy())
        img.append(p + rng.normal(0, 0.2, p.shape))
    return {
        "name": "wide",
        "description": "Wide-angle synthetic set: strong rational distortion, 11x8 board, 40 views, 0.2 px noise",
        "image_size": [w, h],
        "truth": {"K": K.tolist(), "dist": dist.tolist()},
        "obj": obj,
        "img": img,
    }


def main():
    out_dir = Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)
    for ds in (mrcal_default(sys.argv[1]), wide()):
        size = tuple(ds["image_size"])
        ds["opencv"] = results(ds["obj"], ds["img"], size)
        ds["opencv_version"] = cv2.__version__
        ds["obj"] = [o.tolist() for o in ds["obj"]]
        ds["img"] = [i.tolist() for i in ds["img"]]
        path = out_dir / f"{ds['name']}.json"
        path.write_text(json.dumps(ds))
        summary = {m: {k: (round(v["rms"], 6), round(v["time_s"], 2)) for k, v in r.items()} for m, r in ds["opencv"].items()}
        print(path, f"{path.stat().st_size / 1e3:.0f} kB", summary)


if __name__ == "__main__":
    main()
