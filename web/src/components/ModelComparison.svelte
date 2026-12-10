<script lang="ts">
  // Lens model comparison by cross-validation: which model predicts frames it
  // was not fitted to best, and the simplest one that is as good.
  import { MODELS } from "../lib/calibration";
  import { modelKey } from "../calib/models";
  import { parseSplineName } from "../calib/splined";
  import { MIN_COMPARE_FRAMES, compareModels } from "../lib/frames.svelte";
  import { compareKey, includedFrames, session } from "../lib/session.svelte";

  let c = $derived(session.comparison);
  let current = $derived(!!c && c.key === compareKey());
  let enough = $derived(includedFrames().length >= MIN_COMPARE_FRAMES);
  const coefficients = (n: number) => n - 4;
  const label = (m: string) => {
    const sp = parseSplineName(m);
    return sp ? `Splined stereographic (${sp.nx}×${sp.ny})` : MODELS[modelKey(m)].label;
  };
</script>

<div class="head">
  <h2>Which lens model?</h2>
  <button type="button" class:primary={!current} disabled={session.comparing || !enough} onclick={compareModels}>
    {session.comparing ? `Comparing… ${Math.round(session.compareProgress * 100)}%` : current ? "Compare again" : "Compare models"}
  </button>
</div>

{#if session.comparing}
  <div class="bar"><div style="width: {session.compareProgress * 100}%"></div></div>
{/if}

{#if !c}
  <p class="muted small">
    More coefficients always lower the RMS on the frames they were fitted to, so that RMS cannot pick a model. The
    comparison fits each model on 4/5 of the frames and measures the error on the other 1/5, five times over: a
    model with coefficients that only fit noise does worse on frames it has not seen.
    {#if !enough}Needs at least {MIN_COMPARE_FRAMES} included frames.{/if}
  </p>
{:else}
  <div class:stale={!current}>
    <table class="cmp">
      <thead>
        <tr>
          <th>Model</th>
          <th class="num">Coefficients</th>
          <th class="num" title="RMS of the fit to all included frames">Fit RMS</th>
          <th class="num" title="RMS on frames left out of the fit ({c.folds}-fold), pose refitted, lens fixed">Held-out RMS</th>
          <th></th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        {#each c.scores as s}
          <tr class:rec={s.model === c.recommended}>
            <td>{label(s.model)}</td>
            <td class="num">{coefficients(s.nParams)}</td>
            <td class="num">{s.fitRms.toFixed(4)}</td>
            <td class="num" title={s.cvRejected ? `${s.cvRejected} held-out corners rejected as outliers` : undefined}>
              {s.cvRms.toFixed(4)}
            </td>
            <td class="verdict">
              {#if s.model === c.recommended}
                <span class="badge ok">Recommended</span>
              {:else if s.model === c.best}
                <span class="muted">lowest, but not significantly</span>
              {:else if s.equivalent}
                <span class="muted">as good, more coefficients</span>
              {:else}
                <span class="worse">
                  worse ({s.relToBest >= 1 ? `${(1 + s.relToBest).toFixed(1)}× the best` : `+${(s.relToBest * 100).toFixed(s.relToBest < 0.1 ? 1 : 0)}%`})
                </span>
              {/if}
            </td>
            <td class="use">
              {#if session.model === modelKey(s.model)}
                <span class="muted small">in use</span>
              {:else}
                <button type="button" class="small-btn" onclick={() => (session.model = modelKey(s.model))}>Use</button>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
    <p class="muted small">
      Held-out RMS: each frame's error with a lens fitted without it ({c.folds} folds, {c.frameIds.length} frames;
      only its pose is refitted{c.outlierSigma ? `; ${c.outlierSigma}σ outlier rejection as in the fit` : ""}).
      Recommended: the fewest coefficients whose held-out error is not significantly worse than the best (paired over
      frames, within 2 standard errors, and within 10%). Took {(c.timeMs / 1000).toFixed(1)} s.
      {#if !current}<strong>The frames or settings changed since this comparison; run it again.</strong>{/if}
    </p>
  </div>
{/if}
{#if session.compareError}<div class="callout bad">{session.compareError}</div>{/if}

<style>
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }
  .bar {
    height: 4px;
    background: var(--line);
    border-radius: 2px;
    overflow: hidden;
    margin: 0.4rem 0;
  }
  .bar div {
    height: 100%;
    background: var(--accent);
    transition: width 0.2s;
  }
  .cmp {
    width: 100%;
    border-collapse: collapse;
    margin: 0.5rem 0;
  }
  .cmp th,
  .cmp td {
    padding: 0.35rem 0.5rem;
    border-bottom: 1px solid var(--line);
    text-align: left;
  }
  .cmp th {
    font-size: 0.8rem;
    color: var(--muted);
    font-weight: 600;
  }
  .num {
    text-align: right !important;
    font-variant-numeric: tabular-nums;
  }
  tr.rec td {
    background: var(--accent-soft);
  }
  .badge.ok {
    font-size: 0.78rem;
    padding: 0.1rem 0.45rem;
    border-radius: 999px;
    background: var(--accent);
    color: white;
  }
  .worse {
    color: var(--warn);
  }
  .use {
    text-align: right;
  }
  .small-btn {
    padding: 0.15rem 0.6rem;
    font-size: 0.8rem;
  }
  .stale {
    opacity: 0.55;
  }
</style>
