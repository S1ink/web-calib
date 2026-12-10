// Opening a webcam: requested resolution, focus lock where the browser allows it.

export interface CameraInfo {
  width: number;
  height: number;
  deviceId: string;
  /** What happened to autofocus. */
  focus: string;
}

/** Open a camera, asking for `want` (ideal, not exact) or the highest resolution offered. */
export async function openCamera(
  deviceId?: string,
  want: { width: number; height: number } = { width: 4096, height: 2160 },
): Promise<{ stream: MediaStream; info: CameraInfo }> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      width: { ideal: want.width },
      height: { ideal: want.height },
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
  return { stream, info: { width: s.width ?? 0, height: s.height ?? 0, deviceId: s.deviceId ?? "", focus } };
}

export async function listCameras(): Promise<MediaDeviceInfo[]> {
  return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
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
