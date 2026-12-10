<script lang="ts">
  // Live camera: the camera's largest mode, focus lock, capture to a
  // full-resolution JPEG, and capture guidance. A planner proposes the next
  // board pose (position, size and tilt that would cut the lens uncertainty
  // most) and draws it as a ghost outline over the video; the live board's
  // outline shows how close it is. Views are captured automatically when they
  // match the target or would help nearly as much, while the board is
  // reasonably still and in focus. A large view fills the window, with the
  // captured corners overlaid. Focus and exposure can be set here, with a
  // focus sweep that finds the sharpest lens position for the board.
  //
  // Hands-free: both hands hold the board, so nothing after "Start camera"
  // needs a click. Focus and exposure are remembered per camera and set at
  // start. With no saved focus, autofocus runs for the preview and the lens is
  // swept and locked the first time the board is held still at a middle size
  // (no capture before that: autofocus moves the intrinsics). Then blurred
  // views say "too close" or "too far", targets outside the sharp range are
  // skipped, a target not reached in 30 s gives way to the next, and a beep
  // marks each capture.
  import { onDestroy } from "svelte";
  import { includedFrames, session, solveKey, usableFrames, MIN_CORNERS } from "../lib/session.svelte";
  import { addImages, solve, solverInput, MIN_FRAMES } from "../lib/frames.svelte";
  import { boardGeometry, describeTarget, guide, outlineDistance, type Evaluation, type GuideReady } from "../lib/guide";
  import { cornerPosition } from "../lib/target";
  import { ninth, regionName } from "../lib/captureGuide";
  import type { CalibrationOutput } from "../lib/calibration";
  import { vision } from "../lib/vision";
  import { cameraErrorText, cameraTimeout, closeCamera, listCameras, openCamera, readControls, setExposure, setFocus, type CameraChoice, type CameraControls, type CameraInfo } from "../lib/camera";
  import { BLUR_REFUSE, BLUR_SHARP } from "../lib/subpix";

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
  // The last camera that worked (the browser's default is just the first one listed, which may be the wrong or a hung one).
  const LAST_CAMERA = "calibrate.camera";
  let deviceId = $state<string>(localStorage.getItem(LAST_CAMERA) ?? "");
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

  // ---- camera settings ----
  let controls = $state<CameraControls>({ focus: null, exposure: null });
  /** Board blur (Gaussian sigma, full-resolution px) in the latest detection. */
  let blurNow = $state(NaN);
  let sweeping = $state(false);
  let sweepMsg = $state("");
  /** The lens is at a chosen position (saved, swept or set by hand), not wherever it happened to be. */
  let focusSet = $state(false);
  /** Board distance (mm) the lens was focused at, and the nearest/farthest distances seen blurred on either side. */
  let focusMm = $state<number | undefined>(undefined);
  let nearBlur = $state(0);
  let farBlur = $state(Infinity);
  let autoFocusLock = $state(localStorage.getItem("calibrate.autoFocusLock") !== "0");
  let sound = $state(localStorage.getItem("calibrate.sound") !== "0");
  $effect(() => localStorage.setItem("calibrate.autoFocusLock", autoFocusLock ? "1" : "0"));
  $effect(() => localStorage.setItem("calibrate.sound", sound ? "1" : "0"));
  let lastSweepTry = 0;
  /** Board width the focus sweep wants (fraction of the image): the planner's middle size. */
  const FOCUS_FILL: [number, number] = [0.28, 0.55];
  let needFocus = $derived(running && autoFocusLock && !!controls.focus && !focusSet);

  // Focus and exposure saved per camera, applied when it starts.
  type Preset = { focusDistance?: number; focusMm?: number; exposureTime?: number };
  const presetKey = (id: string) => `calibrate.camsettings.${id}`;
  function loadPreset(id: string): Preset {
    try {
      return JSON.parse(localStorage.getItem(presetKey(id)) ?? "{}");
    } catch {
      return {};
    }
  }
  function savePreset(p: Preset) {
    if (deviceId) localStorage.setItem(presetKey(deviceId), JSON.stringify({ ...loadPreset(deviceId), ...p }));
  }

  // Sound cues (the eyes are on the board): one beep per capture, a rising pair when focus locks.
  let audio: AudioContext | null = null;
  function beep(freqs: number[]) {
    if (!sound || !audio) return;
    const t0 = audio.currentTime;
    freqs.forEach((f, i) => {
      const o = audio!.createOscillator(), g = audio!.createGain();
      o.frequency.value = f;
      const t = t0 + i * 0.13;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
      o.connect(g).connect(audio!.destination);
      o.start(t);
      o.stop(t + 0.12);
    });
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const focusWord = (b: number) => (!Number.isFinite(b) ? "" : b <= BLUR_SHARP ? "sharp" : b <= BLUR_REFUSE ? "soft" : "out of focus");
  // Frames captured at one lens position calibrate that position only: warn if it has changed since.
  let focusChanged = $derived(
    !!controls.focus &&
      session.camera?.deviceId === deviceId &&
      session.camera.focusDistance !== undefined &&
      usableFrames().length > 0 &&
      (controls.focus.auto || controls.focus.value !== session.camera.focusDistance),
  );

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
  // Targets the lens can hold sharp (once blurred distances have been seen); all of them if none qualify.
  let reachable = $derived.by(() => {
    if (!guideReady) return [];
    const ok = plan!.targets.filter((t) => t.distance > nearBlur * 1.05 && t.distance < farBlur * 0.95);
    return ok.length ? ok : plan!.targets;
  });
  let target = $derived(reachable.length ? reachable[targetIdx % reachable.length] : null);
  // A target not reached in a while gives way to the next (no hand free to press N).
  let targetShownAt = 0;
  $effect(() => {
    void target;
    targetShownAt = performance.now();
  });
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
      if (deviceId && !(await listCameras()).some((d) => d.deviceId === deviceId)) deviceId = "";
      // Sounds may only start from a click: this one.
      audio ??= new AudioContext();
      audio.resume().catch(() => {});
      const label = devices.find((d) => d.deviceId === deviceId)?.label ?? "";
      const cam = await cameraTimeout(openCamera(deviceId || undefined, "max"), label);
      stream = cam.stream;
      settings = cam.info;
      deviceId = cam.info.deviceId;
      // Same camera as the frames so far: back to the lens position they were captured at; otherwise this camera's saved settings.
      const sc = session.camera;
      const preset: Preset =
        sc?.deviceId === deviceId && sc.focusDistance !== undefined && usableFrames().length
          ? { focusDistance: sc.focusDistance, focusMm: sc.focusMm, exposureTime: sc.exposureTime }
          : loadPreset(deviceId);
      controls = readControls(stream);
      focusSet = false;
      focusMm = undefined;
      nearBlur = 0;
      farBlur = Infinity;
      sweepMsg = "";
      if (controls.focus) {
        if (preset.focusDistance !== undefined) {
          await setFocus(stream, preset.focusDistance).catch(() => {});
          focusSet = true;
          focusMm = preset.focusMm;
        } else if (autoFocusLock && controls.focus.canAuto) await setFocus(stream, "auto").catch(() => {}); // a sharp preview until the lens is locked
      }
      if (controls.exposure && preset.exposureTime !== undefined) await setExposure(stream, preset.exposureTime).catch(() => {});
      controls = readControls(stream);
      video!.srcObject = stream;
      await cameraTimeout(video!.play(), cam.info.label);
      videoSize = [video!.videoWidth, video!.videoHeight];
      localStorage.setItem(LAST_CAMERA, deviceId);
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
  /** Detect the board on a reduced frame, and measure its focus on a full-resolution crop. */
  async function measure() {
    const v = video!;
    const vw = v.videoWidth, vh = v.videoHeight;
    const s = Math.min(1, LIVE_WIDTH / vw);
    const bmp = await createImageBitmap(v, { resizeWidth: Math.round(vw * s), resizeHeight: Math.round(vh * s), resizeQuality: "medium" });
    const board = $state.snapshot(session.target);
    const det = await vision.detect(board, bmp);
    const sx = vw / det.width, sy = vh / det.height;
    const ids = Array.from(det.ids);
    const corners = Array.from(det.corners, (c, k) => c * (k % 2 ? sy : sx));
    let blur = NaN;
    if (ids.length >= MIN_CORNERS) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let k = 0; k < corners.length; k += 2) {
        x0 = Math.min(x0, corners[k]);
        x1 = Math.max(x1, corners[k]);
        y0 = Math.min(y0, corners[k + 1]);
        y1 = Math.max(y1, corners[k + 1]);
      }
      const m = 0.02 * vw;
      const ax = Math.max(0, Math.floor(x0 - m)), ay = Math.max(0, Math.floor(y0 - m));
      const w = Math.min(vw, Math.ceil(x1 + m)) - ax, h = Math.min(vh, Math.ceil(y1 + m)) - ay;
      if (w > 16 && h > 16) {
        const k = Math.min(1, 1400 / Math.max(w, h));
        const crop = await createImageBitmap(v, ax, ay, w, h, { resizeWidth: Math.round(w * k), resizeHeight: Math.round(h * k), resizeQuality: "high" });
        blur = (await vision.blur(crop, corners.map((c, i) => (c - (i % 2 ? ay : ax)) * k))) / k;
      }
    }
    return { vw, vh, board, ids, corners, blur };
  }

  async function loop() {
    if (!running || !video) return;
    if (sweeping) {
      timer = setTimeout(loop, 200);
      return;
    }
    try {
      const { vw, vh, board, ids, corners, blur } = await measure();
      liveCorners = ids.length;
      blurNow = blur;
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
      const sharp = !(blur > BLUR_REFUSE);
      let fill = 0;
      if (ids.length >= MIN_CORNERS) {
        let x0 = Infinity, x1 = -Infinity;
        for (let k = 0; k < corners.length; k += 2) (x0 = Math.min(x0, corners[k])), (x1 = Math.max(x1, corners[k]));
        fill = ((x1 - x0) * (board.squaresX / (board.squaresX - 2))) / vw; // inner corners span squaresX - 2 squares
      }

      let ev: Evaluation | null = null;
      if (ids.length >= MIN_CORNERS && guideReady) {
        const obj = new Float64Array(ids.length * 3);
        ids.forEach((id, k) => obj.set(cornerPosition(board, id), 3 * k));
        ev = await guide.evaluate({ obj, img: Float64Array.from(corners) });
      }
      // Learn the sharp distance range around the focus (still boards only: motion blurs too).
      const d = ev?.ev?.distance;
      if (focusSet && focusMm && d && steady && Number.isFinite(blur)) {
        if (blur > BLUR_REFUSE) {
          if (d < focusMm) nearBlur = Math.max(nearBlur, d);
          else farBlur = Math.min(farBlur, d);
        } else if (d < focusMm && d <= nearBlur) nearBlur = 0.95 * d;
        else if (d > focusMm && d >= farBlur) farBlur = d / 0.95;
      }
      // First the focus: swept and locked as soon as the board is held still at a middle size.
      if (needFocus && !sweeping && steady && fill >= FOCUS_FILL[0] && fill <= FOCUS_FILL[1] && now - lastSweepTry > 3000) {
        lastSweepTry = now;
        focusOnBoard(d);
      }
      if (now - targetShownAt > 30000) targetIdx++;
      const tgt = target;
      const dist = ev?.outline && tgt ? outlineDistance(ev.outline.quad, tgt.quad, [vw, vh]) : Infinity;
      const onTarget = dist < MATCH;
      const bestGain = reachable[0]?.gain ?? 0;
      // Useful: on the target, or (anywhere) nearly as useful as the best planned pose.
      const useful = sharp && !needFocus && (onTarget || (!!ev?.ev && ev.ev.gain >= Math.max(0.01, 0.5 * bestGain)));
      let reason: string;
      if (ids.length < MIN_CORNERS) reason = needFocus ? "Setting the focus first: show the board, filling about 40% of the width, and hold it still."
          : focusSet && focusMm
            ? `No board in view. If it is there, it may be too blurred to read: the lens is focused at about ${Math.round(focusMm / 10)} cm.`
            : "No board in view.";
      else if (needFocus)
        reason =
          fill < FOCUS_FILL[0]
            ? "Setting the focus first: bring the board closer (to about 40% of the width) and hold it still."
            : fill > FOCUS_FILL[1]
              ? "Setting the focus first: move the board farther away (to about 40% of the width) and hold it still."
              : "Setting the focus first: hold the board still…";
      else if (!sharp)
        reason =
          focusMm && d
            ? d < focusMm
              ? `Too close for the focus (sharp at about ${Math.round(focusMm / 10)} cm): move the board farther away.`
              : `Too far for the focus (sharp at about ${Math.round(focusMm / 10)} cm): bring the board closer.`
            : `Out of focus (blur ${blur.toFixed(1)} px): hold the board where it is sharp.`;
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
        beep([1320]);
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

  // Camera settings: one change at a time, the latest value wins.
  let applying = false;
  let pendingSet: (() => Promise<void>) | null = null;
  async function apply(fn: () => Promise<void>) {
    pendingSet = fn;
    if (applying) return;
    applying = true;
    while (pendingSet) {
      const f = pendingSet;
      pendingSet = null;
      await f().catch((e) => (sweepMsg = `The camera refused the setting: ${(e as Error).message}`));
    }
    applying = false;
    controls = readControls(stream);
  }
  function changeFocus(v: number | "auto") {
    if (!stream) return;
    if (controls.focus) controls.focus = { ...controls.focus, auto: v === "auto", value: v === "auto" ? controls.focus.value : v };
    // Set by hand: kept, and saved for this camera (its distance unknown). Auto: locked again by the next sweep.
    focusSet = v !== "auto";
    focusMm = undefined;
    nearBlur = 0;
    farBlur = Infinity;
    savePreset({ focusDistance: v === "auto" ? undefined : v, focusMm: undefined });
    apply(() => setFocus(stream!, v));
  }
  // Exposure slider on a log scale (0..1000)
  const expPos = (c: { min: number; max: number }, v: number) => Math.round((1000 * Math.log(v / Math.max(1, c.min))) / Math.log(c.max / Math.max(1, c.min)));
  const expVal = (c: { min: number; max: number }, p: number) => Math.round(Math.max(1, c.min) * (c.max / Math.max(1, c.min)) ** (p / 1000));
  function changeExposure(v: number | "auto") {
    if (!stream) return;
    if (controls.exposure) controls.exposure = { ...controls.exposure, auto: v === "auto", value: v === "auto" ? controls.exposure.value : v };
    savePreset({ exposureTime: v === "auto" ? undefined : v });
    apply(() => setExposure(stream!, v));
  }

  /**
   * Sweep the lens and keep the position where the board is sharpest: coarse
   * over the whole range, then fine around the best. The board must stay
   * where the views will be taken (focus is only right at one distance).
   */
  async function focusOnBoard(boardMm?: number) {
    const f = controls.focus;
    if (!stream || !f || sweeping) return;
    sweeping = true;
    const start: number | "auto" = f.auto ? "auto" : f.value;
    boardMm ??= live?.eval?.ev?.distance;
    const tried = new Map<number, number>();
    const at = async (v: number) => {
      v = Math.min(f.max, Math.max(f.min, Math.round(v / f.step) * f.step));
      if (tried.has(v)) return;
      await setFocus(stream!, v);
      await sleep(300); // let the lens settle and a new frame arrive
      const m = await measure();
      const b = m.ids.length >= MIN_CORNERS && Number.isFinite(m.blur) ? m.blur : Infinity;
      tried.set(v, b);
      blurNow = m.blur;
      sweepMsg = `Focusing… lens ${v}: ${Number.isFinite(b) ? `blur ${b.toFixed(1)} px` : "no board"}`;
    };
    const best = () => [...tried].reduce((a, b) => (b[1] < a[1] ? b : a), [f.value, Infinity] as [number, number]);
    try {
      const n = 10, step = (f.max - f.min) / n;
      for (let i = 0; i <= n && running; i++) await at(f.min + i * step);
      const [b0] = best();
      for (let d = -step; d <= step && running; d += step / 3) await at(b0 + d);
      const [b, blur] = best();
      if (!Number.isFinite(blur)) {
        await setFocus(stream!, start);
        sweepMsg = "No board seen at any lens position: hold the board still where you will capture it (it tries again by itself).";
      } else {
        await setFocus(stream!, b);
        focusSet = true;
        focusMm = boardMm;
        nearBlur = 0;
        farBlur = Infinity;
        savePreset({ focusDistance: b, focusMm: boardMm });
        beep([880, 1320]);
        sweepMsg = `Focus locked at ${b}${boardMm ? ` (board at about ${Math.round(boardMm / 10)} cm)` : ""}: blur ${blur.toFixed(1)} px (${focusWord(blur)}).${blur > BLUR_SHARP ? " Still soft: try a little farther away, more light, or a larger target." : ""}`;
      }
    } catch (e) {
      sweepMsg = `Focus sweep failed: ${(e as Error).message}`;
    } finally {
      controls = readControls(stream);
      sweeping = false;
    }
  }

  async function capture() {
    if (!video || capturing) return;
    capturing = true;
    try {
      const canvas = new OffscreenCanvas(video.videoWidth, video.videoHeight);
      canvas.getContext("2d")!.drawImage(video, 0, 0);
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.95 });
      if (settings) {
        const c = readControls(stream);
        session.camera = {
          deviceId: settings.deviceId,
          label: settings.label,
          width: video.videoWidth,
          height: video.videoHeight,
          focusDistance: c.focus && !c.focus.auto ? c.focus.value : undefined,
          focusMm: c.focus && !c.focus.auto ? focusMm : undefined,
          exposureTime: c.exposure && !c.exposure.auto ? c.exposure.value : undefined,
        };
      }
      targetShownAt = performance.now();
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
  {#if running && (needFocus || sweeping)}
    <p class="banner">
      <strong>{sweeping ? "Focusing… keep the board where it is." : "First, the focus:"}</strong>
      {sweeping ? sweepMsg : "hold the board still, filling about 40% of the width. The lens is swept and locked by itself (about 10 s), with a rising double beep when done."}
    </p>
  {:else if running && instruction}
    <p class="banner">
      <strong>Next:</strong> {instruction}
      <span class="sub">Match the yellow outline; its thick edge goes farthest from the camera. A target not reached in 30 s gives way to the next (or press N).</span>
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
        {#if Number.isFinite(blurNow)}<span class="focus {focusWord(blurNow).replace(/ /g, '-')}">Focus: {focusWord(blurNow)} (blur {blurNow.toFixed(1)} px)</span>{/if}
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
      <label class="small check" title="Beep on each capture, and twice when the focus locks">
        <input type="checkbox" bind:checked={sound} /> Sound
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
  {#if running && (controls.focus || controls.exposure)}
    <div class="camsettings small">
      {#if controls.focus}
        <div class="ctl">
          <span class="lbl">Focus</span>
          {#if controls.focus.canAuto}
            <label class="check"><input type="checkbox" checked={controls.focus.auto} disabled={sweeping} onchange={(e) => changeFocus(e.currentTarget.checked ? "auto" : controls.focus!.value)} /> Auto</label>
          {/if}
          <input type="range" min={controls.focus.min} max={controls.focus.max} step={controls.focus.step} value={controls.focus.value} disabled={controls.focus.auto || sweeping} oninput={(e) => changeFocus(+e.currentTarget.value)} aria-label="Lens position" />
          <span class="val">{controls.focus.auto ? "auto" : controls.focus.value}</span>
          <label class="check" title="Sweep and lock the lens by itself the first time the board is held still at a middle size (no capture before)"><input type="checkbox" bind:checked={autoFocusLock} /> Lock by itself</label>
          <button onclick={() => focusOnBoard()} disabled={sweeping} title="Hold the board where you will capture it: sweeps the lens and keeps the sharpest position">{sweeping ? "Focusing…" : "Focus on board"}</button>
        </div>
      {/if}
      {#if controls.exposure}
        {@const ex = controls.exposure}
        <div class="ctl">
          <span class="lbl">Exposure</span>
          {#if ex.canAuto}
            <label class="check"><input type="checkbox" checked={ex.auto} onchange={(e) => changeExposure(e.currentTarget.checked ? "auto" : ex.value)} /> Auto</label>
          {/if}
          <input type="range" min="0" max="1000" value={expPos(ex, ex.value)} disabled={ex.auto} oninput={(e) => changeExposure(expVal(ex, +e.currentTarget.value))} aria-label="Exposure time" />
          <span class="val">{ex.auto ? "auto" : `${(ex.value / 10).toFixed(ex.value < 100 ? 1 : 0)} ms`}</span>
        </div>
      {/if}
      {#if sweepMsg}<p class="sweep">{sweepMsg}</p>{/if}
      {#if focusChanged}
        <p class="warn-text">
          The lens is not where the captured frames were taken (focus {session.camera?.focusDistance}). Focus changes the
          calibration: set it back, or clear the frames and start again at the new focus.
        </p>
      {/if}
    </div>
  {/if}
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
  .camsettings {
    margin-top: 0.5rem;
    display: grid;
    gap: 0.35rem;
  }
  .ctl {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }
  .ctl .lbl {
    width: 4.5rem;
    font-weight: 600;
  }
  .ctl input[type="range"] {
    flex: 1;
    min-width: 8rem;
  }
  .ctl .val {
    width: 4rem;
    font-variant-numeric: tabular-nums;
  }
  .camsettings p {
    margin: 0;
  }
  .hud .focus.sharp {
    color: #86efac;
  }
  .hud .focus.soft {
    color: #fde68a;
  }
  .hud .focus.out-of-focus {
    color: #fca5a5;
  }
  .webcam.large .camsettings {
    color: #e5e7eb;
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
