// Compare a browser run of spike/synthetic_intrinsics.py with the native reference.
import reference from "../../spike/native_reference.json";

export type ParityRow = { field: string; native: number; browser: number; abs: number; rel: number };

type Run = typeof reference;

function flatten(prefix: string, value: unknown, out: Map<string, number>) {
  if (typeof value === "number") out.set(prefix, value);
  else if (Array.isArray(value)) value.forEach((v, i) => flatten(`${prefix}[${i}]`, v, out));
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) flatten(prefix ? `${prefix}.${k}` : k, v, out);
}

// Fields that should agree tightly. OPENCV8's k1..k6 are nearly unidentifiable
// on this data (different coefficients, same projection), so its raw
// distortion vector is reported separately, not counted toward parity.
const TIGHT = ["selected", "model_difference", "uncertainty", "single_opencv8.K", "single_opencv8.rms_px"];

export function compareWithNative(browser: Run) {
  const a = new Map<string, number>();
  const b = new Map<string, number>();
  for (const key of TIGHT) {
    const [head, tail] = key.split(".");
    const pick = (r: Run) => {
      const v = (r as Record<string, unknown>)[head];
      return tail ? (v as Record<string, unknown>)[tail] : v;
    };
    flatten(key, pick(reference), a);
    flatten(key, pick(browser), b);
  }
  const rows: ParityRow[] = [];
  for (const [field, native] of a) {
    const other = b.get(field);
    if (other === undefined) continue;
    const abs = Math.abs(native - other);
    rows.push({ field, native, browser: other, abs, rel: abs / Math.max(Math.abs(native), 1e-12) });
  }
  rows.sort((x, y) => y.rel - x.rel);
  const maxRel = rows.reduce((m, r) => Math.max(m, r.rel), 0);
  const opencv8Dist = reference.single_opencv8.dist.map((v, i) => ({
    native: v,
    browser: browser.single_opencv8.dist[i],
  }));
  return { rows, maxRel, opencv8Dist, nativeTimings: reference.timings };
}

export { reference };
