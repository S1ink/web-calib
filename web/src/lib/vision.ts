// Main-thread client for the OpenCV.js vision worker.
import type { BoardLayout, CharucoTarget } from "./target";

// Absolute: a relative URL would resolve against the worker script's location.
export const OPENCV_URL = new URL(`${import.meta.env.BASE_URL}vendor/opencv-4.12.0.js`, document.baseURI).href;

export type VisionRequest =
  | { type: "init"; id: number; opencvUrl: string }
  | { type: "detect"; id: number; opencvUrl: string; target: CharucoTarget; bitmap: ImageBitmap }
  | { type: "layout"; id: number; opencvUrl: string; target: CharucoTarget }
  | { type: "blur"; id: number; opencvUrl: string; bitmap: ImageBitmap; corners: number[] };

export type VisionResponse =
  | { type: "ready"; id: number; version: string }
  | {
      type: "detected";
      id: number;
      width: number;
      height: number;
      ids: Int32Array;
      corners: Float64Array;
      markers: number;
      /** Defocus of the board as a Gaussian sigma, px of this image (NaN without a board). */
      blur: number;
    }
  | { type: "blur"; id: number; blur: number }
  | { type: "layout"; id: number; layout: BoardLayout }
  | { type: "error"; id: number; text: string };

export type Detection = Extract<VisionResponse, { type: "detected" }>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

type Pending = { resolve: (r: VisionResponse) => void; reject: (e: Error) => void };

class VisionClient {
  private worker: Worker | null = null;
  private next = 1;
  private pending = new Map<number, Pending>();

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL("../workers/vision.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<VisionResponse>) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      if (e.data.type === "error") p.reject(new Error(e.data.text));
      else p.resolve(e.data);
    };
    w.onerror = (e) => {
      for (const p of this.pending.values()) p.reject(new Error(e.message || "Vision worker failed"));
      this.pending.clear();
    };
    this.worker = w;
    return w;
  }

  private call<T extends VisionResponse>(msg: DistributiveOmit<VisionRequest, "id" | "opencvUrl">, transfer: Transferable[] = []): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (r: VisionResponse) => void, reject });
      this.ensure().postMessage({ ...msg, id, opencvUrl: OPENCV_URL }, transfer);
    });
  }

  /** Load OpenCV.js (about 11 MB, cached by the browser after the first visit). */
  init() {
    return this.call<Extract<VisionResponse, { type: "ready" }>>({ type: "init" });
  }

  /** Detect ChArUco corners. Takes ownership of the bitmap. */
  detect(target: CharucoTarget, bitmap: ImageBitmap): Promise<Detection> {
    return this.call<Detection>({ type: "detect", target, bitmap }, [bitmap]);
  }

  /** Blur sigma (px of the bitmap) of the board with these corners (bitmap pixels). Takes ownership of the bitmap. */
  async blur(bitmap: ImageBitmap, corners: number[]): Promise<number> {
    return (await this.call<Extract<VisionResponse, { type: "blur" }>>({ type: "blur", bitmap, corners }, [bitmap])).blur;
  }

  async layout(target: CharucoTarget): Promise<BoardLayout> {
    return (await this.call<Extract<VisionResponse, { type: "layout" }>>({ type: "layout", target })).layout;
  }
}

export const vision = new VisionClient();
