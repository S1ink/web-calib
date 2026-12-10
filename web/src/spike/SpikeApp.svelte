<script lang="ts">
  import type { WorkerMessage } from "./pyodide.worker";
  import { compareWithNative, reference } from "./parity";
  import type { SolverRow } from "./solver.worker";

  const OPENCV_JS_URLS = [
    "https://docs.opencv.org/4.11.0/opencv.js",
    "https://docs.opencv.org/4.12.0/opencv.js",
  ];

  type Stage = { name: string; ms: number };
  type Network = Extract<WorkerMessage, { type: "network" }>["bytes"];

  let running = $state(false);
  let stages = $state<Stage[]>([]);
  let probe = $state<Record<string, unknown> | null>(null);
  let result = $state<Record<string, any> | null>(null);
  let network = $state<Network | null>(null);
  let error = $state<string | null>(null);
  let logLines = $state<string[]>([]);
  let parity = $derived(result ? compareWithNative(result as typeof reference) : null);

  let ocvResults = $state<Record<string, any>[]>([]);
  let ocvRunning = $state(false);

  const env = {
    crossOriginIsolated: globalThis.crossOriginIsolated,
    hardwareConcurrency: navigator.hardwareConcurrency,
    userAgent: navigator.userAgent,
  };

  function runPyodide(full: boolean) {
    running = true;
    stages = [];
    probe = null;
    result = null;
    network = null;
    error = null;
    logLines = [];
    const worker = new Worker(new URL("./pyodide.worker.ts", import.meta.url), {
      type: "module",
    });
    const started = performance.now();
    worker.onmessage = (e: MessageEvent<WorkerMessage>) => {
      const m = e.data;
      if (m.type === "log") logLines = [...logLines.slice(-200), m.text];
      else if (m.type === "stage") stages = [...stages, { name: m.name, ms: m.ms }];
      else if (m.type === "probe") {
        probe = m.data;
        if (!full) finish();
      } else if (m.type === "network") network = m.bytes;
      else if (m.type === "result") {
        result = m.data;
        finish();
      } else if (m.type === "error") {
        error = m.text;
        finish();
      }
    };
    function finish() {
      stages = [...stages, { name: "Total (wall clock)", ms: performance.now() - started }];
      running = false;
      worker.terminate();
    }
    worker.postMessage({ wheelBase: new URL(import.meta.env.BASE_URL, document.baseURI).href, full });
  }

  async function probeOpenCvJs() {
    ocvRunning = true;
    ocvResults = [];
    for (const url of OPENCV_JS_URLS) {
      const worker = new Worker(`${import.meta.env.BASE_URL}spike/opencvjs-probe.js`);
      const data = await new Promise<Record<string, any>>((resolve) => {
        worker.onmessage = (e) =>
          resolve(e.data.type === "result" ? e.data.data : { url, error: e.data.text });
        worker.onerror = (e) => resolve({ url, error: e.message || "worker error" });
        worker.postMessage({ url });
      });
      worker.terminate();
      ocvResults = [...ocvResults, data];
    }
    ocvRunning = false;
  }

  let solverRows = $state<SolverRow[]>([]);
  let solverRunning = $state(false);
  let solverError = $state<string | null>(null);

  function runSolver() {
    solverRunning = true;
    solverRows = [];
    solverError = null;
    const worker = new Worker(new URL("./solver.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === "row") solverRows = [...solverRows, m.row];
      else {
        if (m.type === "error") solverError = m.text;
        solverRunning = false;
        worker.terminate();
      }
    };
    worker.postMessage({ base: new URL(import.meta.env.BASE_URL, document.baseURI).href });
  }

  function downloadResult() {
    const blob = new Blob([JSON.stringify(result, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "pyodide_browser.json";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;
  const sec = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
  const fmt = (v: number) => (Math.abs(v) >= 1e-3 && Math.abs(v) < 1e5 ? v.toFixed(6) : v.toExponential(4));
</script>

<main class="spike">
  <header>
    <h1>Camera calibration: Phase 0 feasibility spike</h1>
    <p>
      Checks that MRCalibration runs in the browser under Pyodide, that its OpenCV has ChArUco,
      and whether OpenCV.js can do detection. Results are compared with a native CPython run of
      the same script (<code>spike/native_reference.json</code>).
    </p>
    <dl class="env">
      <dt>crossOriginIsolated</dt><dd>{String(env.crossOriginIsolated)}</dd>
      <dt>Logical cores</dt><dd>{env.hardwareConcurrency}</dd>
    </dl>
  </header>

  <section>
    <h2>1. Pyodide + MRCalibration</h2>
    <div class="buttons">
      <button disabled={running} onclick={() => runPyodide(false)}>Probe cv2 only (fast)</button>
      <button disabled={running} onclick={() => runPyodide(true)}>Run synthetic calibration (several minutes)</button>
    </div>

    {#if stages.length}
      <table>
        <thead><tr><th>Stage</th><th class="num">Time</th></tr></thead>
        <tbody>
          {#each stages as s}<tr><td>{s.name}</td><td class="num">{sec(s.ms)}</td></tr>{/each}
        </tbody>
      </table>
    {/if}
    {#if network}
      <p class="muted">
        Downloaded by the worker: {mb(network.transfer)} over the wire
        ({mb(network.decoded)} uncompressed, {network.files} files; cached files count as 0).
      </p>
    {/if}
    {#if probe}
      <h3>cv2 in Pyodide</h3>
      <pre>{JSON.stringify(probe, null, 2)}</pre>
    {/if}
    {#if error}<pre class="error">{error}</pre>{/if}

    {#if result && parity}
      <h3>Parity with native Python</h3>
      <p class:ok={parity.maxRel < 1e-6} class:bad={parity.maxRel >= 1e-6}>
        Max relative difference over {parity.rows.length} well-conditioned values:
        <strong>{parity.maxRel.toExponential(2)}</strong>
        ({parity.maxRel < 1e-6 ? "within" : "outside"} the 1e-6 target)
      </p>
      <table>
        <thead><tr><th>Field (worst first)</th><th class="num">Native</th><th class="num">Browser</th><th class="num">Rel. diff</th></tr></thead>
        <tbody>
          {#each parity.rows.slice(0, 6) as r}
            <tr><td><code>{r.field}</code></td><td class="num">{fmt(r.native)}</td><td class="num">{fmt(r.browser)}</td><td class="num">{r.rel.toExponential(2)}</td></tr>
          {/each}
        </tbody>
      </table>
      <details>
        <summary>OPENCV8 raw distortion coefficients (ill-conditioned, not counted)</summary>
        <table>
          <thead><tr><th>#</th><th class="num">Native</th><th class="num">Browser</th></tr></thead>
          <tbody>
            {#each parity.opencv8Dist as d, i}
              <tr><td>{i}</td><td class="num">{fmt(d.native)}</td><td class="num">{fmt(d.browser)}</td></tr>
            {/each}
          </tbody>
        </table>
      </details>

      <h3>Solve time: browser vs native</h3>
      <table>
        <thead><tr><th>Step</th><th class="num">Native</th><th class="num">Browser</th><th class="num">Slowdown</th></tr></thead>
        <tbody>
          {#each Object.entries(parity.nativeTimings) as [k, native]}
            <tr>
              <td>{k}</td>
              <td class="num">{native.toFixed(2)} s</td>
              <td class="num">{result.timings[k].toFixed(2)} s</td>
              <td class="num">{(result.timings[k] / native).toFixed(1)}×</td>
            </tr>
          {/each}
        </tbody>
      </table>
      <p>
        Selected model <strong>{result.selected.lens_model}</strong>, RMS {result.selected.rms_px.toFixed(5)} px,
        projection uncertainty median {result.uncertainty.median_px.toFixed(4)} px.
        <button onclick={downloadResult}>Download browser result JSON</button>
      </p>
    {/if}

    {#if logLines.length}
      <details>
        <summary>Worker log ({logLines.length} lines)</summary>
        <pre class="log">{logLines.join("\n")}</pre>
      </details>
    {/if}
  </section>

  <section>
    <h2>2. TypeScript solver (block-sparse Levenberg–Marquardt)</h2>
    <p>
      Joint intrinsics + pose solve in <code>src/calib/</code>, compared with native
      <code>cv2.calibrateCamera</code> results stored in the fixtures: OpenCV's default stopping
      rule (30 iterations, what MRCalibration uses) and a tight one (up to 2000 iterations).
      For reference, one OPENCV8 <code>calibrateCamera</code> on <em>mrcal_default</em> takes about 37 s in Pyodide.
    </p>
    <button disabled={solverRunning} onclick={runSolver}>Run TS solver</button>
    {#if solverError}<pre class="error">{solverError}</pre>{/if}
    {#if solverRows.length}
      <table>
        <thead>
          <tr>
            <th>Dataset</th><th>Model</th><th class="num">Points</th>
            <th class="num">TS time (browser)</th><th class="num">Iter.</th><th class="num">TS RMS</th>
            <th class="num">cv2 converged RMS</th><th class="num">cv2 default RMS</th><th class="num">cv2 native time (default / converged)</th>
            <th class="num">Max projection diff vs cv2</th>
          </tr>
        </thead>
        <tbody>
          {#each solverRows as r}
            <tr>
              <td>{r.dataset}</td><td>{r.model}</td><td class="num">{r.points}</td>
              <td class="num"><strong>{r.timeMs.toFixed(0)} ms</strong></td><td class="num">{r.iterations}</td>
              <td class="num">{r.rms.toFixed(7)}</td><td class="num">{r.cvTightRms.toFixed(7)}</td>
              <td class="num" class:bad={r.cvDefaultRms > r.cvTightRms * 1.01}>{r.cvDefaultRms.toFixed(7)}</td>
              <td class="num">{r.cvDefaultS.toFixed(2)} s / {r.cvTightS.toFixed(2)} s</td>
              <td class="num">{r.projDiffMaxPx.toExponential(1)} px</td>
            </tr>
          {/each}
        </tbody>
      </table>
      <details>
        <summary>Fitted intrinsics ± 1σ</summary>
        {#each solverRows as r}
          <p><strong>{r.dataset} {r.model}</strong>:
            {#each Object.entries(r.params) as [n, [v, s]], i}{i ? ", " : ""}{n} = {fmt(v)} ± {Number.isFinite(s) ? s.toExponential(1) : "unidentifiable"}{/each}
          </p>
        {/each}
      </details>
    {/if}
  </section>

  <section>
    <h2>3. OpenCV.js (official docs.opencv.org builds)</h2>
    <button disabled={ocvRunning} onclick={probeOpenCvJs}>Probe OpenCV.js</button>
    {#each ocvResults as r}
      <h3><code>{r.url}</code></h3>
      {#if r.error}
        <pre class="error">{r.error}</pre>
      {:else}
        <p>
          Loaded in {sec(r.loadMs)}{#if r.transferBytes}, {mb(r.transferBytes)} transferred{/if}.
          ChArUco test: <strong>{r.charucoTest}</strong>
        </p>
        <p><strong>ArUco/ChArUco bindings:</strong> {r.aruco.length ? r.aruco.join(", ") : "none"}</p>
        <p><strong>Calibration bindings:</strong> {r.calib.length ? r.calib.join(", ") : "none"}</p>
      {/if}
    {/each}
  </section>
</main>
