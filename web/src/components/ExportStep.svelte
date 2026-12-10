<script lang="ts">
  import { session } from "../lib/session.svelte";
  import { download, opencvRepresentable, toCameramodel, toJson, toOpenCVYaml, toRosYaml } from "../lib/export";

  let cameraName = $state("camera");
  let format = $state<"opencv" | "json" | "ros" | "mrcal">("opencv");

  const formats = {
    opencv: { label: "OpenCV YAML", file: "calibration_opencv.yaml", type: "application/x-yaml", fn: toOpenCVYaml,
      note: "cv2.FileStorage(path, cv2.FILE_STORAGE_READ).getNode('camera_matrix').mat()" },
    json: { label: "JSON", file: "calibration.json", type: "application/json", fn: toJson,
      note: "Includes parameter standard deviations and per-frame RMS." },
    ros: { label: "ROS camera_info", file: "camera_info.yaml", type: "application/x-yaml", fn: toRosYaml,
      note: "For camera_info_manager / camera_calibration_parsers. OPENCV8 exports as rational_polynomial." },
    mrcal: { label: "mrcal", file: "camera.cameramodel", type: "text/plain", fn: toCameramodel,
      note: "mrcal.cameramodel('camera.cameramodel'); works with mrcal-show-*, mrcal-reproject-image and friends." },
  } as const;
  const needsOpenCV = (k: string) => k === "opencv" || k === "ros";
  let representable = $derived(!!session.result && opencvRepresentable(session.result));
  $effect(() => {
    if (!representable && needsOpenCV(format)) format = "mrcal";
  });

  let text = $derived(
    session.result
      ? formats[format].fn({ result: session.result, target: $state.snapshot(session.target), cameraName })
      : "",
  );
</script>

<section class="step">
  <div class="step-head">
    <h1>Export</h1>
    {#if session.result}
      <p class="lead">
        {session.result.model.startsWith("LENSMODEL_") ? session.result.model : session.result.model.toUpperCase()}, RMS {session.result.rms.toFixed(4)} px, {session.result.frameIds.length} frames,
        {session.result.imageSize[0]} × {session.result.imageSize[1]}.
      </p>
    {/if}
  </div>

  {#if !session.result}
    <div class="callout">Calibrate first.</div>
  {:else}
    <div class="panel">
      <div class="toolbar">
        <div class="segmented" role="tablist">
          {#each Object.entries(formats) as [k, f]}
            <button
              type="button"
              role="tab"
              aria-selected={format === k}
              class:active={format === k}
              disabled={!representable && needsOpenCV(k)}
              title={!representable && needsOpenCV(k) ? "Splined models cannot be written in this format" : undefined}
              onclick={() => (format = k as typeof format)}>{f.label}</button>
          {/each}
        </div>
        <label>Camera name <input bind:value={cameraName} /></label>
        <button class="primary" onclick={() => download(formats[format].file, text, formats[format].type)}>Download {formats[format].file}</button>
        <button onclick={() => navigator.clipboard.writeText(text)}>Copy</button>
      </div>
      <p class="muted small">{formats[format].note}</p>
      {#if !representable}
        <p class="muted small">OpenCV YAML and ROS camera_info only hold OpenCV's polynomial models; use mrcal or JSON for a splined model.</p>
      {/if}
      <pre class="code">{text}</pre>
    </div>
  {/if}
</section>

<style>
  .toolbar {
    display: flex;
    gap: 0.75rem;
    align-items: flex-end;
    flex-wrap: wrap;
    margin-bottom: 0.5rem;
  }
  .segmented {
    display: inline-flex;
    border: 1px solid var(--line-strong);
    border-radius: 5px;
    overflow: hidden;
  }
  .segmented button {
    border: 0;
    border-radius: 0;
    border-right: 1px solid var(--line-strong);
  }
  .segmented button:last-child {
    border-right: 0;
  }
  .segmented button.active {
    background: var(--accent);
    color: #fff;
  }
  .code {
    max-height: 480px;
  }
</style>
