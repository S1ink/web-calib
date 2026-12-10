<script lang="ts">
  // Live camera: the camera's largest mode, focus lock, capture to a
  // full-resolution JPEG, and capture guidance. A planner proposes the next
  // board pose (position, size and tilt that would cut the lens uncertainty
  // most) and draws it as a ghost outline over the video; the live board's
  // outline shows how close it is. Views are captured automatically when they
  // match the target or would help nearly as much, while the board is
  // reasonably still. A large view fills the window, with the captured
  // corners overlaid.
  import { onDestroy } from "svelte";
  import { includedFrames, session, solveKey, usableFrames, MIN_CORNERS } from "../lib/session.svelte";
  import { addImages, solve, solverInput, MIN_FRAMES } from "../lib/frames.svelte";
  import { boardGeometry, describeTarget, guide, outlineDistance, type Evaluation, type GuideReady } from "../lib/guide";
  import { cornerPosition } from "../lib/target";
  import { ninth, regionName } from "../lib/captureGuide";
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
  let videoSize = $state<[number, number] | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  // ---- view options ----
  let large = $state(false);
  let showCoverage = $state(true);

  // ---- guidance ----
  let autoCapture = $state(true);
  /** Live board within this fraction of the image diagonal of the target outline (mean corner distance) counts as on target. */
  const MATCH = 0.06;
  /** Held still enough: median corner speed below this fraction of the image width per second (hand-held is fine). */
  const STILL = 0.025;
  /** Detect on frames at most this wide while live (captures are detected at full resolution). */
  const LIVE_WIDTH = 1600;
  let plan = $state<GuideReady | null>(null);
  let targetIdx = $state(0);
  let guideKey = $state("");
  let live = $state<{ steady: boolean; eval: Evaluation | null; dist: number; reason: string; good: boolean } | null>(null);
  let lastCapture = 0;
  let prev: { t: number; pts: Map<number, [number, number]> } | null = null;
  /** Corners of the last capture, to avoid capturing the same pose twice. */
  let lastPts: Map<number, [number, number]> | null = null;
  let flash = $state(false);

  // What the guidance is computed from: the latest calibration if it is for this camera's size and current,
  // otherwise (fewer than MIN_FRAMES views, or another camera) a rough default lens and the views so far.
  let r = $derived(session.result);
  let sizeOk = $derived(!!r && !!videoSize && r.imageSize[0] === videoSize[0] && r.imageSize[1] === videoSize[1]);
  let enough = $derived(includedFrames().length >= MIN_FRAMES);
  let detecting = $derived(session.frames.some((f) => f.status === "detecting"));
  let wantKey = $derived.by(() => {
    if (!running || !videoSize) return "";
    if (sizeOk && enough) return session.resultKey === solveKey() ? `result:${session.resultKey}` : guideKey; // keep the last plan while re-solving
    if (detecting) return guideKey;
    const ids = usableFrames().filter((f) => f.width === videoSize![0] && f.height === videoSize![1]).map((f) => f.id);
    return `nominal:${videoSize.join("x")}:${ids.join(",")}:${JSON.stringify(session.target)}`;
  });
  $effect(() => {
    const key = wantKey;
    if (!key || key === guideKey) return;
    guideKey = key;
    const target = $state.snapshot(session.target);
    const board = boardGeometry(target);
    const done = (res: GuideReady) => {
      if (res.key !== guideKey) return;
      if (res.error) console.warn("Capture guidance unavailable:", res.error);
      plan = res;
      targetIdx = 0;
    };
    if (key.startsWith("result:")) {
      // Plain data: a reactive proxy cannot be posted to a worker.
      const res = $state.snapshot(r) as CalibrationOutput;
      const frames = res.frameIds.map((id) => session.frames.find((f) => f.id === id)!);
      if (frames.some((f) => !f)) return;
      guide.setResult(
        { key, model: res.model, params: res.params, poses: res.poses, inliers: res.inliers, imageSize: res.imageSize, sigma: res.rms / Math.SQRT2, views: solverInput(frames).views, board },
        done,
      );
    } else {
      const frames = usableFrames().filter((f) => f.width === videoSize![0] && f.height === videoSize![1]);
      guide.setResult(
        { key, nominal: true, model: "opencv5", params: [], imageSize: [videoSize![0], videoSize![1]], sigma: 0.3, views: frames.length ? solverInput(frames).views : [], board },
        done,
      );
    }
  });
  // Keep the calibration current while capturing, so each new view is planned and scored against all the others.
  $effect(() => {
    if (!running || session.solving || detecting) return;
    if (enough && session.resultKey !== solveKey()) solve();
  });
  let guideReady = $derived(!!plan && plan.key === guideKey && !plan.error);
  let target = $derived(guideReady && plan!.targets.length ? plan!.targets[targetIdx % plan!.targets.length] : null);
  let instruction = $derived.by(() => {
    if (!target || !videoSize) return "";
    const q = target.quad;
    const cx = (q[0] + q[2] + q[4] + q[6]) / 4, cy = (q[1] + q[3] + q[5] + q[7]) / 4;
    return describeTarget(target, videoSize, regionName(ninth(cx, cy, videoSize[0], videoSize[1])));
  });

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
      videoSize = [video!.videoWidth, video!.videoHeight];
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
   * Detect a few times a second on a reduced frame: score the view, compare it
   * with the target pose, auto-capture, and draw.
   */
  async function loop() {
    if (!running || !video) return;
    try {
      const vw = video.videoWidth, vh = video.videoHeight;
      const s = Math.min(1, LIVE_WIDTH / vw);
      const bmp = await createImageBitmap(video, { resizeWidth: Math.round(vw * s), resizeHeight: Math.round(vh * s), resizeQuality: "medium" });
      const board = $state.snapshot(session.target);
      const det = await vision.detect(board, bmp);
      const sx = vw / det.width, sy = vh / det.height;
      const ids = Array.from(det.ids);
      const corners = Array.from(det.corners, (c, k) => c * (k % 2 ? sy : sx));
      liveCorners = ids.length;
      // Held still enough? Median corner speed since the last detection.
      const now = performance.now();
      const pts = new Map<number, [number, number]>();
      ids.forEach((id, k) => pts.set(id, [corners[2 * k], corners[2 * k + 1]]));
      const moves: number[] = [];
      if (prev) for (const [id, c] of pts) { const q = prev.pts.get(id); if (q) moves.push(Math.hypot(c[0] - q[0], c[1] - q[1])); }
      moves.sort((a, b) => a - b);
      const speed = moves.length && prev ? moves[Math.floor(moves.length / 2)] / ((now - prev.t) / 1000) : Infinity;
      const steady = moves.length >= MIN_CORNERS && speed < STILL * vw;
      prev = { t: now, pts };

      let ev: Evaluation | null = null;
      if (ids.length >= MIN_CORNERS && guideReady) {
        const obj = new Float64Array(ids.length * 3);
        ids.forEach((id, k) => obj.set(cornerPosition(board, id), 3 * k));
        ev = await guide.evaluate({ obj, img: Float64Array.from(corners) });
      }
      const tgt = target;
      const dist = ev?.outline && tgt ? outlineDistance(ev.outline.quad, tgt.quad, [vw, vh]) : Infinity;
      const onTarget = dist < MATCH;
      const bestGain = plan?.targets[0]?.gain ?? 0;
      // Useful: on the target, or (anywhere) nearly as useful as the best planned pose.
      const useful = onTarget || (!!ev?.ev && ev.ev.gain >= Math.max(0.01, 0.5 * bestGain));
      let reason: string;
      if (ids.length < MIN_CORNERS) reason = "No board in view.";
      else if (!guideReady) reason = "Planning…";
      else if (!ev?.ev) reason = "Only part of the board: show at least 3 rows and 3 columns of corners.";
      else if (useful && !steady) reason = onTarget ? "On target: hold it there…" : "Useful view: hold it there…";
      else if (useful) reason = "Good view.";
      else reason = tgt ? "Move the board onto the outline." : "This view adds little: move or tilt the board.";
      live = { steady, eval: ev, dist, reason, good: useful && steady };
      // Not while the last capture is still being detected or solved: it must count before the next is judged.
      const busy = session.solving || session.frames.some((f) => f.status === "detecting");
      if (autoCapture && useful && steady && !capturing && !busy && now - lastCapture > 1200 && !samePose(pts, vw)) {
        lastCapture = now;
        lastPts = pts;
        await capture();
        flash = true;
        setTimeout(() => (flash = false), 250);
      }
      draw(vw, vh, ids, corners, ev, onTarget);
    } catch {
      /* keep going */
    }
    if (running) timer = setTimeout(loop, 120);
  }

  /** Is the board where it was at the last capture (most corners within 1% of the image width)? */
  function samePose(pts: Map<number, [number, number]>, w: number): boolean {
    if (!lastPts) return false;
    const d: number[] = [];
    for (const [id, c] of pts) {
      const q = lastPts.get(id);
      if (q) d.push(Math.hypot(c[0] - q[0], c[1] - q[1]));
    }
    if (d.length < pts.size / 2) return false;
    d.sort((a, b) => a - b);
    return d[Math.floor(d.length / 2)] < 0.01 * w;
  }

  function poly(ctx: CanvasRenderingContext2D, p: ArrayLike<number>) {
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    for (let k = 2; k < p.length; k += 2) ctx.lineTo(p[k], p[k + 1]);
    ctx.closePath();
  }

  function draw(w: number, h: number, ids: number[], corners: number[], ev: Evaluation | null, onTarget: boolean) {
    if (!overlay) return;
    if (overlay.width !== w || overlay.height !== h) {
      overlay.width = w;
      overlay.height = h;
    }
    const ctx = overlay.getContext("2d")!;
    ctx.clearRect(0, 0, w, h);
    const lw = Math.max(2, w / 400);
    if (showCoverage) {
      // Captured corners, and the parts of the image no capture has reached yet.
      const C = 8, R = 6, count = new Array(C * R).fill(0);
      ctx.fillStyle = "rgb(56 189 248 / 0.55)";
      const rr = Math.max(1.5, w / 700);
      for (const f of usableFrames()) {
        if (f.width !== w || f.height !== h) continue;
        for (let k = 0; k < f.corners.length / 2; k++) {
          const x = f.corners[2 * k], y = f.corners[2 * k + 1];
          count[Math.min(R - 1, Math.floor((R * y) / h)) * C + Math.min(C - 1, Math.floor((C * x) / w))]++;
          ctx.fillRect(x - rr, y - rr, 2 * rr, 2 * rr);
        }
      }
      ctx.fillStyle = "rgb(249 115 22 / 0.16)";
      count.forEach((n, i) => {
        if (n === 0) ctx.fillRect(((i % C) * w) / C, (Math.floor(i / C) * h) / R, w / C, h / R);
      });
    }
    // The target pose: a ghost of the board where it should go.
    if (target) {
      poly(ctx, target.outline);
      ctx.fillStyle = onTarget ? "rgb(34 197 94 / 0.18)" : "rgb(250 204 21 / 0.12)";
      ctx.fill();
      ctx.setLineDash([w / 70, w / 110]);
      ctx.lineWidth = 1.5 * lw;
      ctx.strokeStyle = onTarget ? "rgb(34 197 94)" : "rgb(250 204 21)";
      ctx.stroke();
      ctx.setLineDash([]);
      // Mark the edge that should be farthest away, thicker
      const q = target.quad;
      const far = target.tiltY > 0 ? [1, 2] : target.tiltY < 0 ? [3, 0] : target.tiltX > 0 ? [2, 3] : target.tiltX < 0 ? [0, 1] : null;
      if (far) {
        ctx.beginPath();
        ctx.moveTo(q[2 * far[0]], q[2 * far[0] + 1]);
        ctx.lineTo(q[2 * far[1]], q[2 * far[1] + 1]);
        ctx.lineWidth = 4 * lw;
        ctx.stroke();
        ctx.fillStyle = ctx.strokeStyle;
        ctx.font = `600 ${Math.round(w / 55)}px system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.fillText("far edge", (q[2 * far[0]] + q[2 * far[1]]) / 2, (q[2 * far[0] + 1] + q[2 * far[1] + 1]) / 2 - 2 * lw);
        ctx.textAlign = "start";
      }
    }
    // The live board, as the calibration sees it
    if (ev?.outline) {
      poly(ctx, ev.outline.outline);
      ctx.lineWidth = lw;
      ctx.strokeStyle = onTarget ? "rgb(34 197 94)" : "rgb(255 255 255 / 0.85)";
      ctx.stroke();
    }
    ctx.fillStyle = live?.steady ? "#16a34a" : "#f59e0b";
    const r = Math.max(2, w / 320);
    for (let k = 0; k < ids.length; k++) {
      ctx.beginPath();
      ctx.arc(corners[2 * k], corners[2 * k + 1], r, 0, 2 * Math.PI);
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
    if (!running || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.code === "Space") {
      e.preventDefault();
      capture();
    } else if (e.code === "Escape" && large) large = false;
    else if (e.code === "KeyN" && plan?.targets.length) targetIdx++;
  }

  onDestroy(stop);
</script>

<svelte:window onkeydown={onKey} />

<div class="webcam" class:large>
  {#if running && instruction}
    <p class="banner">
      <strong>Next:</strong> {instruction}
      <span class="sub">Match the yellow outline; its thick edge goes farthest from the camera. “Other target” (N) shows another.</span>
    </p>
  {/if}
  <div class="viewport" class:off={!running}>
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} playsinline muted></video>
    <canvas bind:this={overlay}></canvas>
    {#if flash}<div class="flash"></div>{/if}
    {#if running && live}
      <div class="hud" class:good={live.good}>
        {#if live.eval?.ev}
          Tilt {Math.round(live.eval.ev.tiltDeg)}° · {Math.round(live.eval.ev.distance / 10)} cm ·
          <strong>{live.eval.ev.gain >= 0.005 ? `−${(live.eval.ev.gain * 100).toFixed(live.eval.ev.gain < 0.1 ? 1 : 0)}% uncertainty` : "no gain"}</strong>
          {#if Number.isFinite(live.dist)} · {Math.max(0, Math.round(100 * (1 - live.dist / (3 * MATCH))))}% on target{/if}
        {/if}
        <span>{live.reason}</span>
      </div>
    {/if}
    {#if !running}<div class="hint">Camera off</div>{/if}
  </div>
  <div class="controls">
    {#if running}
      <button class="primary" onclick={capture} disabled={capturing}>Capture (space)</button>
      <button onclick={() => targetIdx++} disabled={!plan?.targets.length} title="Show the next best target pose (N)">Other target</button>
      <button onclick={() => (large = !large)} title="Fill the window with the camera view (Esc to leave)">{large ? "Exit large view" : "Large view"}</button>
      <button onclick={stop}>Stop camera</button>
      <span class="small count">{liveCorners} corners · {usableFrames().length} views</span>
      <label class="small check" title="Capture automatically when the board matches the target, or a view would help nearly as much, and it is held reasonably still">
        <input type="checkbox" bind:checked={autoCapture} /> Auto-capture
      </label>
      <label class="small check" title="Show the corners captured so far; shaded: parts of the image no view has reached">
        <input type="checkbox" bind:checked={showCoverage} /> Coverage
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
  {#if settings && !large}
    <p class="muted small">
      {settings.label}: {settings.width} × {settings.height} (its largest mode), focus {settings.focus}.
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
  .banner {
    margin: 0 0 0.5rem;
    font-size: 0.9rem;
    line-height: 1.4;
  }
  .banner .sub {
    display: block;
    color: var(--muted);
    font-size: 0.82rem;
  }
  .hud {
    position: absolute;
    left: 8px;
    max-width: calc(100% - 16px);
    padding: 5px 9px;
    border-radius: 4px;
    background: rgb(0 0 0 / 0.68);
    color: #fff;
    font-size: 13px;
    line-height: 1.4;
    pointer-events: none;
  }
  .hud {
    bottom: 8px;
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
  .controls {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    flex-wrap: wrap;
    margin-top: 0.6rem;
  }
  .count {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  /* Large view: the camera fills the window, controls below it. */
  .webcam.large {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: #000;
    display: flex;
    flex-direction: column;
    padding: 8px;
  }
  .webcam.large .viewport {
    flex: 1;
    min-height: 0;
    aspect-ratio: auto;
  }
  .webcam.large .controls {
    color: #e5e7eb;
  }
  .webcam.large .count,
  .webcam.large label.check {
    color: #e5e7eb;
  }
  .webcam.large .banner {
    color: #fff;
    font-size: 17px;
  }
  .webcam.large .banner .sub {
    color: #d1d5db;
  }
  .webcam.large .hud {
    font-size: 16px;
  }
</style>
