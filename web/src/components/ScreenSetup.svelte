<script lang="ts">
  // Target step, "show on a screen": pick the display, size the board in whole
  // device pixels, set the target's mm sizes from the pixel pitch, and make the
  // link to open on the display.
  import { session } from "../lib/session.svelte";
  import { SCREEN_PRESETS, fitBoard, pitchFromDiagonal, pitchFromPpi, screenLink, screenTarget } from "../lib/screen";

  const s = session.screen;
  let copied = $state(false);

  function choosePreset(v: string) {
    if (v === "custom") {
      s.preset = "custom";
      const dpr = window.devicePixelRatio || 1;
      // Start from this computer's screen; change it if the target is another monitor.
      s.width = Math.round(Math.max(screen.width, screen.height) * dpr);
      s.height = Math.round(Math.min(screen.width, screen.height) * dpr);
      return;
    }
    const p = SCREEN_PRESETS[+v];
    s.preset = +v;
    s.width = p.width;
    s.height = p.height;
    s.pitchMm = pitchFromPpi(p.ppi);
  }

  function setDiagonal(inches: number) {
    s.diagonalIn = inches;
  }
  // A diagonal, once entered, sets the pitch (and follows resolution changes).
  $effect(() => {
    if (s.preset === "custom" && s.diagonalIn > 0 && s.width > 0 && s.height > 0)
      s.pitchMm = pitchFromDiagonal(s.diagonalIn, s.width, s.height);
  });

  let board = $derived(
    fitBoard(s.width, s.height, session.target.squaresX, session.target.squaresY, session.target.dictionary),
  );

  // Keep the target's mm sizes in step with the displayed board.
  $effect(() => {
    if (!board || !(s.pitchMm > 0)) return;
    const t = screenTarget(board, s.pitchMm);
    if (t.squareMm !== session.target.squareMm) session.target.squareMm = t.squareMm;
    if (t.markerMm !== session.target.markerMm) session.target.markerMm = t.markerMm;
  });

  let link = $derived(board ? screenLink(board) : "");
  let isLocal = $derived(/^(localhost|127\.|\[::1\])/.test(location.hostname));

  async function copy() {
    await navigator.clipboard.writeText(link);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }
</script>

<div class="form">
  <label>
    Display
    <select value={String(s.preset)} onchange={(e) => choosePreset(e.currentTarget.value)}>
      {#each SCREEN_PRESETS as p, i}<option value={String(i)}>{p.name}</option>{/each}
      <option value="custom">Monitor or other display…</option>
    </select>
  </label>
  {#if s.preset === "custom"}
    <div class="row">
      <label>Width (device px) <input type="number" min="200" bind:value={s.width} /></label>
      <label>Height (device px) <input type="number" min="200" bind:value={s.height} /></label>
    </div>
    <div class="row">
      <label>Pixel pitch (mm, from the spec sheet) <input type="number" min="0.01" step="0.0001" bind:value={s.pitchMm} oninput={() => (s.diagonalIn = 0)} /></label>
      <label>or diagonal (inches) <input type="number" min="1" step="0.1" value={s.diagonalIn || ""} oninput={(e) => setDiagonal(+e.currentTarget.value)} /></label>
    </div>
  {/if}
  <div class="row">
    <label>Squares across <input type="number" min="3" max="40" bind:value={session.target.squaresX} /></label>
    <label>Squares down <input type="number" min="3" max="40" bind:value={session.target.squaresY} /></label>
  </div>

  {#if board}
    <p class="small">
      Square <strong>{board.squarePx} px = {session.target.squareMm} mm</strong>, marker {board.markerPx} px = {session.target.markerMm} mm
      (pitch {s.pitchMm.toFixed(4)} mm). These sizes are set on the target automatically.
    </p>
    <div class="link">
      <input readonly value={link} onfocus={(e) => e.currentTarget.select()} aria-label="Link to open on the display" />
      <button type="button" onclick={copy}>{copied ? "Copied" : "Copy"}</button>
      <button type="button" onclick={() => window.open(link, "_blank", "popup")}>Open in new window</button>
    </div>
    {#if isLocal}
      <p class="callout warn small">
        This link uses <code>{location.host}</code>, which another device cannot open. For an iPad on the same
        network, start the dev server with <code>npm run dev:lan</code>, open this app on this computer at the
        network address Vite prints (for example <code>http://192.168.1.20:5173</code>), and the link will use it.
        Or use the deployed site. For a second monitor on this computer, the link works as is: open it, drag the
        window to that monitor and press Full screen.
      </p>
    {/if}
  {:else}
    <p class="error-text">That many squares do not fit on {s.width} × {s.height} pixels.</p>
  {/if}
</div>

<style>
  .link {
    display: flex;
    gap: 0.4rem;
  }
  .link input {
    flex: 1;
    min-width: 0;
    font-family: ui-monospace, monospace;
    font-size: 0.8rem;
  }
  .callout {
    display: block;
  }
</style>
