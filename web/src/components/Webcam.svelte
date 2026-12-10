<script lang="ts">
  // Live camera: highest resolution the browser offers, optional focus lock,
  // live corner overlay, and capture to a full-resolution JPEG.
  import { onDestroy } from "svelte";
  import { session } from "../lib/session.svelte";
  import { addImages } from "../lib/frames.svelte";
  import { vision } from "../lib/vision";

  let video = $state<HTMLVideoElement>();
  let overlay = $state<HTMLCanvasElement>();
  let stream: MediaStream | null = null;
  let running = $state(false);
  let error = $state<string | null>(null);
  let settings = $state<{ width: number; height: number; focus: string } | null>(null);
  let liveCorners = $state(0);
  let capturing = $state(false);
  let devices = $state<MediaDeviceInfo[]>([]);
  let deviceId = $state<string>("");
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function start() {
    error = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          width: { ideal: 4096 },
          height: { ideal: 2160 },
        },
        audio: false,
      });
      const track = stream.getVideoTracks()[0];
      let focus = "not adjustable in this browser";
      // Autofocus changes the intrinsics between frames. Lock it if the browser allows.
      const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { focusMode?: string[] };
      if (caps.focusMode?.includes("manual")) {
        try {
          await track.applyConstraints({ advanced: [{ focusMode: "manual" } as MediaTrackConstraintSet] });
          focus = "locked (manual)";
        } catch {
          focus = "could not lock";
        }
      } else if (caps.focusMode?.length) focus = `modes: ${caps.focusMode.join(", ")}`;
      const s = track.getSettings();
      settings = { width: s.width ?? 0, height: s.height ?? 0, focus };
      video!.srcObject = stream;
      await video!.play();
      running = true;
      devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
      deviceId ||= s.deviceId ?? "";
      loop();
    } catch (e) {
      error = (e as Error).name === "NotAllowedError" ? "Camera permission was denied." : String((e as Error).message ?? e);
      stop();
    }
  }

  function stop() {
    if (timer) clearTimeout(timer);
    timer = null;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    running = false;
    liveCorners = 0;
  }

  /** Detect a few times a second and draw the corners over the video. */
  async function loop() {
    if (!running || !video) return;
    try {
      const bmp = await createImageBitmap(video);
      const d = await vision.detect($state.snapshot(session.target), bmp);
      liveCorners = d.ids.length;
      if (overlay) {
        overlay.width = d.width;
        overlay.height = d.height;
        const ctx = overlay.getContext("2d")!;
        ctx.clearRect(0, 0, d.width, d.height);
        ctx.fillStyle = "#16a34a";
        const r = Math.max(2, d.width / 300);
        for (let k = 0; k < d.ids.length; k++) {
          ctx.beginPath();
          ctx.arc(d.corners[2 * k], d.corners[2 * k + 1], r, 0, 2 * Math.PI);
          ctx.fill();
        }
      }
    } catch {
      /* keep going */
    }
    if (running) timer = setTimeout(loop, 250);
  }

  async function capture() {
    if (!video || capturing) return;
    capturing = true;
    try {
      const canvas = new OffscreenCanvas(video.videoWidth, video.videoHeight);
      canvas.getContext("2d")!.drawImage(video, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.95 });
      const n = session.frames.filter((f) => f.source === "webcam").length + 1;
      await addImages([{ blob, name: `webcam_${String(n).padStart(2, "0")}.jpg`, source: "webcam" }]);
    } finally {
      capturing = false;
    }
  }

  function onKey(e: KeyboardEvent) {
    if (running && e.code === "Space" && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      capture();
    }
  }

  onDestroy(stop);
</script>

<svelte:window onkeydown={onKey} />

<div class="webcam">
  <div class="viewport" class:off={!running}>
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} playsinline muted></video>
    <canvas bind:this={overlay}></canvas>
    {#if !running}<div class="hint">Camera off</div>{/if}
  </div>
  <div class="controls">
    {#if running}
      <button class="primary" onclick={capture} disabled={capturing}>Capture (space)</button>
      <button onclick={stop}>Stop camera</button>
      <span class="muted small">{liveCorners} corners in view</span>
    {:else}
      <button onclick={start}>Start camera</button>
    {/if}
    {#if devices.length > 1}
      <select bind:value={deviceId} onchange={() => { stop(); start(); }}>
        {#each devices as d, i}<option value={d.deviceId}>{d.label || `Camera ${i + 1}`}</option>{/each}
      </select>
    {/if}
  </div>
  {#if settings}
    <p class="muted small">
      {settings.width} × {settings.height}, focus {settings.focus}.
      Browsers often downscale webcams; photos from the camera itself, uploaded, can be better.
    </p>
  {/if}
  {#if error}<p class="error-text">{error}</p>{/if}
</div>

<style>
  .viewport {
    position: relative;
    background: #111;
    border-radius: 4px;
    overflow: hidden;
    aspect-ratio: 4 / 3;
  }
  video,
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .viewport.off video {
    visibility: hidden;
  }
  .hint {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: #9aa3ab;
  }
  .controls {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    flex-wrap: wrap;
    margin-top: 0.6rem;
  }
</style>
