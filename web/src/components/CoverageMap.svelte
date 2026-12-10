<script lang="ts">
  // Where on the sensor the detected corners fall. Cells without corners are
  // where the lens model will be extrapolating.
  let {
    pixels,
    width,
    height,
    cols = 16,
  }: { pixels: Float64Array[]; width: number; height: number; cols?: number } = $props();

  let rows = $derived(Math.max(1, Math.round((cols * height) / width)));
  let grid = $derived.by(() => {
    const counts = new Array(cols * rows).fill(0);
    for (const p of pixels)
      for (let k = 0; k < p.length / 2; k++) {
        const c = Math.min(cols - 1, Math.max(0, Math.floor((p[2 * k] / width) * cols)));
        const r = Math.min(rows - 1, Math.max(0, Math.floor((p[2 * k + 1] / height) * rows)));
        counts[r * cols + c]++;
      }
    return counts;
  });
  let max = $derived(Math.max(1, ...grid));
  let covered = $derived(grid.filter((c) => c > 0).length / grid.length);
  let total = $derived(pixels.reduce((s, p) => s + p.length / 2, 0));

  // Sequential blue ramp, light to dark; log scale so a few corners still show.
  const color = (c: number) => {
    if (c === 0) return "var(--empty-cell)";
    const t = Math.log1p(c) / Math.log1p(max);
    const l = 94 - t * 58;
    return `hsl(214 62% ${l}%)`;
  };
  let cw = $derived(width / cols);
  let ch = $derived(height / rows);
  let dotR = $derived(Math.max(width, height) / 400);
</script>

<figure class="coverage">
  <svg viewBox="0 0 {width} {height}" role="img" aria-label="Corner coverage over the image">
    {#each grid as c, i}
      <rect x={(i % cols) * cw} y={Math.floor(i / cols) * ch} width={cw} height={ch} fill={color(c)} stroke="var(--surface)" stroke-width={Math.max(width, height) / 600}>
        <title>{c} corners</title>
      </rect>
    {/each}
    {#each pixels as p}
      {#each { length: p.length / 2 } as _, k}
        <circle cx={p[2 * k]} cy={p[2 * k + 1]} r={dotR} fill="var(--ink)" opacity="0.45" />
      {/each}
    {/each}
  </svg>
  <figcaption>
    <strong>{(covered * 100).toFixed(0)}%</strong> of the image has corners ({total} corners).
    {#if covered < 0.75}Aim for the empty cells: move the board into the corners and edges of the frame.{/if}
  </figcaption>
</figure>

<style>
  .coverage {
    margin: 0;
  }
  svg {
    width: 100%;
    height: auto;
    display: block;
    border: 1px solid var(--line);
    border-radius: 4px;
  }
  figcaption {
    margin-top: 0.4rem;
    font-size: 0.9rem;
  }
</style>
