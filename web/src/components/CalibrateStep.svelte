<script lang="ts">
  import { MODELS, type ModelName } from "../lib/calibration";
  import { MIN_FRAMES, sessionZip, solve } from "../lib/frames.svelte";
  import { download } from "../lib/export";
  import { includedFrames, session, solveKey, usableFrames } from "../lib/session.svelte";
  import CoverageMap from "./CoverageMap.svelte";
  import FrameViewer from "./FrameViewer.svelte";
  import ModelComparison from "./ModelComparison.svelte";
  import LiveUndistort from "./LiveUndistort.svelte";
  import SplineCorrection from "./SplineCorrection.svelte";
  import UncertaintyMap from "./UncertaintyMap.svelte";
  import { modelKey } from "../calib/models";
  import { boardFill } from "../lib/captureGuide";
  import PerFrameChart from "./PerFrameChart.svelte";
  import ResidualScatter from "./ResidualScatter.svelte";
  import UndistortPreview from "./UndistortPreview.svelte";

  let viewing = $state<number | null>(null);
  let usable = $derived(usableFrames());
  let included = $derived(includedFrames());
  let r = $derived(session.result);
  // How much of the image the board fills in a typical view: small, far boards leave the lens shape between them to guesswork.
  let medianFill = $derived.by(() => {
    const f = includedFrames().map((x) => boardFill(x.corners, x.width, x.height)).sort((a, b) => a - b);
    return f.length ? f[Math.floor(f.length / 2)] : 1;
  });
  let upToDate = $derived(!!r && session.resultKey === solveKey());

  // Re-solve whenever the inputs change (solves take a fraction of a second).
  $effect(() => {
    const key = solveKey();
    if (!session.solving && key !== session.resultKey && includedFrames().length >= MIN_FRAMES) solve();
  });

  let rmsById = $derived(new Map(r ? r.frameIds.map((id, j) => [id, r.perViewRms[j]]) : []));
  let rejectedById = $derived(
    new Map(r ? r.frameIds.map((id, j) => [id, r.inliers[j].length - r.inliers[j].reduce((s, x) => s + x, 0)]) : []),
  );
  let totalPoints = $derived(r ? r.inliers.reduce((s, a) => s + a.length, 0) : 0);
  const frameName = (id: number) => session.frames.find((f) => f.id === id)?.name ?? `frame ${id}`;
  let worst = $derived(
    r
      ? r.frameIds
          .map((id, j) => ({ id, rms: r.perViewRms[j] }))
          .filter((w) => Number.isFinite(w.rms))
          .sort((a, b) => b.rms - a.rms)
          .slice(0, 3)
      : [],
  );

  function toggle(id: number) {
    const f = session.frames.find((x) => x.id === id);
    if (!f) return;
    if (f.included && includedFrames().length <= MIN_FRAMES) return;
    f.included = !f.included;
  }

  const fmt = (v: number) => (Math.abs(v) >= 10 ? v.toFixed(2) : Math.abs(v) >= 0.01 ? v.toFixed(5) : v.toExponential(3));
  let splined = $derived(!!r && modelKey(r.model) === "splined");
  const truthParams = $derived.by(() => {
    const t = session.sampleTruth;
    if (!t || splined) return null;
    return [t.K[0][0], t.K[1][1], t.K[0][2], t.K[1][2], ...t.dist];
  });
</script>

<section class="step">
  <div class="step-head">
    <h1>Calibrate</h1>
    <p class="lead">
      Solves for the lens and every board pose together (Levenberg–Marquardt, in your browser).
      {included.length} of {usable.length} usable frames included, {included.reduce((s, f) => s + f.ids.length, 0)} corners.
    </p>
  </div>

  <div class="panel toolbar">
    <label>
      Lens model
      <select bind:value={session.model}>
        {#each Object.entries(MODELS) as [k, m]}<option value={k}>{m.label}</option>{/each}
      </select>
    </label>
    {#if session.model === "splined"}
      <label>
        Spline density
        <select bind:value={session.splineNx}>
          {#each [8, 10, 12, 16, 20] as n}<option value={n}>{n} control points across</option>{/each}
        </select>
      </label>
    {/if}
    <label>
      Outlier rejection
      <select bind:value={session.outlierSigma}>
        <option value={0}>Off</option>
        <option value={3}>3σ (aggressive)</option>
        <option value={4}>4σ</option>
        <option value={5}>5σ</option>
      </select>
    </label>
    <span class="muted small">
      Square size used: <strong>{session.target.squareMm} mm</strong> (set on the Target step).
    </span>
    <span class="status small">
      {#if session.solving}Solving…{:else if upToDate && r}Solved in {r.timeMs.toFixed(0)} ms, {r.iterations} iterations{:else if included.length < MIN_FRAMES}Need {MIN_FRAMES} frames{/if}
    </span>
  </div>

  {#if session.solveError}<div class="callout bad">{session.solveError}</div>{/if}
  {#if usable.length < MIN_FRAMES}
    <div class="callout">Capture at least {MIN_FRAMES} frames with a detected board first. <button onclick={() => (session.step = "capture")}>Go to Capture</button></div>
  {/if}

  {#if r}
    <div class="two-col" class:stale={!upToDate}>
      <div class="panel">
        <h2>Result <span class="rms">RMS {r.rms.toFixed(4)} px</span></h2>
        {#if r.outlierSigma > 0}
          <p class="small outliers">
            {#if r.outlierCount}
              Rejected <strong>{r.outlierCount}</strong> of {totalPoints} corners more than {r.outlierSigma}σ from the
              fit (σ = {r.sigmaPx.toFixed(3)} px, or a noisier frame's own σ; threshold at least
              {r.outlierThresholdPx.toFixed(2)} px). RMS is over the rest.
            {:else}
              No corners more than {r.outlierSigma}σ from the fit (σ = {r.sigmaPx.toFixed(3)} px, threshold at least
              {r.outlierThresholdPx.toFixed(2)} px).
            {/if}
            {#if r.outlierCount && r.sigmaPx > 0.5}
              <br /><span class="warn-text">The residuals are large overall (σ {r.sigmaPx.toFixed(2)} px), so the model may
              not fit this lens. Rejection then removes good corners the model cannot explain, usually near the image
              edges. Try a model with more coefficients before trusting the rejected list.</span>
            {/if}
            {#if r.droppedViews.length}
              <br />Dropped as unreliable (too few corners left):
              {r.droppedViews.map((j) => frameName(r.frameIds[j])).join(", ")}.
            {/if}
          </p>
        {/if}
        <table class="params">
          <thead>
            <tr><th>Parameter</th><th class="num">Value</th><th class="num">±1σ</th>{#if truthParams}<th class="num">Truth (sample set)</th>{/if}</tr>
          </thead>
          <tbody>
            {#each r.paramNames as name, i}
              {#if !splined || i < 4}
              <tr>
                <td><code>{name}</code></td>
                <td class="num">{fmt(r.params[i])}</td>
                <td class="num muted">
                  {splined ? "fixed (core)" : Number.isFinite(r.paramStd[i]) ? fmt(r.paramStd[i]) : "unidentifiable"}
                </td>
                {#if truthParams}<td class="num muted">{truthParams[i] !== undefined ? fmt(truthParams[i]) : "0"}</td>{/if}
              </tr>
              {/if}
            {/each}
            {#if splined}
              <tr>
                <td><code>spline</code></td>
                <td class="num" colspan={truthParams ? 3 : 2}>{r.paramNames.length - 4} coefficients (correction plot below)</td>
              </tr>
            {/if}
          </tbody>
        </table>
        {#if medianFill < 0.12}
          <p class="callout warn small">
            <strong>The board is small in most views</strong> (median {Math.round(medianFill * 100)}% of the image). The fit
            can still look good (low RMS) while the lens shape away from the boards is guesswork: straight lines then
            bend in the undistorted view. Capture close views where the board fills a third to two thirds of the
            image width, tilted 25–35°, including near the corners. The capture guide's outlines show where.
          </p>
        {/if}
        <p class="muted small">
          ±1σ assumes the residuals are pure noise. If the model does not fit the lens (see the residuals),
          the real error is larger. RMS measures fit to these images, not accuracy: more parameters always lower it.
        </p>
        <div class="buttons">
          <button class="primary" onclick={() => (session.step = "export")}>Export →</button>
          <button onclick={async () => download("calibration_session.zip", await sessionZip(), "application/zip")}>Download session</button>
          <span class="muted small">Images, detections and this result, to check with native OpenCV (<code>scripts/check_native.py</code>).</span>
        </div>
      </div>

      <div class="panel">
        <h2>Residuals</h2>
        <ResidualScatter residuals={r.residuals} inliers={r.inliers} rms={r.rms} />
        {#if worst.length}
          <p class="small">
            Worst frames:
            {#each worst as w, i}{i ? ", " : ""}<button class="link" onclick={() => (viewing = w.id)}>{session.frames.find((f) => f.id === w.id)?.name}</button> ({w.rms.toFixed(3)} px){/each}
            — open one to see its residual vectors.
          </p>
        {/if}
      </div>
    </div>

    {#if splined}
      <div class="panel" class:stale={!upToDate}>
        <h2>Spline correction</h2>
        <SplineCorrection result={r} />
      </div>
    {/if}

    <div class="panel" class:stale={!upToDate}>
      <h2>How far to trust it: projection uncertainty</h2>
      <UncertaintyMap result={r} />
    </div>

    <div class="panel">
      <ModelComparison />
    </div>

    <div class="panel" class:stale={!upToDate}>
      <h2>Error per frame</h2>
      <PerFrameChart frames={usable} {rmsById} {rejectedById} overall={r.rms} onToggle={toggle} />
    </div>

    <div class="two-col" class:stale={!upToDate}>
      <div class="panel">
        <h2>Coverage of included frames</h2>
        <CoverageMap pixels={r.pixels} width={r.imageSize[0]} height={r.imageSize[1]} />
      </div>
      <div class="panel">
        <h2>Undistortion preview</h2>
        <UndistortPreview frames={included} result={r} model={r.model} />
      </div>
    </div>

    <div class="panel" class:stale={!upToDate}>
      <h2>Live undistortion</h2>
      <LiveUndistort result={r} model={r.model} />
    </div>
  {/if}
</section>

{#if viewing !== null}
  <FrameViewer frameId={viewing} onclose={() => (viewing = null)} />
{/if}

<style>
  .toolbar {
    display: flex;
    gap: 1.25rem;
    align-items: center;
    flex-wrap: wrap;
  }
  .toolbar label {
    flex-direction: row;
    align-items: center;
    gap: 0.5rem;
  }
  .status {
    margin-left: auto;
    color: var(--muted);
  }
  .rms {
    font-weight: 500;
    color: var(--accent);
    margin-left: 0.5rem;
  }
  .params {
    width: 100%;
  }
  .outliers {
    margin-top: -0.3rem;
    color: var(--muted);
  }
  .warn-text {
    color: var(--warn);
  }
  .stale {
    opacity: 0.55;
  }
</style>
