"""Check a browser calibration session against native OpenCV.

Takes the "Download session" ZIP (or an unzipped folder) from the web app and:
  1. re-detects the ChArUco corners with native OpenCV and compares them with
     the browser's detections (OpenCV.js);
  2. runs cv2.calibrateCamera on the browser's own detections, with the same
     lens model, and compares the result with the browser's solver;
  3. runs cv2.calibrateCamera on the native detections (fully independent).

Models are compared by their projections over the pixels where corners were
seen, not by raw coefficients (OPENCV8's can differ while projecting the same).

Usage: python scripts/check_native.py calibration_session.zip
Needs numpy and opencv-contrib-python(-headless) >= 4.10.
"""

import json
import sys
import zipfile
from pathlib import Path

import cv2
import numpy as np

TIGHT = (cv2.TERM_CRITERIA_COUNT + cv2.TERM_CRITERIA_EPS, 2000, 1e-15)
FLAGS = {
    "opencv4": cv2.CALIB_FIX_K3,
    "opencv5": 0,
    "opencv8": cv2.CALIB_RATIONAL_MODEL,
}
N_DIST = {"opencv4": 4, "opencv5": 5, "opencv8": 8}


def open_session(path):
    p = Path(path)
    if p.is_dir():
        return json.loads((p / "session.json").read_text()), lambda name: (p / name).read_bytes()
    z = zipfile.ZipFile(p)
    return json.loads(z.read("session.json")), z.read


def board_for(target):
    dictionary = cv2.aruco.getPredefinedDictionary(getattr(cv2.aruco, target["dictionary"]))
    return cv2.aruco.CharucoBoard(
        (target["squaresX"], target["squaresY"]), float(target["squareMm"]), float(target["markerMm"]), dictionary
    )


def calibrate(obj, img, size, model, init_params=None):
    n = N_DIST[model]
    if init_params is None:
        f = 0.8 * size[0]
        K = np.array([[f, 0, size[0] / 2], [0, f, size[1] / 2], [0, 0, 1.0]])
        d = np.zeros(max(n, 5))
    else:
        fx, fy, cx, cy = init_params[:4]
        K = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1.0]])
        d = np.zeros(max(n, 5))
        d[:n] = init_params[4:]
    flags = FLAGS[model] | cv2.CALIB_USE_INTRINSIC_GUESS
    rms, K, d, _, _ = cv2.calibrateCamera(obj, img, size, K, d, flags=flags, criteria=TIGHT)
    return rms, np.array([K[0, 0], K[1, 1], K[0, 2], K[1, 2], *d.ravel()[:n]])


def to_cv(params):
    fx, fy, cx, cy = params[:4]
    return np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1.0]]), np.asarray(params[4:], float)


def projection_diff(a, b, pixels):
    """Pixel distance between models a and b over the rays a assigns to `pixels`."""
    Ka, da = to_cv(a)
    Kb, db = to_cv(b)
    crit = (cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 100, 1e-12)
    rays = cv2.undistortPointsIter(pixels.reshape(-1, 1, 2), Ka, da, None, None, crit).reshape(-1, 2)
    pts = np.hstack([rays, np.ones((len(rays), 1))])
    pa, _ = cv2.projectPoints(pts, np.zeros(3), np.zeros(3), Ka, da)
    pb, _ = cv2.projectPoints(pts, np.zeros(3), np.zeros(3), Kb, db)
    d = np.linalg.norm(pa - pb, axis=-1).ravel()
    return float(np.median(d)), float(d.max())


def fmt_params(names, *cols):
    rows = []
    for i, n in enumerate(names):
        rows.append(f"  {n:>3} " + " ".join(f"{c[i]:>16.8g}" for c in cols))
    return "\n".join(rows)


def main():
    session, read = open_session(sys.argv[1])
    target = session["target"]
    board = board_for(target)
    corners_3d = board.getChessboardCorners()
    detector = cv2.aruco.CharucoDetector(board)
    result = session.get("result")
    print(f"OpenCV {cv2.__version__}; target {target}")

    # 1. Detection
    obj_b, img_b, obj_n, img_n, used, diffs = [], [], [], [], [], []
    count_b = count_n = 0
    use = set(result["frameFiles"]) if result else None
    for fr in session["frames"]:
        if fr["status"] != "ok":
            continue
        img = cv2.imdecode(np.frombuffer(read(fr["file"]), np.uint8), cv2.IMREAD_GRAYSCALE)
        size = (img.shape[1], img.shape[0])
        c, ids, _, _ = detector.detectBoard(img)
        ids_n = np.zeros(0, int) if ids is None else ids.ravel()
        cn = np.zeros((0, 2)) if c is None else c.reshape(-1, 2).astype(float)
        ids_b = np.array(fr["ids"], int)
        cb = np.array(fr["corners"], float).reshape(-1, 2)
        count_b += len(ids_b)
        count_n += len(ids_n)
        common = {i: k for k, i in enumerate(ids_n)}
        for k, i in enumerate(ids_b):
            if i in common:
                diffs.append(np.linalg.norm(cb[k] - cn[common[i]]))
        if (use is None and fr["included"]) or (use is not None and fr["file"] in use):
            used.append(fr["file"])
            obj_b.append(corners_3d[ids_b].astype(np.float32))
            img_b.append(cb.astype(np.float32))
            if len(ids_n) >= 6:
                obj_n.append(corners_3d[ids_n].astype(np.float32))
                img_n.append(cn.astype(np.float32))
    diffs = np.array(diffs)
    print(f"\n1. Detection: browser {count_b} corners, native {count_n}; on common corners the position difference is "
          f"median {np.median(diffs):.4f} px, max {diffs.max():.4f} px")

    if not result:
        print("\nNo calibration result in the session; detection check only.")
        return
    model = result["model"]
    size = tuple(result["imageSize"])
    browser = np.array(result["params"])
    names = result["paramNames"]
    pixels = np.concatenate(img_b).astype(np.float64)

    # 2. Same detections, native solver
    rms2, native2 = calibrate(obj_b, img_b, size, model)
    note = ""
    if rms2 > result["rms"] * 1.001:
        rms2b, native2b = calibrate(obj_b, img_b, size, model, browser)
        if rms2b < rms2:
            note = f" (from the default start cv2 stopped at {rms2:.5f} px; restarted from the browser's estimate)"
            rms2, native2 = rms2b, native2b
    med2, max2 = projection_diff(browser, native2, pixels)
    print(f"\n2. Browser detections, {model.upper()}, {len(used)} frames: browser RMS {result['rms']:.6f} px, "
          f"cv2.calibrateCamera RMS {rms2:.6f} px{note}")
    print(f"   projection difference over observed pixels: median {med2:.2e} px, max {max2:.2e} px")
    print("         browser       cv2 (same points)")
    print(fmt_params(names, browser, native2))

    # 3. Native detections, native solver
    rms3, native3 = calibrate(obj_n, img_n, size, model, browser)
    med3, max3 = projection_diff(browser, native3, pixels)
    print(f"\n3. Native detections and solver: RMS {rms3:.6f} px; projection difference from the browser result: "
          f"median {med3:.3f} px, max {max3:.3f} px")
    print(fmt_params(names, native3))

    verdict = "MATCH" if max2 < 0.01 else "DIFFERENT"
    print(f"\nSolver check: {verdict} (same points, max projection difference {max2:.2e} px; threshold 0.01 px)")


if __name__ == "__main__":
    main()
