// Phase 0 spike: classic worker that loads an official OpenCV.js build and
// reports which calibration / ArUco / ChArUco bindings it exposes.
// Message in: { url }. Messages out: { type: "result", data } | { type: "error", text }.
self.onmessage = async (e) => {
  const { url } = e.data;
  try {
    const t0 = performance.now();
    importScripts(url);
    let cv = self.cv;
    if (cv instanceof Promise) {
      cv = await cv;
    } else if (!cv.Mat) {
      await new Promise((resolve) => (cv.onRuntimeInitialized = resolve));
    }
    const loadMs = performance.now() - t0;
    const keys = Object.keys(cv);
    const match = (re) => keys.filter((k) => re.test(k)).sort();
    const res = performance.getEntriesByType("resource").find((r) => r.name === url);

    // Functional ChArUco check if the bindings exist: draw a board, detect it.
    let charucoTest = "bindings missing";
    try {
      const Board = cv.CharucoBoard ?? cv.aruco_CharucoBoard;
      const Detector = cv.CharucoDetector ?? cv.aruco_CharucoDetector;
      const getDict = cv.getPredefinedDictionary ?? cv.aruco_getPredefinedDictionary;
      if (Board && Detector && getDict) {
        const dict = getDict(cv.DICT_4X4_50 ?? 0);
        const ids = new cv.Mat();
        const board = new Board(new cv.Size(7, 5), 0.04, 0.03, dict, ids);
        const img = new cv.Mat();
        board.generateImage(new cv.Size(740, 540), img, 20, 1);
        const params = new (cv.CharucoParameters ?? cv.aruco_CharucoParameters)();
        const detParams = new (cv.DetectorParameters ?? cv.aruco_DetectorParameters)();
        const refine = new (cv.RefineParameters ?? cv.aruco_RefineParameters)(10, 3, true);
        const det = new Detector(board, params, detParams, refine);
        const corners = new cv.Mat();
        const cids = new cv.Mat();
        const mcorners = new cv.MatVector();
        const mids = new cv.Mat();
        det.detectBoard(img, corners, cids, mcorners, mids);
        // Subpixel accuracy against the known board geometry: 100 px squares, 20 px margin.
        let maxErr = 0;
        for (let i = 0; i < cids.rows; i++) {
          const id = cids.data32S[i];
          const ex = 20 + 100 * (1 + (id % 6));
          const ey = 20 + 100 * (1 + Math.floor(id / 6));
          const dx = corners.data32F[2 * i] - ex;
          const dy = corners.data32F[2 * i + 1] - ey;
          maxErr = Math.max(maxErr, Math.hypot(dx, dy));
        }
        charucoTest = `detected ${cids.rows} of 24 ChArUco corners, ${mids.rows} markers; max error vs. truth ${maxErr.toFixed(3)} px`;
        [ids, img, corners, cids, mcorners, mids].forEach((m) => m.delete());
      }
    } catch (err) {
      charucoTest = `error: ${err?.message ?? err}`;
    }

    self.postMessage({
      type: "result",
      data: {
        url,
        loadMs,
        transferBytes: res?.transferSize ?? null,
        encodedBytes: res?.encodedBodySize ?? null,
        aruco: match(/aruco|charuco|dictionary|DetectorParameters|RefineParameters/i),
        calib: match(/calibrat|chessboard|cornerSubPix|undistort|solvePnP|projectPoints|initUndistort|remap/i),
        charucoTest,
      },
    });
  } catch (err) {
    self.postMessage({ type: "error", text: String(err?.message ?? err) });
  }
};
