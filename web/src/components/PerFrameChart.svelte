<script lang="ts">
  // Per-frame RMS bars. Click a bar to exclude or include that frame.
  import type { Frame } from "../lib/session.svelte";

  let {
    frames,
    rmsById,
    rejectedById,
    overall,
    onToggle,
  }: {
    frames: Frame[];
    rmsById: Map<number, number>;
    rejectedById?: Map<number, number>;
    overall: number;
    onToggle: (id: number) => void;
  } = $props();

  const H = 140;
  let max = $derived(Math.max(overall * 2, ...frames.map((f) => rmsById.get(f.id) ?? 0).filter(Number.isFinite)) * 1.05 || 1);
  let barW = $derived(Math.max(6, Math.min(28, 760 / Math.max(1, frames.length))));
  let width = $derived(frames.length * (barW + 3) + 40);
  const y = (v: number) => H - (v / max) * H;
</script>

<div class="chart">
  <svg viewBox="0 0 {width} {H + 22}" style="min-width: {Math.min(width, 900)}px" role="img" aria-label="RMS per frame">
    <line x1="34" x2={width} y1={y(overall)} y2={y(overall)} class="ref" />
    <text x="0" y={y(overall) + 4} class="axis">{overall.toFixed(2)}</text>
    <text x="0" y="10" class="axis">{max.toFixed(2)}</text>
    <text x="0" y={H} class="axis">0</text>
    {#each frames as f, i}
      {@const raw = rmsById.get(f.id)}
      {@const v = raw !== undefined && Number.isFinite(raw) ? raw : undefined}
      {@const rej = rejectedById?.get(f.id) ?? 0}
      {@const x = 40 + i * (barW + 3)}
      <g
        class="bar"
        class:excluded={!f.included}
        class:high={v !== undefined && v > overall * 2}
        role="button"
        tabindex="0"
        onclick={() => onToggle(f.id)}
        onkeydown={(e) => (e.key === "Enter" || e.key === " ") && onToggle(f.id)}
      >
        <title>{f.name}: {f.included ? (v !== undefined ? `${v.toFixed(3)} px` : raw !== undefined ? "dropped (too few inliers)" : "…") : "excluded"}{rej ? `, ${rej} corner${rej > 1 ? "s" : ""} rejected` : ""} (click to {f.included ? "exclude" : "include"})</title>
        <rect {x} y="0" width={barW} height={H} class="hit" />
        {#if f.included && v !== undefined}
          <rect {x} y={y(v)} width={barW} height={H - y(v)} class="fill" />
        {:else}
          <rect {x} y={H - 3} width={barW} height="3" class="stub" />
        {/if}
        <text x={x + barW / 2} y={H + 14} class="label" text-anchor="middle">{i + 1}</text>
        {#if rej}<circle cx={x + barW / 2} cy={Math.max(6, (v !== undefined ? y(v) : H) - 6)} r="2.5" class="rejdot" />{/if}
      </g>
    {/each}
  </svg>
</div>
<p class="muted small">Dashed line: overall RMS (inliers). Red dot: the frame has rejected corners. Click a bar to exclude that frame (or include it again); the solve re-runs.</p>

<style>
  .chart {
    overflow-x: auto;
  }
  svg {
    width: 100%;
    height: auto;
    display: block;
  }
  .ref {
    stroke: var(--muted);
    stroke-dasharray: 4 3;
  }
  .axis,
  .label {
    font-size: 10px;
    fill: var(--muted);
  }
  .bar {
    cursor: pointer;
  }
  .hit {
    fill: transparent;
  }
  .bar:hover .hit {
    fill: var(--accent-soft);
  }
  .fill {
    fill: var(--accent);
  }
  .high .fill {
    fill: var(--warn);
  }
  .rejdot {
    fill: var(--bad);
  }
  .stub {
    fill: var(--line-strong);
  }
  .bar:focus-visible {
    outline: 2px solid var(--accent);
  }
</style>
