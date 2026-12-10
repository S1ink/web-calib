<script lang="ts">
  // Projection uncertainty over the image (mrcal's mean-pcam method): how far a
  // projected point may be off because the calibration data were noisy and
  // limited. Sequential one-hue scale on log values; the contour marks the
  // chosen threshold (the region inside it is where the calibration can be trusted).
  import type { CalibrationOutput } from "../lib/calibration";

  let { result }: { result: CalibrationOutput } = $props();

  let at = $state<"infinity" | "range">("infinity");
  let threshold = $state(1);
  let hover = $state<{ x: number; y: number; v: number; u: number; w: number } | null>(null);

  let g = $derived(result.uncertainty);
  let vals = $derived(g ? (at === "infinity" ? g.infinity : g.range) : []);
  let finite = $derived(vals.filter(Number.isFinite));
  let lo = $derived(Math.max(1e-3, Math.min(...finite)));
  let hi = $derived(Math.max(lo * 1.01, Math.max(...finite)));
  let [W, H] = $derived(result.imageSize);
  let cw = $derived(g ? W / g.cols : 0);
  let ch = $derived(g ? H / g.rows : 0);

  // Sequential blue ramp (light = small uncertainty), interpolated on log scale.
  const RAMP = ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"];
  function color(v: number): string {
    if (!Number.isFinite(v)) return "#d8dadd";
    const t = Math.min(1, Math.max(0, Math.log(v / lo) / Math.log(hi / lo)));
    const x = t * (RAMP.length - 1), i = Math.min(RAMP.length - 2, Math.floor(x)), f = x - i;
    const a = RAMP[i], b = RAMP[i + 1];
    const c = (k: number) => Math.round(parseInt(a.slice(k, k + 2), 16) * (1 - f) + parseInt(b.slice(k, k + 2), 16) * f);
    return `rgb(${c(1)} ${c(3)} ${c(5)})`;
  }

  /** Marching squares over the cell centres: segments where the value crosses the threshold. */
  let contour = $derived.by(() => {
    if (!g) return "";
    const { cols, rows } = g;
    const v = (i: number, j: number) => {
      const x = vals[j * cols + i];
      return Number.isFinite(x) ? x : Infinity;
    };
    const px = (i: number) => (i + 0.5) * cw, py = (j: number) => (j + 0.5) * ch;
    const lerp = (a: number, b: number) => (Number.isFinite(a) && Number.isFinite(b) && a !== b ? (threshold - a) / (b - a) : 0.5);
    let d = "";
    for (let j = 0; j < rows - 1; j++)
      for (let i = 0; i < cols - 1; i++) {
        const a = v(i, j), b = v(i + 1, j), c = v(i + 1, j + 1), e = v(i, j + 1);
        const pts: [number, number][] = [];
        if (a < threshold !== b < threshold) pts.push([px(i) + lerp(a, b) * cw, py(j)]);
        if (b < threshold !== c < threshold) pts.push([px(i + 1), py(j) + lerp(b, c) * ch]);
        if (e < threshold !== c < threshold) pts.push([px(i) + lerp(e, c) * cw, py(j + 1)]);
        if (a < threshold !== e < threshold) pts.push([px(i), py(j) + lerp(a, e) * ch]);
        for (let k = 0; k + 1 < pts.length; k += 2) d += `M${pts[k][0].toFixed(1)},${pts[k][1].toFixed(1)}L${pts[k + 1][0].toFixed(1)},${pts[k + 1][1].toFixed(1)}`;
      }
    return d;
  });

  let within = $derived(vals.length ? vals.filter((x) => x < threshold).length / vals.length : 0);

  /** Image regions (3 x 3) above the threshold, worst first: where to add frames. */
  const REGION = [["top-left", "top", "top-right"], ["left", "centre", "right"], ["bottom-left", "bottom", "bottom-right"]];
  let weak = $derived.by(() => {
    if (!g) return [];
    // Worst cell per region: a corner is often only a few cells, which an average would hide.
    const worst = new Array(9).fill(0);
    vals.forEach((x, k) => {
      const i = k % g.cols, j = Math.floor(k / g.cols);
      const r = Math.min(2, Math.floor((3 * j) / g.rows)) * 3 + Math.min(2, Math.floor((3 * i) / g.cols));
      worst[r] = Math.max(worst[r], Number.isFinite(x) ? x : Infinity);
    });
    return worst
      .map((w, k) => ({ name: REGION[Math.floor(k / 3)][k % 3], worst: w }))
      .filter((r) => r.worst >= threshold)
      .sort((a, b) => b.worst - a.worst);
  });

  function move(e: PointerEvent) {
    if (!g) return;
    const svg = e.currentTarget as SVGSVGElement;
    const box = svg.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * W, y = ((e.clientY - box.top) / box.height) * H;
    const i = Math.min(g.cols - 1, Math.max(0, Math.floor(x / cw))), j = Math.min(g.rows - 1, Math.max(0, Math.floor(y / ch)));
    hover = { x: e.clientX - box.left, y: e.clientY - box.top, v: vals[j * g.cols + i], u: (i + 0.5) * cw, w: (j + 0.5) * ch };
  }
  const fmt = (v: number) => (Number.isFinite(v) ? (v < 1 ? v.toFixed(2) : v.toFixed(1)) : "n/a");
</script>

{#if !g}
  <p class="muted small">The uncertainty could not be computed for this solve.</p>
{:else}
  <div class="controls">
    <div class="segmented" role="tablist" aria-label="Distance of the points">
      <button type="button" role="tab" aria-selected={at === "infinity"} class:active={at === "infinity"} onclick={() => (at = "infinity")}>Far away (infinity)</button>
      <button type="button" role="tab" aria-selected={at === "range"} class:active={at === "range"} onclick={() => (at = "range")}>
        At the boards' distance (~{Math.round(g.rangeMm)} mm)
      </button>
    </div>
    <label>
      Trusted below
      <select bind:value={threshold}>
        {#each [0.1, 0.25, 0.5, 1, 2] as t}<option value={t}>{t} px</option>{/each}
      </select>
    </label>
  </div>

  <div class="map">
    <svg viewBox="0 0 {W} {H}" role="img" aria-label="Projection uncertainty map" onpointermove={move} onpointerleave={() => (hover = null)}>
      {#each vals as v, k}
        <rect x={(k % g.cols) * cw} y={Math.floor(k / g.cols) * ch} width={cw + 0.5} height={ch + 0.5} fill={color(v)} />
      {/each}
      <path d={contour} class="contour" style:stroke-width="{W / 300}px" />
      {#if hover}<circle cx={hover.u} cy={hover.w} r={Math.min(cw, ch) / 2.2} class="hovered" style:stroke-width="{W / 500}px" />{/if}
    </svg>
    {#if hover}
      <div class="tip" style="left: {hover.x + 12}px; top: {hover.y + 12}px">
        pixel ({Math.round(hover.u)}, {Math.round(hover.w)})<br /><strong>±{fmt(hover.v)} px</strong> worst direction
      </div>
    {/if}
  </div>

  <div class="legend small">
    <span>{fmt(lo)} px</span>
    <span class="bar" style="background: linear-gradient(to right, {RAMP.join(', ')})"></span>
    <span>{fmt(hi)} px</span>
    <span class="muted">(log scale) · <span class="line"></span> {threshold} px</span>
  </div>

  <p class="small">
    <strong>{Math.round(within * 100)}%</strong> of the image is within ±{threshold} px
    {at === "infinity" ? "for distant points" : `at ~${Math.round(g.rangeMm)} mm`}.
    {#if weak.length}
      To improve it, capture more frames with the board in the
      <strong>{weak.slice(0, 3).map((w) => w.name).join(", ")}</strong> of the image ({weak
        .slice(0, 3)
        .map((w) => `up to ${fmt(w.worst)} px`)
        .join(", ")}): close up and tilted, filling that part of the image.
    {/if}
  </p>
  <p class="muted small">
    How far a projected point may be off (1σ, worst direction) because the calibration data were noisy and
    limited: pixel noise σ = {g.sigmaPx.toFixed(3)} px per axis (from the residuals) propagated through the solve,
    mrcal's mean-pcam method. It does not include model error (check the residuals and the model comparison for
    that). Computed in {g.timeMs.toFixed(0)} ms.
  </p>
{/if}

<style>
  .controls {
    display: flex;
    gap: 1rem;
    align-items: flex-end;
    flex-wrap: wrap;
    margin-bottom: 0.6rem;
  }
  .segmented {
    display: inline-flex;
    border: 1px solid var(--line-strong);
    border-radius: 5px;
    overflow: hidden;
  }
  .segmented button {
    border: 0;
    border-radius: 0;
    border-right: 1px solid var(--line-strong);
  }
  .segmented button:last-child {
    border-right: 0;
  }
  .segmented button.active {
    background: var(--accent);
    color: #fff;
  }
  .map {
    position: relative;
    line-height: 0;
  }
  svg {
    width: 100%;
    height: auto;
    border-radius: 4px;
    cursor: crosshair;
  }
  .contour {
    fill: none;
    stroke: var(--ink);
    stroke-linecap: round;
  }
  .hovered {
    fill: none;
    stroke: var(--ink);
  }
  .tip {
    position: absolute;
    pointer-events: none;
    background: var(--surface, #fff);
    border: 1px solid var(--line-strong);
    border-radius: 4px;
    padding: 4px 8px;
    font-size: 12px;
    line-height: 1.4;
    white-space: nowrap;
    box-shadow: 0 2px 6px rgb(0 0 0 / 0.12);
  }
  .legend {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0.5rem 0;
    font-variant-numeric: tabular-nums;
  }
  .bar {
    width: 160px;
    height: 10px;
    border-radius: 2px;
  }
  .line {
    display: inline-block;
    width: 18px;
    border-top: 2px solid var(--ink);
    vertical-align: middle;
  }
</style>
