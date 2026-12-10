<script lang="ts">
  // Live camera: the camera's largest mode, optional focus lock, live corner
  // overlay, capture to a full-resolution JPEG, and capture guidance: what each
  // view would add to the calibration, where to put the board next, and
  // auto-capture of views that help.
  import { onDestroy } from "svelte";
  import { includedFrames, session, solveKey, usableFrames, MIN_CORNERS } from "../lib/session.svelte";
  import { addImages, solve, solverInput, MIN_FRAMES } from "../lib/frames.svelte";
  import { guide } from "../lib/guide";
  import { cornerPosition } from "../lib/target";
  import { captureHints, coverageCells, ninth, regionName } from "../lib/captureGuide";
  import type { ViewEvaluation } from "../calib/guidance";
  import type { CalibrationOutput } from "../lib/calibration";
  import { vision } from "../lib/vision";
  import { cameraErrorText, closeCamera, listCameras, openCamera, type CameraChoice, type CameraInfo } from "../lib/camera";

  let video = $state<HTMLVideoElement>();
  let overlay = $state<HTMLCanvasElement>();
  let stream: MediaStream | null = null;
  let running = $state(false);
  let error = $state<string | null>(null);
  let settings = $state<CameraInfo | null>(null);
  let starting = $state(false);
  let liveCorners = $state(0);
  let capturing = $state(false);
  let devices = $state<CameraChoice[]>([]);
  let deviceId = $state<string>("");
  let timer: ReturnType<typeof setTimeout> | null = null;

  // ---- guidance ----
  let autoCapture = $state(true);
  /** Capture a view automatically when it would cut the lens uncertainty by at least this much. */
  const MIN_GAIN = 0.05;
  /** Before there is a calibration: when at least this share of the board lands on new parts of the image. */
  const MIN_NEW_COVERAGE = 0.3;
  let live = $state<{ steady: boolean; ev: ViewEvaluation | null; newCoverage: number; reason: string } | null>(null);
  let guideKey = $state("");
  let lastCapture = 0;
  let prev: Map<number, [number, number]> | null = null;
  let flash = $state(false);

  // The calibration the live view is scored against: the latest solve, if it is current and for this camera's size.
  let r = $derived(session.result);
  let resultCurrent = $derived(!!r && session.resultKey === solveKey());
  let sameSize = $derived(!!r && !!video && running && r.imageSize[0] === video.videoWidth && r.imageSize[1] === video.videoHeight);
  $effect(() => {
    const key = session.resultKey;
    if (!r || !resultCurrent || !sameSize || key === guideKey) return;
    // Plain data: a reactive proxy cannot be posted to a worker.
    const res = $state.snapshot(r) as CalibrationOutput;
    const frames = res.frameIds.map((id) => session.frames.find((f) => f.id === id)!);
    if (frames.some((f) => !f)) return;
    guide.setResult(
      {
        key,
        model: res.model,
        params: res.params,
        poses: res.poses,
        inliers: res.inliers,
        imageSize: res.imageSize,
        sigma: res.rms / Math.SQRT2,
        views: solverInput(frames).views,
      },
      (k, _before, err) => {
        if (err) console.warn("Capture guidance unavailable:", err);
        guideKey = err ? "" : k;
      },
    );
  });
  // Keep the calibration current while capturing, so each new view is scored against all the others.
  $effect(() => {
    if (!running || session.solving) return;
    if (session.frames.some((f) => f.status === "detecting")) return;
    if (includedFrames().length >= MIN_FRAMES && session.resultKey !== solveKey()) solve();
  });
  let guideReady = $derived(guideKey !== "" && guideKey === session.resultKey && resultCurrent && sameSize);

  let hints = $derived(
    captureHints({
      frames: usableFrames(),
      // The last solve for this camera, even while the next one runs: the map moves little per view.
      result: sameSize ? r : null,
      target: session.target,
      minFrames: MIN_FRAMES,
    }),
  );
  let aim = $derived(hints.find((h) => h.region !== undefined)?.region);

  async function start() {
    if (starting) return;
    stop();
    starting = true;
    error = null;
    try {
      const cam = await openCamera(deviceId || undefined);
      stream = cam.stream;
      settings = cam.info;
      deviceId = cam.info.deviceId;
      video!.srcObject = stream;
      await video!.play();
      running = true;
      loop();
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
    if (timer) clearTimeout(timer);
    timer = null;
    live = null;
    prev = null;
    closeCamera();
    stream = null;
    if (video) video.srcObject = null;
    running = false;
    liveCorners = 0;
  }

  /**
   * Detect a few times a second: draw the corners and the region to aim for,
   * score the view (what it would add to the calibration), and auto-capture
   * views that help while the board is held still.
   */
  async function loop() {
    if (!running || !video) return;
    try {
      const bmp = await createImageBitmap(video);
      const target = $state.snapshot(session.target);
      const d = await vision.detect(target, bmp);
      liveCorners = d.ids.length;
      // Held still? Median corner movement since the last detection.
      const now = new Map<number, [number, number]>();
      d.ids.forEach((id, k) => now.set(id, [d.corners[2 * k], d.corners[2 * k + 1]]));
      const moves: number[] = [];
      if (prev) for (const [id, c] of now) { const q = prev.get(id); if (q) moves.push(Math.hypot(c[0] - q[0], c[1] - q[1])); }
      moves.sort((a, b) => a - b);
      const steady = moves.length >= MIN_CORNERS && moves[Math.floor(moves.length / 2)] < Math.max(0.75, d.width / 2000);
      prev = now;

      let ev: ViewEvaluation | null = null;
      let newCoverage = 0;
      let reason = "";
      if (d.ids.length >= MIN_CORNERS) {
        if (guideReady) {
          const obj = new Float64Array(d.ids.length * 3);
          d.ids.forEach((id, k) => obj.set(cornerPosition(target, id), 3 * k));
          ev = await guide.evaluate({ obj, img: Float64Array.from(d.corners) });
        }
        const have = new Set<number>();
        for (const f of usableFrames()) for (const c of coverageCells(f.corners, f.width, f.height)) have.add(c);
        const cand = coverageCells(d.corners, d.width, d.height);
        newCoverage = cand.size ? [...cand].filter((c) => !have.has(c)).length / cand.size : 0;
      }
      // Auto-capture: with a calibration, when the view cuts the uncertainty enough; before one, when it covers new ground.
      const needCalibration = includedFrames().length >= MIN_FRAMES;
      const useful = needCalibration ? !!ev && ev.gain >= MIN_GAIN : usableFrames().length === 0 || newCoverage >= MIN_NEW_COVERAGE;
      if (d.ids.length < MIN_CORNERS) reason = "No board in view.";
      else if (needCalibration && !guideReady) reason = "Updating the calibration…";
      else if (!useful) reason = needCalibration ? "This view adds little: move the board or tilt it." : "Mostly covers parts of the image you already have.";
      else if (!steady) reason = "Hold the board still…";
      else reason = "Good view.";
      live = { steady, ev, newCoverage, reason };
      // Not while the last capture is still being detected or solved: it must count before the next is judged.
      const busy = session.solving || session.frames.some((f) => f.status === "detecting");
      if (autoCapture && useful && steady && !capturing && !busy && performance.now() - lastCapture > 1500 && (!needCalibration || guideReady)) {
        lastCapture = performance.now();
        await capture();
        flash = true;
        setTimeout(() => (flash = false), 250);
      }
      draw(d, steady);
    } catch {
      /* keep going */
    }
    if (running) timer = setTimeout(loop, 200);
  }

  function draw(d: { width: number; height: number; ids: ArrayLike<number>; corners: ArrayLike<number> }, steady: boolean) {
    if (!overlay) return;
    overlay.width = d.width;
    overlay.height = d.height;
    const ctx = overlay.getContext("2d")!;
    ctx.clearRect(0, 0, d.width, d.height);
    // The region to aim for
    if (aim !== undefined) {
      const x = ((aim % 3) * d.width) / 3, y = (Math.floor(aim / 3) * d.height) / 3;
      ctx.fillStyle = "rgb(250 204 21 / 0.14)";
      ctx.fillRect(x, y, d.width / 3, d.height / 3);
      ctx.strokeStyle = "rgb(250 204 21 / 0.9)";
      ctx.lineWidth = Math.max(2, d.width / 400);
      ctx.setLineDash([d.width / 80, d.width / 120]);
      ctx.strokeRect(x + ctx.lineWidth, y + ctx.lineWidth, d.width / 3 - 2 * ctx.lineWidth, d.height / 3 - 2 * ctx.lineWidth);
      ctx.setLineDash([]);
      ctx.fillStyle = "rgb(250 204 21)";
      ctx.font = `600 ${Math.round(d.width / 45)}px system-ui, sans-serif`;
      ctx.fillText(`Aim here (${regionName(aim)})`, x + d.width / 60, y + d.width / 25);
    }
    ctx.fillStyle = steady ? "#16a34a" : "#f59e0b";
    const r = Math.max(2, d.width / 300);
    for (let k = 0; k < d.ids.length; k++) {
      ctx.beginPath();
      ctx.arc(d.corners[2 * k], d.corners[2 * k + 1], r, 0, 2 * Math.PI);
      ctx.fill();
    }
  }

  async function capture() {
    if (!video || capturing) return;
    capturing = true;
    try {
      const canvas = new OffscreenCanvas(video.videoWidth, video.videoHeight);
      canvas.getContext("2d")!.drawImage(video, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.95 });
      if (settings) session.camera = { deviceId: settings.deviceId, label: settings.label, width: video.videoWidth, height: video.videoHeight };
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
    {#if flash}<div class="flash"></div>{/if}
    {#if running && live}
      <div class="hud" class:good={live.reason === "Good view."}>
        {#if live.ev}
          Tilt {Math.round(live.ev.tiltDeg)}° · {Math.round(live.ev.distance)} mm ·
          <strong>{live.ev.gain >= 0.005 ? `−${Math.round(live.ev.gain * 100)}% uncertainty` : "no gain"}</strong>
        {:else if liveCorners >= MIN_CORNERS}
          {Math.round(live.newCoverage * 100)}% on new ground
        {/if}
        <span>{live.reason}</span>
      </div>
    {/if}
    {#if !running}<div class="hint">Camera off</div>{/if}
  </div>
  <div class="controls">
    {#if running}
      <button class="primary" onclick={capture} disabled={capturing}>Capture (space)</button>
      <button onclick={stop}>Stop camera</button>
      <span class="muted small">{liveCorners} corners in view</span>
      <label class="small check" title="Capture a view when it would improve the calibration (or, before there is one, cover new parts of the image) and the board is held still">
        <input type="checkbox" bind:checked={autoCapture} /> Auto-capture useful views
      </label>
    {:else}
      <button onclick={start} disabled={starting}>{starting ? "Starting…" : "Start camera"}</button>
    {/if}
    {#if devices.length > 1}
      <select bind:value={deviceId} onchange={start} disabled={starting} aria-label="Camera">
        {#each devices as d}<option value={d.deviceId}>{d.label}</option>{/each}
      </select>
    {/if}
  </div>
  {#if settings}
    <p class="muted small">
      {settings.label}: {settings.width} × {settings.height} (its largest mode), focus {settings.focus}.
      Browsers often downscale webcams; photos from the camera itself, uploaded, can be better.
    </p>
  {/if}
  {#if error}<p class="error-text">{error}</p>{/if}
  {#if running && hints.length}
    <ul class="hints small">
      {#each hints as h}<li>{h.text}</li>{/each}
    </ul>
  {/if}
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
  .hud {
    position: absolute;
    left: 8px;
    bottom: 8px;
    max-width: calc(100% - 16px);
    padding: 5px 9px;
    border-radius: 4px;
    background: rgb(0 0 0 / 0.65);
    color: #fff;
    font-size: 13px;
    line-height: 1.4;
    pointer-events: none;
  }
  .hud span {
    display: block;
    color: #d1d5db;
  }
  .hud.good span {
    color: #86efac;
  }
  .flash {
    position: absolute;
    inset: 0;
    background: rgb(255 255 255 / 0.35);
    pointer-events: none;
  }
  label.check {
    flex-direction: row;
    align-items: center;
    gap: 0.35rem;
  }
  .hints {
    margin: 0.6rem 0 0;
    padding-left: 1.2rem;
  }
  .hints li + li {
    margin-top: 0.2rem;
  }
  .controls {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    flex-wrap: wrap;
    margin-top: 0.6rem;
  }
</style>
