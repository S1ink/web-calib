"""Render synthetic photos of the default ChArUco target through a known lens.

The images power the app's "sample images" mode and the end-to-end check:
calibrating them in the browser should recover the true intrinsics written to
truth.json. Each pixel is traced back through the distorted lens to the board
plane and the board texture is sampled there, then blurred and noised.

Usage: python scripts/render_demo_images.py web/public/demo
Needs numpy and opencv-contrib-python(-headless) >= 4.10.
"""

import json
import sys
from pathlib import Path

import cv2
import numpy as np

# Must match DEFAULT_TARGET in web/src/lib/target.ts.
SQUARES_X, SQUARES_Y = 10, 7
SQUARE_MM, MARKER_MM = 25.0, 18.0
DICTIONARY = cv2.aruco.DICT_5X5_100

WIDTH, HEIGHT = 1280, 960
K = np.array([[905.0, 0.0, 645.5], [0.0, 903.0, 478.0], [0.0, 0.0, 1.0]])
DIST = np.array([-0.28, 0.095, 0.0008, -0.0005, -0.013])
N_IMAGES = 24
PX_PER_MM = 12.0  # board texture resolution
SEED = 3


def board_texture():
    board = cv2.aruco.CharucoBoard(
        (SQUARES_X, SQUARES_Y), SQUARE_MM, MARKER_MM, cv2.aruco.getPredefinedDictionary(DICTIONARY)
    )
    size = (int(SQUARES_X * SQUARE_MM * PX_PER_MM), int(SQUARES_Y * SQUARE_MM * PX_PER_MM))
    return board.generateImage(size, marginSize=0, borderBits=1)


def rays():
    """Undistorted normalised ray (x, y, 1) for every output pixel."""
    u, v = np.meshgrid(np.arange(WIDTH, dtype=np.float64), np.arange(HEIGHT, dtype=np.float64))
    px = np.stack([u.ravel(), v.ravel()], axis=1).reshape(-1, 1, 2)
    crit = (cv2.TERM_CRITERIA_COUNT | cv2.TERM_CRITERIA_EPS, 50, 1e-10)
    xy = cv2.undistortPointsIter(px, K, DIST, None, None, crit).reshape(-1, 2)
    return np.column_stack([xy, np.ones(len(xy))])


def random_pose(rng):
    center = np.array([SQUARES_X * SQUARE_MM / 2, SQUARES_Y * SQUARE_MM / 2, 0.0])
    target = np.array([rng.uniform(0.2, 0.8) * WIDTH, rng.uniform(0.2, 0.8) * HEIGHT])
    ray = np.linalg.solve(K, np.array([*target, 1.0]))
    ray /= np.linalg.norm(ray)
    axis = rng.normal(size=3)
    axis[2] = 0
    axis /= np.linalg.norm(axis)
    r_tilt, _ = cv2.Rodrigues(axis * np.deg2rad(rng.uniform(10, 50)))
    r_roll, _ = cv2.Rodrigues(np.array([0.0, 0.0, rng.uniform(-0.6, 0.6)]))
    R = r_tilt @ r_roll
    t = ray * rng.uniform(260, 520) - R @ center
    return R, t


def render(texture, d, R, t, rng):
    n = R[:, 2]
    s = (n @ t) / (d @ n)
    pc = d * s[:, None]
    pb = (pc - t) @ R  # board coordinates, mm
    behind = s <= 0
    mx = (pb[:, 0] * PX_PER_MM - 0.5).astype(np.float32).reshape(HEIGHT, WIDTH)
    my = (pb[:, 1] * PX_PER_MM - 0.5).astype(np.float32).reshape(HEIGHT, WIDTH)
    mx[behind.reshape(HEIGHT, WIDTH)] = -1e6
    img = cv2.remap(texture, mx, my, cv2.INTER_LINEAR,
                    borderMode=cv2.BORDER_CONSTANT, borderValue=255)
    # Paper on a grey wall: dim everything off the sheet (sheet = board + 15 mm margin).
    off = (pb[:, 0] < -15) | (pb[:, 0] > SQUARES_X * SQUARE_MM + 15) | (pb[:, 1] < -15) | (pb[:, 1] > SQUARES_Y * SQUARE_MM + 15) | behind
    img = img.astype(np.float32)
    img[off.reshape(HEIGHT, WIDTH)] = 110
    # Contrast, vignetting, blur, noise.
    img = 30 + img * 0.78
    yy, xx = np.mgrid[0:HEIGHT, 0:WIDTH]
    r2 = ((xx - WIDTH / 2) ** 2 + (yy - HEIGHT / 2) ** 2) / (WIDTH / 2) ** 2
    img *= 1 - 0.18 * r2
    img = cv2.GaussianBlur(img, (0, 0), 0.8)
    img += rng.normal(0, 2.0, img.shape)
    return np.clip(img, 0, 255).astype(np.uint8)


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(SEED)
    texture = board_texture()
    d = rays()
    detector = cv2.aruco.CharucoDetector(
        cv2.aruco.CharucoBoard((SQUARES_X, SQUARES_Y), SQUARE_MM, MARKER_MM, cv2.aruco.getPredefinedDictionary(DICTIONARY))
    )
    names = []
    while len(names) < N_IMAGES:
        R, t = random_pose(rng)
        img = render(texture, d, R, t, rng)
        corners, ids, _, _ = detector.detectBoard(img)
        if ids is None or len(ids) < 20:
            continue
        name = f"demo_{len(names):02d}.jpg"
        cv2.imwrite(str(out / name), img, [cv2.IMWRITE_JPEG_QUALITY, 90])
        names.append(name)
        print(name, len(ids), "corners")
    truth = {
        "description": "Synthetic renders of the default ChArUco target through a known OPENCV5 lens",
        "image_size": [WIDTH, HEIGHT],
        "K": K.tolist(),
        "dist": DIST.tolist(),
        "target": {"squaresX": SQUARES_X, "squaresY": SQUARES_Y, "squareMm": SQUARE_MM, "markerMm": MARKER_MM, "dictionary": "DICT_5X5_100"},
        "images": names,
    }
    (out / "truth.json").write_text(json.dumps(truth, indent=1))


if __name__ == "__main__":
    main()
