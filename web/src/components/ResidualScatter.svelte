<script lang="ts">
  // All residuals (du, dv) as a point cloud. Round and centred is necessary,
  // not sufficient: the per-frame view in the frame viewer shows structure.
  let { residuals, rms }: { residuals: Float64Array[]; rms: number } = $props();

  let stats = $derived.by(() => {
    const mags: number[] = [];
    for (const r of residuals) for (let k = 0; k < r.length / 2; k++) mags.push(Math.hypot(r[2 * k], r[2 * k + 1]));
    mags.sort((a, b) => a - b);
    const q = (p: number) => mags[Math.min(mags.length - 1, Math.floor(p * mags.length))] ?? 0;
    return { median: q(0.5), p95: q(0.95), max: mags[mags.length - 1] ?? 0, n: mags.length };
  });
  let lim = $derived(Math.max(stats.p95 * 1.6, 1e-6));
  const S = 220;
  const sx = (v: number) => S / 2 + (v / lim) * (S / 2);
</script>

<div class="scatter">
  <svg viewBox="0 0 {S} {S}" role="img" aria-label="Residual scatter">
    <rect width={S} height={S} class="bg" />
    <line x1={S / 2} x2={S / 2} y1="0" y2={S} class="axis" />
    <line y1={S / 2} y2={S / 2} x1="0" x2={S} class="axis" />
    {#each residuals as r}
      {#each { length: r.length / 2 } as _, k}
        <circle cx={sx(r[2 * k])} cy={sx(r[2 * k + 1])} r="1.1" class="pt" />
      {/each}
    {/each}
    <circle cx={S / 2} cy={S / 2} r={(rms / lim) * (S / 2)} class="rms" />
    <text x="4" y="12" class="lbl">±{lim.toFixed(2)} px</text>
  </svg>
  <dl class="kv small">
    <dt>Points</dt><dd>{stats.n}</dd>
    <dt>Median</dt><dd>{stats.median.toFixed(3)} px</dd>
    <dt>95th pct.</dt><dd>{stats.p95.toFixed(3)} px</dd>
    <dt>Max</dt><dd>{stats.max.toFixed(3)} px</dd>
  </dl>
</div>

<style>
  .scatter {
    display: flex;
    gap: 1rem;
    align-items: flex-start;
    flex-wrap: wrap;
  }
  svg {
    width: 220px;
    height: 220px;
  }
  .bg {
    fill: var(--surface-2);
  }
  .axis {
    stroke: var(--line-strong);
  }
  .pt {
    fill: var(--accent);
    opacity: 0.35;
  }
  .rms {
    fill: none;
    stroke: var(--ink);
    stroke-dasharray: 3 2;
  }
  .lbl {
    font-size: 10px;
    fill: var(--muted);
  }
</style>
