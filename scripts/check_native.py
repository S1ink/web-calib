"""Check a browser calibration session against native OpenCV.

Takes the "Download session" ZIP (or an unzipped folder) from the web app and:
  1. re-detects the ChArUco corners with native OpenCV and compares them with
     the browser's detections (OpenCV.js);
  2. runs cv2.calibrateCamera on the browser's own detections, with the same
     lens model and the same corners (outliers the browser rejected are left
     out), and compares the result with the browser's solver;
  3. runs cv2.calibrateCamera on the native detections, with the same k-sigma
     outlier rejection as the browser (fully independent).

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
    rms, K, d, rvecs, tvecs = cv2.calibrateCamera(obj, img, size, K, d, flags=flags, criteria=TIGHT)
    return rms, np.array([K[0, 0], K[1, 1], K[0, 2], K[1, 2], *d.ravel()[:n]]), rvecs, tvecs


def robust_sigma(norms, min_points=1):
    """Per-axis sigma from residual magnitudes: Rayleigh median = sigma * sqrt(2 ln 2)."""
    return np.median(norms) / np.sqrt(2 * np.log(2)) if len(norms) >= min_points else 0.0


def calibrate_robust(obj, img, size, model, k, init_params=None, min_view=6, min_view_sigma=12):
    """calibrate() with the browser's rejection, re-solving until the inliers stop changing.

    A corner is dropped when its residual exceeds k * max(sigma, sigma of its view),
    sigmas taken over the current inliers (the view's own only if it has >= 12).
    Returns rms, params, per-view inlier masks, threshold (px).
    """
    masks = [np.ones(len(o), bool) for o in obj]
    params, threshold = init_params, 0.0
    for _ in range(11):
        keep = [j for j, m in enumerate(masks) if m.sum() >= min_view]
        rms, params, rvecs, tvecs = calibrate(
            [obj[j][masks[j]] for j in keep], [img[j][masks[j]] for j in keep], size, model, params
        )
        if not k:
            break
        K, d = to_cv(params)
        norms = {}
        for i, j in enumerate(keep):
            proj, _ = cv2.projectPoints(obj[j].astype(np.float64), rvecs[i], tvecs[i], K, d)
            norms[j] = np.linalg.norm(img[j] - proj.reshape(-1, 2), axis=1)
        sigma = robust_sigma(np.concatenate([norms[j][masks[j]] for j in keep]))
        threshold = k * sigma
        new = []
        for j in range(len(obj)):
            if j in norms:
                m = norms[j] <= k * max(sigma, robust_sigma(norms[j][masks[j]], min_view_sigma))
            else:
                m = np.zeros(len(obj[j]), bool)
            new.append(m if m.sum() >= min_view else np.zeros(len(obj[j]), bool))
        if all((a == b).all() for a, b in zip(new, masks)):
            break
        masks = new
    return rms, params, masks, threshold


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
    inlier_of = (
        {f: np.array(m, bool) for f, m in zip(result["frameFiles"], result.get("inliers") or [])} if result else {}
    )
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
            keep = inlier_of.get(fr["file"], np.ones(len(ids_b), bool))
            if keep.sum() >= 6:
                obj_b.append(corners_3d[ids_b[keep]].astype(np.float32))
                img_b.append(cb[keep].astype(np.float32))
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
    if model not in FLAGS:
        print(f"\n{model}: OpenCV cannot fit this model, so only the detections are checked. "
              "Export it as an mrcal .cameramodel to use it with mrcal.")
        return
    size = tuple(result["imageSize"])
    browser = np.array(result["params"])
    names = result["paramNames"]
    pixels = np.concatenate(img_b).astype(np.float64)

    k = result.get("outlierSigma") or 0
    rejected = sum(len(m) - int(m.sum()) for m in inlier_of.values())

    # 2. Same detections (and the browser's inliers), native solver
    rms2, native2, _, _ = calibrate(obj_b, img_b, size, model)
    note = ""
    if rms2 > result["rms"] * 1.001:
        rms2b, native2b, _, _ = calibrate(obj_b, img_b, size, model, browser)
        if rms2b < rms2:
            note = f" (from the default start cv2 stopped at {rms2:.5f} px; restarted from the browser's estimate)"
            rms2, native2 = rms2b, native2b
    med2, max2 = projection_diff(browser, native2, pixels)
    if k:
        print(f"\n   Browser outlier rejection: {k} sigma, threshold >= {result.get('outlierThresholdPx', 0):.3f} px, "
              f"{rejected} corners rejected; step 2 uses the same inliers.")
    print(f"\n2. Browser detections, {model.upper()}, {len(obj_b)} frames: browser RMS {result['rms']:.6f} px, "
          f"cv2.calibrateCamera RMS {rms2:.6f} px{note}")
    print(f"   projection difference over observed pixels: median {med2:.2e} px, max {max2:.2e} px")
    print("         browser       cv2 (same points)")
    print(fmt_params(names, browser, native2))

    # 3. Native detections, native solver, same rejection rule
    rms3, native3, masks3, thr3 = calibrate_robust(obj_n, img_n, size, model, k, browser)
    med3, max3 = projection_diff(browser, native3, pixels)
    rej3 = sum(len(m) - int(m.sum()) for m in masks3)
    rej_note = f", {k} sigma rejection: {rej3} corners rejected (threshold >= {thr3:.3f} px)" if k else ""
    print(f"\n3. Native detections and solver{rej_note}: RMS {rms3:.6f} px; projection difference from the browser "
          f"result: median {med3:.3f} px, max {max3:.3f} px")
    print(fmt_params(names, native3))

    verdict = "MATCH" if max2 < 0.01 else "DIFFERENT"
    print(f"\nSolver check: {verdict} (same points, max projection difference {max2:.2e} px; threshold 0.01 px)")


if __name__ == "__main__":
    main()
