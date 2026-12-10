// Calibration export formats: OpenCV FileStorage YAML, JSON, ROS camera_info
// YAML, mrcal .cameramodel.
import { modelKey, mrcalName } from "../calib/models";
import { MODELS } from "./calibration";
import type { CalibrationOutput } from "./calibration";
import type { CharucoTarget } from "./target";

export interface ExportInput {
  result: CalibrationOutput;
  target: CharucoTarget;
  cameraName: string;
}

/** OpenCV YAML and ROS camera_info can only hold OpenCV's distortion models. */
export const opencvRepresentable = (result: CalibrationOutput) => modelKey(result.model) !== "splined";

const num = (v: number) => (Number.isInteger(v) ? v.toFixed(1) : v.toPrecision(12).replace(/0+$/, "").replace(/\.$/, ".0"));

/** OpenCV cv::FileStorage YAML, readable with cv2.FileStorage(path, cv2.FILE_STORAGE_READ). */
export function toOpenCVYaml({ result, target }: ExportInput): string {
  const model = result.model;
  const [w, h] = result.imageSize;
  const mat = (name: string, rows: number, cols: number, data: number[]) =>
    `${name}: !!opencv-matrix\n   rows: ${rows}\n   cols: ${cols}\n   dt: d\n   data: [ ${data.map(num).join(", ")} ]\n`;
  return (
    "%YAML:1.0\n---\n" +
    `calibration_time: "${result.solvedAt}"\n` +
    `image_width: ${w}\n` +
    `image_height: ${h}\n` +
    `lens_model: ${model}\n` +
    mat("camera_matrix", 3, 3, result.K) +
    mat("distortion_coefficients", 1, result.dist.length, result.dist) +
    `avg_reprojection_error: ${num(result.rms)}\n` +
    `frames_used: ${result.frameIds.length}\n` +
    `target: "ChArUco ${target.squaresX}x${target.squaresY} square ${target.squareMm} mm marker ${target.markerMm} mm ${target.dictionary}"\n`
  );
}

export function toJson({ result, target, cameraName }: ExportInput): string {
  const model = result.model;
  const sd = Object.fromEntries(result.paramNames.map((n, i) => [n, result.paramStd[i]]));
  return JSON.stringify(
    {
      camera_name: cameraName,
      lens_model: model,
      mrcal_lensmodel: mrcalName(model),
      image_size: result.imageSize,
      camera_matrix: [result.K.slice(0, 3), result.K.slice(3, 6), result.K.slice(6, 9)],
      distortion_coefficients: result.dist,
      distortion_order: result.paramNames.slice(4),
      parameter_std: sd,
      rms_px: result.rms,
      frames_used: result.frameIds.length,
      per_frame_rms_px: result.perViewRms,
      outlier_rejection: {
        k_sigma: result.outlierSigma,
        threshold_px: result.outlierThresholdPx,
        residual_sigma_px: result.sigmaPx,
        rejected_corners: result.outlierCount,
      },
      target: { type: "charuco", ...target },
      calibrated_at: result.solvedAt,
      generator: "camera calibration web app (TypeScript LM solver)",
    },
    null,
    2,
  );
}

/**
 * mrcal .cameramodel (Python-literal text), readable with mrcal.cameramodel(path)
 * and the mrcal tools. Intrinsics only: the camera is at the reference frame.
 */
export function toCameramodel({ result, target, cameraName }: ExportInput): string {
  const [w, h] = result.imageSize;
  const vals = result.params.map((v) => (Number.isInteger(v) ? v.toFixed(1) : v.toPrecision(17)));
  const rows: string[] = [];
  for (let i = 0; i < vals.length; i += 4) rows.push("        " + vals.slice(i, i + 4).join(", ") + ",");
  return (
    `# ${cameraName || "camera"}: calibrated ${result.solvedAt} in the browser (camera calibration web app)\n` +
    `# ${result.frameIds.length} frames, RMS ${result.rms.toFixed(4)} px, ChArUco ${target.squaresX}x${target.squaresY} ${target.squareMm} mm\n` +
    "{\n" +
    `    'lensmodel':  '${mrcalName(result.model)}',\n` +
    `    'intrinsics': [\n${rows.join("\n")}\n    ],\n` +
    "    'extrinsics': [ 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 ],\n" +
    `    'imagersize': [ ${w}, ${h} ],\n` +
    "}\n"
  );
}

/** ROS camera_info YAML (camera_calibration_parsers format). */
export function toRosYaml({ result, cameraName }: ExportInput): string {
  const model = modelKey(result.model);
  const [w, h] = result.imageSize;
  // ROS plumb_bob is exactly 5 coefficients (k1 k2 p1 p2 k3); rational_polynomial is 8.
  const d = model === "opencv8" ? result.dist.slice(0, 8) : [...result.dist, 0, 0, 0, 0, 0].slice(0, 5);
  const P = [result.K[0], 0, result.K[2], 0, 0, result.K[4], result.K[5], 0, 0, 0, 1, 0];
  const block = (name: string, rows: number, cols: number, data: number[]) =>
    `${name}:\n  rows: ${rows}\n  cols: ${cols}\n  data: [${data.map(num).join(", ")}]\n`;
  return (
    `image_width: ${w}\n` +
    `image_height: ${h}\n` +
    `camera_name: ${cameraName.replace(/[^A-Za-z0-9_]/g, "_") || "camera"}\n` +
    block("camera_matrix", 3, 3, result.K) +
    `distortion_model: ${MODELS[model].ros}\n` +
    block("distortion_coefficients", 1, d.length, d) +
    block("rectification_matrix", 3, 3, [1, 0, 0, 0, 1, 0, 0, 0, 1]) +
    block("projection_matrix", 3, 4, P)
  );
}

export function download(name: string, data: string | Uint8Array, type: string) {
  const blob = new Blob([data as BlobPart], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
