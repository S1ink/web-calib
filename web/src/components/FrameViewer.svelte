<script lang="ts">
  // Full-size view of one frame with its detected corners, and its residuals
  // (magnified) when a calibration includes it.
  import { onDestroy } from "svelte";
  import { session } from "../lib/session.svelte";

  let { frameId, onclose }: { frameId: number; onclose: () => void } = $props();

  let frame = $derived(session.frames.find((f) => f.id === frameId));
  let url = $state("");
  let gain = $state(50);
  $effect(() => {
    if (!frame) return;
    const u = URL.createObjectURL(frame.blob);
    url = u;
    return () => URL.revokeObjectURL(u);
  });
  onDestroy(() => url && URL.revokeObjectURL(url));

  let residuals = $derived.by(() => {
    const r = session.result;
    if (!r || !frame) return null;
    const j = r.frameIds.indexOf(frame.id);
    if (j < 0) return null;
    const inl = r.inliers[j];
    return { res: r.residuals[j], rms: r.perViewRms[j], inl, rejected: inl.length - inl.reduce((s, x) => s + x, 0) };
  });
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && onclose()} />

<div class="backdrop" role="presentation" onclick={onclose}>
  <div class="dialog" role="dialog" aria-modal="true" aria-label="Frame detail" tabindex="-1" onclick={(e) => e.stopPropagation()} onkeydown={() => {}}>
    {#if frame}
      <div class="head">
        <strong>{frame.name}</strong>
        <span class="muted">
          {frame.width} × {frame.height}, {frame.ids.length} corners{residuals ? `, RMS ${residuals.rms.toFixed(3)} px` : ""}
          {#if residuals?.rejected}<span class="rej">, {residuals.rejected} rejected as outliers</span>{/if}
        </span>
        {#if residuals}
          <label class="small">Residual ×<input type="range" min="10" max="500" step="10" bind:value={gain} /> {gain}</label>
        {/if}
        <button onclick={onclose}>Close</button>
      </div>
      <div class="canvas">
        {#if url}<img src={url} alt={frame.name} />{/if}
        <svg viewBox="0 0 {frame.width} {frame.height}">
          {#each { length: frame.ids.length } as _, k}
            {@const out = residuals && residuals.inl[k] === 0}
            <circle cx={frame.corners[2 * k]} cy={frame.corners[2 * k + 1]} r={frame.width / (out ? 90 : 250)} class={out ? "outlier" : "corner"} />
          {/each}
          {#if residuals && residuals.res.length === frame.corners.length}
            {#each { length: frame.ids.length } as _, k}
              <line
                x1={frame.corners[2 * k]}
                y1={frame.corners[2 * k + 1]}
                x2={frame.corners[2 * k] + gain * residuals.res[2 * k]}
                y2={frame.corners[2 * k + 1] + gain * residuals.res[2 * k + 1]}
                stroke-width={frame.width / 600}
                class="res"
              />
            {/each}
          {/if}
        </svg>
      </div>
      {#if residuals}<p class="muted small">Red lines: residual (observed − projected), magnified {gain}×. Neighbouring corners pointing the same way means the model does not fit. Large magenta circles: corners rejected as outliers (not used in the solve).</p>{/if}
    {/if}
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgb(0 0 0 / 0.55);
    display: grid;
    place-items: center;
    z-index: 10;
    padding: 1rem;
  }
  .dialog {
    background: var(--surface);
    border-radius: 6px;
    padding: 0.9rem;
    max-width: min(1200px, 96vw);
    max-height: 94vh;
    overflow: auto;
    width: 100%;
  }
  .head {
    display: flex;
    gap: 0.9rem;
    align-items: center;
    flex-wrap: wrap;
    margin-bottom: 0.6rem;
  }
  .head button {
    margin-left: auto;
  }
  .canvas {
    position: relative;
    line-height: 0;
  }
  .canvas img {
    width: 100%;
    height: auto;
  }
  .canvas svg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .corner {
    fill: none;
    stroke: #22c55e;
    stroke-width: 1.5;
  }
  .res {
    stroke: #ef4444;
  }
  .outlier {
    fill: none;
    stroke: #d946ef;
    stroke-width: 3;
  }
  .rej {
    color: var(--bad);
  }
</style>
