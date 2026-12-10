// Opening a webcam: native modes only, the largest by default, focus lock where
// the browser allows it, and one stream at a time.
//
// One at a time matters with several USB cameras on one hub: each running
// camera reserves USB bandwidth whether or not its frames are used, so a
// stream left running (a second click on Start, leaving the step while the
// camera was still opening) can make the next camera fail with
// "Could not start video source".

export interface CameraInfo {
  width: number;
  height: number;
  deviceId: string;
  label: string;
  /** What happened to autofocus. */
  focus: string;
}

export interface CameraChoice {
  deviceId: string;
  /** The device label, numbered when several cameras share a name. */
  label: string;
}

let current: MediaStream | null = null;
let generation = 0;

/** Stop the app's camera stream, and abandon any open still in progress. */
export function closeCamera(): void {
  generation++;
  current?.getTracks().forEach((t) => t.stop());
  current = null;
}

/**
 * Open a camera, closing any other stream the app holds first. `want`: the
 * resolution to ask for ("max" = the largest the camera offers). Only the
 * camera's own modes are used (resizeMode "none"): Chrome otherwise crops or
 * scales to approach the request, e.g. 3264 x 2448 cropped to 3264 x 2160,
 * which silently changes what part of the sensor is calibrated.
 */
export async function openCamera(
  deviceId?: string,
  want: { width: number; height: number } | "max" = "max",
): Promise<{ stream: MediaStream; info: CameraInfo }> {
  closeCamera();
  const gen = generation;
  const size = want === "max" ? { width: 4096, height: 3072 } : want;
  const constraints = (native: boolean): MediaStreamConstraints => ({
    video: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      width: { ideal: size.width },
      height: { ideal: size.height },
      ...(native ? { resizeMode: "none" } : {}),
    } as MediaTrackConstraints,
    audio: false,
  });
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints(true));
  } catch (e) {
    // Browsers that reject resizeMode outright: ask without it.
    if ((e as Error).name !== "OverconstrainedError") throw e;
    stream = await navigator.mediaDevices.getUserMedia(constraints(false));
  }
  if (gen !== generation) {
    // Closed or superseded while opening: don't leave this one running.
    stream.getTracks().forEach((t) => t.stop());
    throw new DOMException("The camera was closed while it was opening.", "AbortError");
  }
  current = stream;
  const track = stream.getVideoTracks()[0];
  const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { focusMode?: string[] };
  if (want === "max" && caps.width?.max && caps.height?.max) {
    const s0 = track.getSettings();
    if ((s0.width ?? 0) * (s0.height ?? 0) < caps.width.max * caps.height.max) {
      try {
        await track.applyConstraints({ width: { exact: caps.width.max }, height: { exact: caps.height.max }, resizeMode: "none" } as MediaTrackConstraints);
      } catch {
        /* keep what we have */
      }
    }
  }
  let focus = "not adjustable in this browser";
  // Autofocus changes the intrinsics between frames. Lock it if the browser allows.
  if (caps.focusMode?.includes("manual")) {
    try {
      await track.applyConstraints({ advanced: [{ focusMode: "manual" } as MediaTrackConstraintSet] });
      focus = "locked (manual)";
    } catch {
      focus = "could not lock";
    }
  } else if (caps.focusMode?.length) focus = `modes: ${caps.focusMode.join(", ")}`;
  const s = track.getSettings();
  return {
    stream,
    info: { width: s.width ?? 0, height: s.height ?? 0, deviceId: s.deviceId ?? "", label: track.label, focus },
  };
}

/** The cameras, with numbered labels where names repeat. Labels are empty until camera permission is granted. */
export async function listCameras(): Promise<CameraChoice[]> {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput" && d.deviceId);
  const count = new Map<string, number>();
  for (const d of devs) count.set(d.label, (count.get(d.label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return devs.map((d, i) => {
    const n = (seen.get(d.label) ?? 0) + 1;
    seen.set(d.label, n);
    const base = d.label || `Camera ${i + 1}`;
    return { deviceId: d.deviceId, label: (count.get(d.label) ?? 0) > 1 ? `${base} (${n})` : base };
  });
}

/** A camera error in words a user can act on. */
export function cameraErrorText(e: unknown): string {
  const err = e as Error;
  switch (err?.name) {
    case "NotAllowedError":
      return "Camera permission was denied. Allow the camera for this site in the browser's address bar.";
    case "NotReadableError":
      return "The camera could not start. Another app or browser tab may be using it. With several USB cameras on one hub, there may not be enough USB bandwidth for another one: close other camera apps and tabs, or plug the cameras into different USB ports.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "That camera is not available any more (unplugged?). Pick another one.";
    default:
      return String(err?.message ?? e);
  }
}

/** Run `cb` for every new video frame (requestVideoFrameCallback where available). Returns a stop function. */
export function onVideoFrames(video: HTMLVideoElement, cb: () => void): () => void {
  let stopped = false;
  const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (f: () => void) => number };
  if (v.requestVideoFrameCallback) {
    const tick = () => {
      if (stopped) return;
      cb();
      v.requestVideoFrameCallback!(tick);
    };
    v.requestVideoFrameCallback(tick);
  } else {
    const tick = () => {
      if (stopped) return;
      cb();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  return () => (stopped = true);
}
