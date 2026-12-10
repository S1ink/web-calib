<script lang="ts">
  // Full-screen ChArUco target for an iPad or spare monitor, drawn in whole
  // device pixels. Opened from the link the Target step makes (#screen=...).
  import { onDestroy, onMount } from "svelte";
  import { DICTIONARIES, type BoardLayout } from "../lib/target";
  import type { ScreenBoard } from "../lib/screen";
  import { vision } from "../lib/vision";

  let { board }: { board: ScreenBoard } = $props();

  let canvas = $state<HTMLCanvasElement>();
  let layout = $state<BoardLayout | null>(null);
  let error = $state<string | null>(null);
  let device = $state({ w: 0, h: 0, dpr: 1 });
  let showInfo = $state(true);
  let wakeLock: WakeLockSentinel | null = null;
  let wakeStatus = $state("off");

  let fits = $derived(
    device.w >= board.squaresX * board.squarePx && device.h >= board.squaresY * board.squarePx,
  );

  onMount(async () => {
    try {
      // Unit-less sizes: only the marker/square ratio matters for the layout.
      layout = await vision.layout({
        squaresX: board.squaresX,
        squaresY: board.squaresY,
        dictionary: board.dictionary,
        squareMm: board.squarePx,
        markerMm: board.markerPx,
      });
    } catch (e) {
      error = String((e as Error).message ?? e);
    }
  });

  // Track the canvas size in exact device pixels.
  $effect(() => {
    if (!canvas) return;
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      const dpr = window.devicePixelRatio || 1;
      const box = e.devicePixelContentBoxSize?.[0];
      device = {
        w: box ? box.inlineSize : Math.round(e.contentRect.width * dpr),
        h: box ? box.blockSize : Math.round(e.contentRect.height * dpr),
        dpr,
      };
    });
    try {
      ro.observe(canvas, { box: "device-pixel-content-box" });
    } catch {
      ro.observe(canvas);
    }
    return () => ro.disconnect();
  });

  $effect(() => {
    if (!canvas || !layout || !device.w) return;
    draw(canvas, layout, device.w, device.h);
  });

  function draw(c: HTMLCanvasElement, l: BoardLayout, W: number, H: number) {
    c.width = W;
    c.height = H;
    const ctx = c.getContext("2d")!;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    const sq = board.squarePx;
    const ox = Math.floor((W - board.squaresX * sq) / 2);
    const oy = Math.floor((H - board.squaresY * sq) / 2);
    ctx.fillStyle = "#000";
    for (const [col, row] of l.black) ctx.fillRect(ox + col * sq, oy + row * sq, sq, sq);
    const n = l.cellsPerSide;
    const cell = board.markerPx / n;
    const inset = (sq - board.markerPx) / 2;
    for (const m of l.markers)
      for (let i = 0; i < n; i++)
        for (let j = 0; j < n; j++)
          if (m.cells[i * n + j]) ctx.fillRect(ox + m.col * sq + inset + j * cell, oy + m.row * sq + inset + i * cell, cell, cell);
  }

  async function fullscreen() {
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> };
    try {
      if (el.requestFullscreen) await el.requestFullscreen();
      else await el.webkitRequestFullscreen?.();
    } catch {
      /* not allowed here (e.g. iPhone); the page still works */
    }
    await keepAwake();
  }

  async function keepAwake() {
    if (!("wakeLock" in navigator)) {
      wakeStatus = "not supported (needs HTTPS)";
      return;
    }
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeStatus = "on";
      wakeLock.addEventListener("release", () => (wakeStatus = "off"));
    } catch {
      wakeStatus = "refused";
    }
  }

  onDestroy(() => wakeLock?.release());
</script>

<svelte:document onvisibilitychange={() => document.visibilityState === "visible" && wakeStatus === "off" && wakeLock && keepAwake()} />

<div class="screen" role="presentation" onclick={() => (showInfo = !showInfo)}>
  <canvas bind:this={canvas}></canvas>
  {#if showInfo || error || (device.w && !fits)}
    <div class="info" role="dialog" aria-label="Screen target info" tabindex="-1" onclick={(e) => e.stopPropagation()} onkeydown={() => {}}>
      <strong>Calibration target</strong>
      <p>
        ChArUco {board.squaresX} × {board.squaresY}, {board.dictionary} ({DICTIONARIES[board.dictionary].bits}×{DICTIONARIES[board.dictionary].bits} markers),
        square {board.squarePx} px, marker {board.markerPx} px.
      </p>
      <p class="muted">
        This screen: {device.w} × {device.h} device pixels at {device.dpr}× scaling.
        {#if device.dpr % 1 !== 0}Fractional scaling may blur edges slightly; that is fine.{/if}
      </p>
      {#if device.w && !fits}
        <p class="warn">The board does not fit on this screen at this size. Rotate the device, or make the link for this screen's resolution.</p>
      {/if}
      {#if !layout && !error}<p>Loading pattern…</p>{/if}
      {#if error}<p class="warn">{error}</p>{/if}
      <div class="row">
        <button onclick={fullscreen}>Full screen</button>
        <button onclick={() => (showInfo = false)}>Hide</button>
      </div>
      <p class="muted small">
        Tap anywhere to show or hide this. Screen awake lock: {wakeStatus}. Turn the brightness down until white is not
        clipped in the camera image, and avoid reflections of lights in the glass.
      </p>
    </div>
  {/if}
</div>

<style>
  .screen {
    position: fixed;
    inset: 0;
    background: #fff;
    cursor: none;
  }
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
  }
  .info {
    position: absolute;
    left: 50%;
    bottom: 1.5rem;
    transform: translateX(-50%);
    width: min(560px, 92vw);
    background: rgb(20 24 28 / 0.92);
    color: #f2f4f6;
    border-radius: 10px;
    padding: 1rem 1.1rem;
    font-size: 0.92rem;
    cursor: default;
  }
  .info p {
    margin: 0.4rem 0;
  }
  .info .muted {
    color: #b8c0c8;
  }
  .warn {
    color: #fbbf77;
  }
  .row {
    display: flex;
    gap: 0.5rem;
    margin: 0.6rem 0;
  }
</style>
