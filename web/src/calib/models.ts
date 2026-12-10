// Lens models by name: "opencv4" | "opencv5" | "opencv8", or an mrcal splined model name.
import { LENS_MODELS, type LensModel } from "./lensmodels";
import { SplinedStereographicModel, parseSplineName } from "./splined";

export function lensModelFromName(name: string): LensModel {
  if (name in LENS_MODELS) return LENS_MODELS[name as keyof typeof LENS_MODELS]();
  const c = parseSplineName(name);
  if (c) return new SplinedStereographicModel(c);
  throw new Error(`Unknown lens model ${name}`);
}

/** The model choice a result's model name came from. */
export function modelKey(name: string): "opencv4" | "opencv5" | "opencv8" | "splined" {
  if (name in LENS_MODELS) return name as "opencv4" | "opencv5" | "opencv8";
  if (parseSplineName(name)) return "splined";
  throw new Error(`Unknown lens model ${name}`);
}

/** mrcal's name for a model ("LENSMODEL_OPENCV5", or the splined name as is). */
export function mrcalName(name: string): string {
  return name in LENS_MODELS ? `LENSMODEL_${name.toUpperCase()}` : name;
}
