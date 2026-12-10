<script lang="ts">
  import { session } from "../lib/session.svelte";
  import { DICTIONARIES, cornerCount, markerCount, validateTarget, type BoardLayout } from "../lib/target";
  import { PAPER, layoutSheet, screenSvg, sheetToPdf, sheetToSvg, type PaperName } from "../lib/pattern";
  import { fitBoard } from "../lib/screen";
  import ScreenSetup from "./ScreenSetup.svelte";
  import { vision } from "../lib/vision";
  import { download } from "../lib/export";
  import { layoutKey, redetectAll } from "../lib/frames.svelte";

  let paper = $state<PaperName>("A4");
  let layout = $state<BoardLayout | null>(null);
  let layoutError = $state<string | null>(null);
  let loading = $state(false);

  let errors = $derived(validateTarget(session.target));
  let sheet = $derived(layout && !errors.length ? layoutSheet(session.target, layout, paper) : null);
  let screenBoard = $derived(
    session.medium === "screen"
      ? fitBoard(session.screen.width, session.screen.height, session.target.squaresX, session.target.squaresY, session.target.dictionary)
      : null,
  );
  let svg = $derived(
    session.medium === "screen"
      ? layout && screenBoard && !errors.length
        ? screenSvg(layout, session.screen.width, session.screen.height, screenBoard.squarePx, screenBoard.markerPx)
        : ""
      : sheet
        ? sheetToSvg(sheet)
        : "",
  );
  let stale = $derived(session.frames.filter((f) => f.layout !== layoutKey(session.target)).length);

  // Re-sample the board pattern when the layout-defining fields change.
  let requested = "";
  $effect(() => {
    const target = $state.snapshot(session.target);
    if (validateTarget(target).length) return;
    const key = `${target.squaresX}x${target.squaresY}:${target.dictionary}:${target.markerMm / target.squareMm}`;
    if (key === requested) return;
    requested = key;
    loading = true;
    vision
      .layout(target)
      .then((l) => {
        if (key === requested) layout = l;
        layoutError = null;
      })
      .catch((e) => (layoutError = String(e.message ?? e)))
      .finally(() => (loading = false));
  });

  const base = () => {
    const t = session.target;
    return `charuco_${t.squaresX}x${t.squaresY}_${t.squareMm}mm_${t.dictionary.toLowerCase()}_${paper.toLowerCase()}`;
  };
</script>

<section class="step">
  <div class="step-head">
    <h1>Make a calibration target</h1>
    <p class="lead">
      A ChArUco board is a chessboard with a coded marker in every white square, so every corner knows
      which physical point it is, even when only part of the board is in view. Print it, or show it on a
      tablet or monitor.
    </p>
  </div>

  <div class="two-col">
    <form class="panel form" onsubmit={(e) => e.preventDefault()}>
      <div class="segmented" role="tablist" aria-label="Target medium">
        <button type="button" role="tab" aria-selected={session.medium === "print"} class:active={session.medium === "print"} onclick={() => (session.medium = "print")}>Print</button>
        <button type="button" role="tab" aria-selected={session.medium === "screen"} class:active={session.medium === "screen"} onclick={() => (session.medium = "screen")}>Show on a screen</button>
      </div>

      {#if session.medium === "print"}
        <div class="row">
          <label>Squares across <input type="number" min="3" max="40" bind:value={session.target.squaresX} /></label>
          <label>Squares down <input type="number" min="3" max="40" bind:value={session.target.squaresY} /></label>
        </div>
        <div class="row">
          <label>Square size (mm) <input type="number" min="1" step="0.01" bind:value={session.target.squareMm} /></label>
          <label>Marker size (mm) <input type="number" min="1" step="0.01" bind:value={session.target.markerMm} /></label>
        </div>
      {:else}
        <ScreenSetup />
      {/if}
      <label>
        Marker dictionary
        <select bind:value={session.target.dictionary}>
          {#each Object.keys(DICTIONARIES) as d}<option value={d}>{d}</option>{/each}
        </select>
      </label>
      {#if session.medium === "print"}
        <label>
          Paper (landscape)
          <select bind:value={paper}>
            {#each Object.entries(PAPER) as [name, p]}<option value={name}>{name} ({p.w} × {p.h} mm)</option>{/each}
          </select>
        </label>
      {/if}
      <p class="muted small">
        {markerCount(session.target)} markers, {cornerCount(session.target)} corners,
        board {+(session.target.squaresX * session.target.squareMm).toFixed(2)} × {+(session.target.squaresY * session.target.squareMm).toFixed(2)} mm.
      </p>
      {#each errors as e}<p class="error-text">{e}</p>{/each}
      {#if session.medium === "print" && sheet && !sheet.fits}<p class="error-text">The board does not fit on {paper} with room for the ruler. Use smaller squares or a larger sheet.</p>{/if}
      {#if layoutError}<p class="error-text">{layoutError}</p>{/if}

      {#if session.medium === "print"}
        <div class="buttons">
          <button type="button" class="primary" disabled={!sheet} onclick={() => sheet && download(`${base()}.pdf`, sheetToPdf(sheet), "application/pdf")}>Download PDF</button>
          <button type="button" disabled={!sheet} onclick={() => download(`${base()}.svg`, svg, "image/svg+xml")}>SVG</button>
        </div>
      {/if}

      {#if stale}
        <div class="callout warn">
          {stale} captured frame{stale > 1 ? "s were" : " was"} detected with a different board layout.
          <button type="button" onclick={redetectAll}>Re-detect all frames</button>
        </div>
      {/if}
    </form>

    <div class="panel preview">
      {#if svg}
        <div class="sheet" class:dim={loading}>{@html svg}</div>
      {:else}
        <div class="placeholder">{loading ? "Loading OpenCV.js…" : "Preview"}</div>
      {/if}
    </div>
  </div>

  {#if session.medium === "print"}
    <div class="panel">
      <h2>Printing and measuring</h2>
      <ol class="checklist">
        <li>Print at <strong>100% / Actual size</strong>, not "Fit to page". Check that the ruler on the sheet measures exactly 100 mm.</li>
        <li>Mount it on something <strong>flat and rigid</strong> (glass, aluminium, foam board). A curled sheet is a systematic error, not noise.</li>
        <li>Measure several squares with calipers or a steel rule, and enter the <strong>measured</strong> square size above. If it is 1% off, every distance you later measure is 1% off. Changing only the size needs no re-detection.</li>
        <li>Matte paper and even lighting help: glare on the markers stops detection.</li>
      </ol>
    </div>
  {:else}
    <div class="panel">
      <h2>Using a screen as the target</h2>
      <ol class="checklist">
        <li>Open the link on the display and press <strong>Full screen</strong>. On an iPad, also turn off auto-lock or rely on the page's screen wake lock (HTTPS only).</li>
        <li>Lay the display flat or prop it still, and <strong>move the camera</strong> around it rather than moving the display.</li>
        <li>Turn the brightness down until white is not clipped in the camera image, and keep lamps and windows out of the reflection.</li>
        <li><strong>The physical size does not affect the lens calibration</strong>: focal length, principal point and distortion come out the same at any scale. The pixel pitch only sets the units of the board poses, so an approximate value is fine unless you need distances.</li>
        <li>If fine stripes (moiré) appear, move a little further away or defocus slightly; it rarely stops detection.</li>
      </ol>
    </div>
  {/if}
</section>

<style>
  .preview {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 320px;
  }
  .sheet {
    width: 100%;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.18);
    line-height: 0;
    transition: opacity 0.2s;
  }
  .sheet.dim {
    opacity: 0.5;
  }
  .sheet :global(svg) {
    width: 100%;
    height: auto;
  }
  .placeholder {
    color: var(--muted);
  }
  .segmented {
    display: inline-flex;
    align-self: flex-start;
    border: 1px solid var(--line-strong);
    border-radius: 5px;
    overflow: hidden;
  }
  .segmented button {
    border: 0;
    border-radius: 0;
  }
  .segmented button + button {
    border-left: 1px solid var(--line-strong);
  }
  .segmented button.active {
    background: var(--accent);
    color: #fff;
  }
</style>
