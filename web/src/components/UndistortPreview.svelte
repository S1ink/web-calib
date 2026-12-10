<script lang="ts">
  // Before/after slider: the original frame on the left of the handle, the
  // undistorted image (same K) on the right.
  import { lensModelFromName } from "../calib/models";
  import type { CalibrationOutput } from "../lib/calibration";
  import type { Frame } from "../lib/session.svelte";
  import { buildUndistortMap, remap } from "../lib/undistort";

  let { frames, result, model }: { frames: Frame[]; result: CalibrationOutput; model: string } = $props();

  let frameId = $state<number | null>(null);
  let split = $state(50);
  let before = $state<HTMLCanvasElement>();
  let after = $state<HTMLCanvasElement>();
  let busy = $state(false);
  let ms = $state(0);
  const MAX_W = 1600;

  let frame = $derived(frames.find((f) => f.id === frameId) ?? frames[0]);
  $effect(() => {
    if (frame && frame.id !== frameId) frameId = frame.id;
  });

  $effect(() => {
    const f = frame;
    const r = result;
    if (!f || !before || !after) return;
    let cancelled = false;
    busy = true;
    (async () => {
      const scale = Math.min(1, MAX_W / f.width);
      const w = Math.round(f.width * scale), h = Math.round(f.height * scale);
      const bmp = await createImageBitmap(f.blob, { resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
      if (cancelled) return bmp.close();
      for (const c of [before!, after!]) { c.width = w; c.height = h; }
      const bctx = before!.getContext("2d", { willReadFrequently: true })!;
      bctx.drawImage(bmp, 0, 0);
      bmp.close();
      const t0 = performance.now();
      const src = bctx.getImageData(0, 0, w, h);
      const map = buildUndistortMap(lensModelFromName(model), r.params, w, h, scale);
      const dst = new ImageData(w, h);
      remap(src, map, dst);
      after!.getContext("2d")!.putImageData(dst, 0, 0);
      ms = performance.now() - t0;
      busy = false;
    })();
    return () => (cancelled = true);
  });
</script>

<div class="controls">
  <label>
    Frame
    <select bind:value={frameId}>
      {#each frames as f}<option value={f.id}>{f.name}</option>{/each}
    </select>
  </label>
  <span class="muted small">{busy ? "Undistorting…" : `undistorted in ${ms.toFixed(0)} ms`}. Drag the handle.</span>
</div>
<div class="compare">
  <canvas bind:this={before}></canvas>
  <canvas bind:this={after} style="clip-path: inset(0 0 0 {split}%)"></canvas>
  <div class="handle" style="left: {split}%"></div>
  <input type="range" min="0" max="100" step="0.1" bind:value={split} aria-label="Before/after split" />
  <span class="tag left">Original</span>
  <span class="tag right">Undistorted</span>
</div>
<p class="muted small">Straight lines in the world (the board's edges) should be straight on the right. Same focal length as the lens at its centre, so the corners of a wide lens are cropped (the live view below can zoom out).</p>

<style>
  .controls {
    display: flex;
    gap: 1rem;
    align-items: center;
    margin-bottom: 0.6rem;
    flex-wrap: wrap;
  }
  .compare {
    position: relative;
    line-height: 0;
    background: #111;
    border-radius: 4px;
    overflow: hidden;
  }
  canvas {
    width: 100%;
    height: auto;
  }
  canvas + canvas {
    position: absolute;
    inset: 0;
  }
  .handle {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: #fff;
    box-shadow: 0 0 0 1px rgb(0 0 0 / 0.4);
    pointer-events: none;
  }
  input[type="range"] {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: ew-resize;
    margin: 0;
  }
  .tag {
    position: absolute;
    top: 8px;
    font-size: 12px;
    line-height: 1;
    padding: 4px 6px;
    background: rgb(0 0 0 / 0.6);
    color: #fff;
    border-radius: 3px;
    pointer-events: none;
  }
  .tag.left {
    left: 8px;
  }
  .tag.right {
    right: 8px;
  }
</style>
