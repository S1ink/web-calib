import { describe, expect, it } from "vitest";
import { OpenCVModel } from "../calib/lensmodels";
import { DEFAULT_TARGET, cornerPosition, validateTarget, type BoardLayout } from "./target";
import { layoutSheet, sheetToPdf } from "./pattern";
import { buildUndistortMap } from "./undistort";
import { toOpenCVYaml, toRosYaml } from "./export";
import type { CalibrationOutput } from "./calibration";

describe("target", () => {
  it("maps ChArUco corner ids like OpenCV's CharucoBoard.getChessboardCorners()", () => {
    // Verified against cv2 4.11: ids 0, 1, 9 -> (25,25), (50,25), (25,50) for a 10x7 board, 25 mm squares.
    expect(cornerPosition(DEFAULT_TARGET, 0)).toEqual([25, 25, 0]);
    expect(cornerPosition(DEFAULT_TARGET, 1)).toEqual([50, 25, 0]);
    expect(cornerPosition(DEFAULT_TARGET, 9)).toEqual([25, 50, 0]);
    expect(cornerPosition(DEFAULT_TARGET, 53)).toEqual([225, 150, 0]);
  });

  it("validates sizes and dictionary capacity", () => {
    expect(validateTarget(DEFAULT_TARGET)).toEqual([]);
    expect(validateTarget({ ...DEFAULT_TARGET, markerMm: 30 })).toHaveLength(1);
    expect(validateTarget({ ...DEFAULT_TARGET, squaresX: 20, squaresY: 12, dictionary: "DICT_4X4_50" })[0]).toMatch(/needs 120/);
  });
});

describe("PDF", () => {
  const layout: BoardLayout = { squaresX: 10, squaresY: 7, black: [[0, 0]], markers: [{ col: 1, row: 0, cells: Array(49).fill(1) }], cellsPerSide: 7 };
  const pdf = new TextDecoder().decode(sheetToPdf(layoutSheet(DEFAULT_TARGET, layout, "A4")));

  it("has a valid cross-reference table", () => {
    const xrefAt = Number(pdf.match(/startxref\n(\d+)/)![1]);
    expect(pdf.slice(xrefAt, xrefAt + 4)).toBe("xref");
    const offsets = [...pdf.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(offsets).toHaveLength(5);
    offsets.forEach((o, i) => expect(pdf.slice(o).startsWith(`${i + 1} 0 obj`)).toBe(true));
  });

  it("is A4 landscape with the stream length right", () => {
    expect(pdf).toContain("/MediaBox [0 0 841.890 595.276]");
    const len = Number(pdf.match(/\/Length (\d+)/)![1]);
    const start = pdf.indexOf("stream\n") + 7;
    expect(pdf.slice(start + len, start + len + 10)).toBe("\nendstream");
  });

  it("puts the first black square at the board origin, 25 mm wide", () => {
    // Board is centred: x = (297 - 250) / 2 = 23.5 mm; y = 10 + 0.5 mm; PDF y is from the bottom.
    const pt = 72 / 25.4;
    const first = pdf.match(/0 g\n([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re/)!;
    expect(Number(first[1])).toBeCloseTo(23.5 * pt, 2);
    expect(Number(first[2])).toBeCloseTo((210 - 10.5 - 25) * pt, 2);
    expect(Number(first[3])).toBeCloseTo(25 * pt, 2);
  });
});

describe("undistortion map", () => {
  it("maps each undistorted pixel to where the lens projects its ray", () => {
    const model = new OpenCVModel(5);
    const params = [900, 902, 640, 480, -0.3, 0.1, 0.001, -0.001, -0.01];
    const map = buildUndistortMap(model, params, 1280, 960);
    const out = new Float64Array(2);
    for (const [u, v] of [[100, 80], [640, 480], [1200, 900]]) {
      model.project(Float64Array.from(params), (u - 640) / 900, (v - 480) / 902, 1, out);
      const i = 2 * (v * 1280 + u);
      expect(map.map[i]).toBeCloseTo(out[0], 3);
      expect(map.map[i + 1]).toBeCloseTo(out[1], 3);
    }
  });

  it("is consistent between full and half resolution", () => {
    const model = new OpenCVModel(5);
    const params = [900, 902, 640, 480, -0.3, 0.1, 0.001, -0.001, -0.01];
    const full = buildUndistortMap(model, params, 1280, 960);
    const half = buildUndistortMap(model, params, 640, 480, 0.5);
    // Half-res pixel (100, 80) covers full-res pixels 200..201 x 160..161; its centre is full-res (200.5, 160.5).
    const i = 2 * (80 * 640 + 100);
    const a = 2 * (160 * 1280 + 200), b = 2 * (161 * 1280 + 201);
    const fx = (full.map[a] + full.map[b]) / 2, fy = (full.map[a + 1] + full.map[b + 1]) / 2;
    expect(half.map[i]).toBeCloseTo((fx + 0.5) * 0.5 - 0.5, 2);
    expect(half.map[i + 1]).toBeCloseTo((fy + 0.5) * 0.5 - 0.5, 2);
  });
});

describe("exports", () => {
  const result = {
    params: [900, 902, 640, 480, -0.3, 0.1, 0.001, -0.001],
    paramNames: ["fx", "fy", "cx", "cy", "k1", "k2", "p1", "p2"],
    paramStd: [1, 1, 1, 1, 0.01, 0.01, 1e-4, 1e-4],
    K: [900, 0, 640, 0, 902, 480, 0, 0, 1],
    dist: [-0.3, 0.1, 0.001, -0.001],
    rms: 0.25,
    imageSize: [1280, 960],
    frameIds: [1, 2, 3],
    perViewRms: [0.2, 0.3, 0.25],
    solvedAt: "2026-12-09T00:00:00Z",
    model: "opencv4",
  } as unknown as CalibrationOutput;
  const input = { result, model: "opencv4" as const, target: DEFAULT_TARGET, cameraName: "my cam" };

  it("pads OPENCV4 to ROS plumb_bob's 5 coefficients", () => {
    const ros = toRosYaml(input);
    expect(ros).toContain("distortion_model: plumb_bob");
    expect(ros).toMatch(/distortion_coefficients:\n  rows: 1\n  cols: 5\n  data: \[-0\.3, 0\.1, 0\.001, -0\.001, 0\.0\]/);
    expect(ros).toContain("camera_name: my_cam");
  });

  it("writes OpenCV FileStorage matrices", () => {
    const y = toOpenCVYaml(input);
    expect(y.startsWith("%YAML:1.0\n---\n")).toBe(true);
    expect(y).toContain("camera_matrix: !!opencv-matrix\n   rows: 3\n   cols: 3\n   dt: d\n   data: [ 900.0, 0.0, 640.0, 0.0, 902.0, 480.0, 0.0, 0.0, 1.0 ]");
  });
});

describe("screen target", async () => {
  const { fitBoard, parseScreenHash, screenLink, screenTarget, pitchFromPpi } = await import("./screen");
  const { crc32, zip } = await import("./zip");

  it("sizes the board in whole pixels with an exactly centred marker", () => {
    const b = fitBoard(2360, 1640, 10, 7, "DICT_5X5_100")!;
    expect(b.squarePx * 11).toBeLessThanOrEqual(2360);
    expect(b.squarePx * 8).toBeLessThanOrEqual(1640);
    expect(b.markerPx % 7).toBe(0); // 5x5 bits + border = 7 cells
    expect((b.squarePx - b.markerPx) % 2).toBe(0);
    expect(b.markerPx / b.squarePx).toBeGreaterThan(0.7);
    const t = screenTarget(b, pitchFromPpi(264));
    expect(t.squareMm).toBeCloseTo((b.squarePx * 25.4) / 264, 3);
  });

  it("round-trips the board through the link", () => {
    const b = fitBoard(1920, 1080, 12, 7, "DICT_4X4_100")!;
    const link = screenLink(b, "https://example.org/calib/");
    expect(parseScreenHash(new URL(link).hash)).toEqual(b);
    expect(parseScreenHash("#screen=bad")).toBeNull();
  });

  it("writes valid stored ZIP entries", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    const z = zip([{ name: "a.txt", data: new TextEncoder().encode("hello") }]);
    const v = new DataView(z.buffer);
    expect(v.getUint32(0, true)).toBe(0x04034b50);
    expect(v.getUint32(z.length - 22, true)).toBe(0x06054b50);
    expect(v.getUint16(z.length - 22 + 10, true)).toBe(1);
  });
});

describe("central pinhole", async () => {
  const { centralPinhole, OpenCVModel } = await import("../calib/lensmodels");
  const { SplinedStereographicModel } = await import("../calib/splined");
  it("is K for OpenCV models and the local scale for the spline", () => {
    const p = [905, 903, 645.5, 478, -0.28, 0.095, 0.0008, -0.0005, -0.013];
    centralPinhole(new OpenCVModel(5), p).forEach((v, i) => expect(v).toBeCloseTo(p[i], 2));
    const m = new SplinedStereographicModel({ nx: 8, ny: 6, fovXDeg: 120 });
    const q = Float64Array.from(m.initialParams(700, 700, 640, 480));
    // a constant spline offset moves the centre; a uniform x scale changes fx
    for (let iy = 0; iy < 6; iy++) for (let ix = 0; ix < 8; ix++) { q[m.ctrl(ix, iy)] = 0.01 + 0.1 * ((ix - 3.5) * m.h); }
    const [fx, fy, cx, cy] = centralPinhole(m, q);
    expect(fx).toBeCloseTo(700 * 1.1, 0);
    expect(fy).toBeCloseTo(700, 0);
    expect(cx).toBeCloseTo(640 + 7, 1);
    expect(cy).toBeCloseTo(480, 3);
  });
});

describe("capture guide helpers", async () => {
  const { ninth, regionName, boardFill, cornersPerNinth, uncertainRegions } = await import("./captureGuide");
  it("names image regions and measures the board", () => {
    expect(regionName(ninth(10, 10, 1200, 900))).toBe("top-left");
    expect(regionName(ninth(600, 450, 1200, 900))).toBe("centre");
    expect(regionName(ninth(1199, 899, 1200, 900))).toBe("bottom-right");
    expect(boardFill([0, 0, 600, 450], 1200, 900)).toBeCloseTo(0.25);
    expect(cornersPerNinth([{ corners: [10, 10, 1190, 890, 20, 20], width: 1200, height: 900 }])).toEqual([2, 0, 0, 0, 0, 0, 0, 0, 1]);
  });
  it("ranks the regions above the threshold by their worst cell", () => {
    const cols = 6, rows = 3;
    const inf = new Array(cols * rows).fill(0.3);
    inf[0] = 4; // top-left
    inf[cols * rows - 1] = 1.5; // bottom-right
    inf[cols + 3] = NaN; // centre: could not unproject, counts as bad
    const r = { imageSize: [1200, 900], uncertainty: { cols, rows, infinity: inf } } as never;
    expect(uncertainRegions(r, 1).map((x) => regionName(x.k))).toEqual(["centre", "top-left", "bottom-right"]);
  });
});
