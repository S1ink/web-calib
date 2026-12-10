<script lang="ts">
  // The splined model's correction to its stereographic core, across the image:
  // for each pixel q of the core, the spline moves it by f * delta(u). Arrows
  // are magnified; colour is the size of the correction.
  import { SplinedStereographicModel, parseSplineName } from "../calib/splined";
  import type { CalibrationOutput } from "../lib/calibration";

  let { result }: { result: CalibrationOutput } = $props();

  const COLS = 24;
  let field = $derived.by(() => {
    const cfg = parseSplineName(result.model);
    if (!cfg) return null;
    const model = new SplinedStereographicModel(cfg);
    const p = Float64Array.from(result.params);
    const [fx, fy, cx, cy] = p;
    const [w, h] = result.imageSize;
    const rows = Math.max(2, Math.round((COLS * h) / w));
    const out = new Float64Array(2);
    const arrows: { x: number; y: number; dx: number; dy: number; m: number }[] = [];
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < COLS; i++) {
        const x = ((i + 0.5) * w) / COLS, y = ((j + 0.5) * h) / rows;
        // u under the core, back to a ray (inverse stereographic), then the full model
        const ux = (x - cx) / fx, uy = (y - cy) / fy;
        const r2 = (ux * ux + uy * uy) / 4;
        model.project(p, ux, uy, 1 - r2, out); // (u/2 * 2, 1 - |u/2|^2) is a ray with stereographic image u
        arrows.push({ x, y, dx: out[0] - x, dy: out[1] - y, m: Math.hypot(out[0] - x, out[1] - y) });
      }
    const mags = arrows.map((a) => a.m).sort((a, b) => a - b);
    return { arrows, w, h, max: mags[mags.length - 1], median: mags[Math.floor(mags.length / 2)], cfg };
  });
  let gain = $derived(field ? (0.8 * (field.w / COLS)) / Math.max(field.max, 1e-9) : 1);
  const color = (t: number) => `hsl(${220 - 220 * Math.min(1, t)} 80% 45%)`;
</script>

{#if field}
  <svg viewBox="0 0 {field.w} {field.h}" role="img" aria-label="Spline correction field">
    <rect width={field.w} height={field.h} class="bg" />
    {#each field.arrows as a}
      <line x1={a.x} y1={a.y} x2={a.x + gain * a.dx} y2={a.y + gain * a.dy} stroke={color(a.m / field.max)} stroke-width={field.w / 400} />
      <circle cx={a.x} cy={a.y} r={field.w / 500} fill={color(a.m / field.max)} />
    {/each}
  </svg>
  <p class="muted small">
    The spline's correction to the stereographic core ({field.cfg.nx}×{field.cfg.ny} control points, fov_x
    {field.cfg.fovXDeg}°): median {field.median.toFixed(1)} px, largest {field.max.toFixed(1)} px within the image.
    Arrows magnified {gain.toFixed(1)}×. Where no frame had corners the spline is only held by its smoothness
    prior, so check the coverage map before trusting the edges.
  </p>
{/if}

<style>
  svg {
    width: 100%;
    height: auto;
    border-radius: 4px;
  }
  .bg {
    fill: var(--bg, #f6f7f8);
    stroke: var(--line);
  }
</style>
