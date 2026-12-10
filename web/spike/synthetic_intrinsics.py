"""Phase 0 spike: run MRCalibration's synthetic intrinsics pipeline and dump numbers.

Runs unchanged under native CPython and under Pyodide, so the two outputs can be
diffed. Prints one JSON object on stdout (the last line) and returns it from
``run()``.

Usage (native):  python synthetic_intrinsics.py path/to/default.yaml
"""

import json
import sys
import time

import numpy as np


def _arr(value):
    return np.asarray(value, dtype=float).ravel().tolist()


def run(config_path: str) -> dict:
    timings = {}
    t0 = time.perf_counter()
    import cv2
    from mrcalibration import MRCalibration
    from mrcalibration.camera.opencv_backend import calibrate_opencv

    timings["import_s"] = time.perf_counter() - t0

    calibration = MRCalibration(config_path)

    # Single OPENCV8 solve on the training split: the core "solve time" number.
    t0 = time.perf_counter()
    dataset = calibration._load_dataset()
    timings["synthetic_dataset_s"] = time.perf_counter() - t0

    t0 = time.perf_counter()
    single = calibrate_opencv(
        dataset.observations, dataset.split.train, dataset.image_size, "opencv8"
    )
    timings["single_opencv8_solve_s"] = time.perf_counter() - t0

    # Full intrinsic stage: model selection (2 models x fit + cross-validation)
    # plus bootstrap projection uncertainty.
    t0 = time.perf_counter()
    model = calibration.calibrate_intrinsics()
    timings["calibrate_intrinsics_s"] = time.perf_counter() - t0
    intr = calibration.intrinsic_results

    result = {
        "platform": sys.platform,
        "python": sys.version.split()[0],
        "cv2": cv2.__version__,
        "numpy": np.__version__,
        "observations": len(dataset.observations),
        "train_frames": len(dataset.split.train),
        "single_opencv8": {
            "K": _arr(single.camera_matrix),
            "dist": _arr(single.distortion),
            "rms_px": float(single.rms_px),
        },
        "selected": {
            "lens_model": model.lens_model,
            "K": _arr(model.camera_matrix),
            "dist": _arr(model.distortion),
            "rms_px": float(model.rms_px),
            "per_view_rms_px": _arr(model.per_view_rms_px),
        },
        "truth": {
            "K": _arr(dataset.camera_matrix),
            "dist": _arr(dataset.distortion),
        },
        "model_difference": {
            "median_px": float(intr.model_difference.median_px),
            "p95_px": float(intr.model_difference.p95_px),
        },
        "uncertainty": {
            "median_px": float(intr.uncertainty.median_px),
            "p95_px": float(intr.uncertainty.p95_px),
            "by_distance_px": _arr(intr.uncertainty.uncertainty_by_distance_px),
        },
        "model_score": float(intr.model_score.score),
        "timings": timings,
    }
    return result


if __name__ == "__main__":
    print(json.dumps(run(sys.argv[1])))
