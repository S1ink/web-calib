<script lang="ts">
  // Live camera feed, undistorted on the GPU with the current calibration.
  import { onDestroy } from "svelte";
  import { lensModelFromName } from "../calib/models";
  import type { CalibrationOutput } from "../lib/calibration";
  import { cameraErrorText, cameraTimeout, closeCamera, listCameras, onVideoFrames, openCamera, type CameraChoice, type CameraInfo } from "../lib/camera";
  import { session } from "../lib/session.svelte";
  import { GlUndistorter } from "../lib/glUndistort";
  import { buildUndistortMap } from "../lib/undistort";

  let { result, model }: { result: CalibrationOutput; model: string } = $props();

  let video = $state<HTMLVideoElement>();
  let canvas = $state<HTMLCanvasElement>();
  let stream: MediaStream | null = null;
  let gl: GlUndistorter | null = null;
  let stopFrames: (() => void) | null = null;
  let running = $state(false);
  let error = $state<string | null>(null);
  let info = $state<CameraInfo | null>(null);
  let size = $state<[number, number] | null>(null);
  let devices = $state<CameraChoice[]>([]);
  // Default to the camera the frames were captured with.
  let deviceId = $state(session.camera?.deviceId ?? "");
  let starting = $state(false);
  let split = $state(0);
  let zoom = $state(1);
  let grid = $state(true);
  let fps = $state(0);
  let mapMs = $state(0);

  let calib = $derived(result.imageSize);
  let scale = $derived(size ? size[0] / calib[0] : 1);

  async function start() {
    if (starting) return;
    stop();
    starting = true;
    error = null;
    try {
      if (deviceId && !(await listCameras()).some((d) => d.deviceId === deviceId)) deviceId = "";
      // The calibration holds at the lens position the frames were captured at: go back to it.
      const same = !!session.camera && (!deviceId || deviceId === session.camera.deviceId);
      const label = devices.find((d) => d.deviceId === deviceId)?.label ?? "";
      const cam = await cameraTimeout(openCamera(deviceId || undefined, { width: calib[0], height: calib[1] }, same ? session.camera!.focusDistance : undefined), label);
      stream = cam.stream;
      info = cam.info;
      deviceId = cam.info.deviceId;
      video!.srcObject = stream;
      await cameraTimeout(video!.play(), cam.info.label);
      const w = video!.videoWidth, h = video!.videoHeight;
      if (Math.abs(w / h - calib[0] / calib[1]) > 0.01) {
        const which = session.camera ? ` The frames were captured with ${session.camera.label}.` : "";
        error = `${cam.info.label} gives ${w} × ${h}, but the calibration is for ${calib[0]} × ${calib[1]}: a different shape means a different part of the sensor, so the calibration does not apply. Pick the camera you calibrated with.${which}`;
        stop();
        return;
      }
      size = [w, h];
      gl ??= new GlUndistorter(canvas!);
      running = true;
      let frames = 0;
      let t0 = performance.now();
      stopFrames = onVideoFrames(video!, () => {
        if (!gl || !size) return;
        gl.draw(video!, size[0], size[1], split / 100);
        frames++;
        const t = performance.now();
        if (t - t0 > 1000) {
          fps = (frames * 1000) / (t - t0);
          frames = 0;
          t0 = t;
        }
      });
    } catch (e) {
      if ((e as Error).name !== "AbortError") error = cameraErrorText(e);
      stop();
    } finally {
      starting = false;
      // List the cameras even after a failure, so another one can be picked.
      devices = await listCameras().catch(() => devices);
    }
  }

  function stop() {
    stopFrames?.();
    stopFrames = null;
    closeCamera();
    stream = null;
    if (video) video.srcObject = null;
    running = false;
    fps = 0;
  }

  // Rebuild the map when the lens, the video size or the zoom changes (debounced for the slider).
  $effect(() => {
    const s = size, z = zoom, params = result.params, m = model, sc = scale;
    if (!s || !running) return;
    const timer = setTimeout(() => {
      const t = performance.now();
      const map = buildUndistortMap(lensModelFromName(m), params, s[0], s[1], sc, z);
      gl?.setMap(map);
      mapMs = performance.now() - t;
    }, 80);
    return () => clearTimeout(timer);
  });

  onDestroy(() => {
    stop();
    gl?.dispose();
  });
</script>

<div class="viewport" class:off={!running}>
  <!-- svelte-ignore a11y_media_has_caption -->
  <video bind:this={video} playsinline muted></video>
  <canvas bind:this={canvas} style:aspect-ratio="{calib[0]} / {calib[1]}"></canvas>
  {#if running}
    {#if grid}<div class="grid"></div>{/if}
    {#if split > 0}
      <div class="handle" style="left: {split}%"></div>
      <span class="tag left">Original</span>
    {/if}
    <span class="tag right">Undistorted</span>
  {:else}
    <div class="hint">Camera off</div>
  {/if}
</div>

<div class="controls">
  {#if running}
    <button type="button" onclick={stop}>Stop camera</button>
  {:else}
    <button type="button" class="primary" onclick={start} disabled={starting}>{starting ? "Starting…" : "Start live view"}</button>
  {/if}
  {#if devices.length > 1}
    <select bind:value={deviceId} onchange={start} disabled={starting} aria-label="Camera">
      {#each devices as d}<option value={d.deviceId}>{d.label}</option>{/each}
    </select>
  {/if}
  <label>
    Original
    <input type="range" min="0" max="100" step="1" bind:value={split} aria-label="Original/undistorted split" />
  </label>
  <label>
    Field of view
    <input type="range" min="0.3" max="1.5" step="0.01" bind:value={zoom} aria-label="Zoom" />
    <span class="small num">{zoom.toFixed(2)}×f</span>
  </label>
  <label><input type="checkbox" bind:checked={grid} /> Grid</label>
</div>

{#if error}<p class="error-text">{error}</p>{/if}
{#if running && size && info}
  <p class="muted small">
    {info.label}: {size[0]} × {size[1]}{scale !== 1 ? ` (calibration at ${calib[0]} × ${calib[1]}, scaled ${scale.toFixed(3)}×)` : ""},
    focus {info.focus}, {fps.toFixed(0)} fps, map built in {mapMs.toFixed(0)} ms.
  </p>
{/if}
<p class="muted small">
  Straight lines in the world should stay straight anywhere in the undistorted view (use the grid to judge), most
  of all near the edges. If they bend there, the model or the coverage of the calibration frames is not good
  enough there. Drag "Original" to compare. Below 1×f the view shows more of a wide lens's field of view; black
  areas are outside what the camera sees.
</p>

<style>
  .viewport {
    position: relative;
    background: #111;
    border-radius: 4px;
    overflow: hidden;
    line-height: 0;
    min-height: 120px;
  }
  video {
    display: none;
  }
  canvas {
    width: 100%;
    height: auto;
    display: block;
  }
  .viewport.off canvas {
    visibility: hidden;
  }
  .grid {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image:
      linear-gradient(to right, rgb(0 255 128 / 0.45) 1px, transparent 1px),
      linear-gradient(to bottom, rgb(0 255 128 / 0.45) 1px, transparent 1px);
    background-size: 10% 12.5%;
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
  .hint {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: #9aa3ab;
    line-height: 1.4;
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
  .controls {
    display: flex;
    gap: 1rem;
    align-items: center;
    flex-wrap: wrap;
    margin-top: 0.6rem;
  }
  .num {
    font-variant-numeric: tabular-nums;
  }
</style>
