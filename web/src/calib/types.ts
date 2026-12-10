/** One image's observations of the target. */
export interface View {
  /** Target points in the board frame, flat [X0, Y0, Z0, X1, ...] (metres or any consistent unit). */
  obj: Float64Array;
  /** Observed pixels, flat [u0, v0, u1, ...], same order as obj. */
  img: Float64Array;
}

export interface Pose {
  /** Rotation vector (OpenCV rvec), board -> camera. */
  rvec: number[];
  /** Translation (OpenCV tvec), board -> camera. */
  tvec: number[];
}

/** Build Views from nested arrays such as [[X, Y, Z], ...] and [[u, v], ...]. */
export function viewsFromArrays(obj: number[][][], img: number[][][]): View[] {
  return obj.map((o, i) => ({ obj: Float64Array.from(o.flat()), img: Float64Array.from(img[i].flat()) }));
}
