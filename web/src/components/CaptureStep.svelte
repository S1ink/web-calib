<script lang="ts">
  import { session, usableFrames } from "../lib/session.svelte";
  import { addImages, clearFrames, loadSampleImages, removeFrame, sessionZip, MIN_FRAMES } from "../lib/frames.svelte";
  import { download } from "../lib/export";
  import CoverageMap from "./CoverageMap.svelte";
  import Webcam from "./Webcam.svelte";
  import FrameViewer from "./FrameViewer.svelte";

  let dragging = $state(false);
  let loadingSample = $state(false);
  let sampleError = $state<string | null>(null);
  let viewing = $state<number | null>(null);
  let fileInput = $state<HTMLInputElement>();

  let usable = $derived(usableFrames());
  let detecting = $derived(session.frames.filter((f) => f.status === "detecting").length);
  let size = $derived(usable[0] ? { w: usable[0].width, h: usable[0].height } : null);

  function addFiles(files: FileList | File[] | null | undefined) {
    const list = Array.from(files ?? []).filter((f) => f.type.startsWith("image/"));
    if (list.length) addImages(list.map((f) => ({ blob: f, name: f.name, source: "upload" as const })));
  }

  async function sample() {
    loadingSample = true;
    sampleError = null;
    try {
      await loadSampleImages();
    } catch (e) {
      sampleError = String((e as Error).message ?? e);
    } finally {
      loadingSample = false;
    }
  }

  const statusLabel = { detecting: "Detecting…", ok: "", "too-few": "Not usable", error: "Error" } as const;
</script>

<section class="step">
  <div class="step-head">
    <h1>Capture images of the target</h1>
    <p class="lead">
      Aim for 20–60 sharp images. Get <strong>close</strong> (the board filling half the frame or more),
      <strong>tilt</strong> it 30–50° in different directions, and put corners into <strong>every part of the image</strong>,
      especially the edges and corners. Keep focus and zoom fixed.
    </p>
  </div>

  <div class="two-col">
    <div class="panel">
      <h2>Upload photos</h2>
      <div
        class="dropzone"
        class:dragging
        role="button"
        tabindex="0"
        ondragover={(e) => { e.preventDefault(); dragging = true; }}
        ondragleave={() => (dragging = false)}
        ondrop={(e) => { e.preventDefault(); dragging = false; addFiles(e.dataTransfer?.files); }}
        onclick={() => fileInput?.click()}
        onkeydown={(e) => (e.key === "Enter" || e.key === " ") && fileInput?.click()}
      >
        <strong>Drop images here</strong> or click to choose
        <span class="muted small">JPEG/PNG from one camera, same resolution and focus</span>
      </div>
      <input bind:this={fileInput} type="file" accept="image/*" multiple hidden onchange={(e) => addFiles(e.currentTarget.files)} />
      <div class="buttons">
        <button onclick={sample} disabled={loadingSample}>{loadingSample ? "Loading…" : "Use sample images"}</button>
        <span class="muted small">24 synthetic photos through a known lens, with the default target</span>
      </div>
      {#if sampleError}<p class="error-text">{sampleError}</p>{/if}
    </div>

    <div class="panel">
      <h2>Or use a webcam</h2>
      <Webcam />
    </div>
  </div>

  <div class="panel">
    <div class="panel-head">
      <h2>Frames <span class="muted">{usable.length} usable of {session.frames.length}{detecting ? `, ${detecting} detecting` : ""}</span></h2>
      <div class="buttons">
        {#if session.frames.length}
          <button onclick={async () => download("calibration_session.zip", await sessionZip(), "application/zip")} title="Images, detections and result, for scripts/check_native.py">Download session</button>
          <button onclick={clearFrames}>Clear all</button>
        {/if}
        <button class="primary" disabled={usable.length < MIN_FRAMES || detecting > 0} onclick={() => (session.step = "calibrate")}>
          Calibrate →
        </button>
      </div>
    </div>
    {#if !session.frames.length}
      <p class="muted">No frames yet.</p>
    {:else}
      <div class="gallery">
        {#each session.frames as f (f.id)}
          <div class="thumb" class:bad={f.status === "too-few" || f.status === "error"} class:excluded={!f.included}>
            <button class="image" onclick={() => (viewing = f.id)} title="Show detections">
              {#if f.thumbUrl}<img src={f.thumbUrl} alt={f.name} />{:else}<div class="img-placeholder"></div>{/if}
              {#if f.width && f.ids.length}
                <svg viewBox="0 0 {f.width} {f.height}">
                  {#each { length: f.ids.length } as _, k}
                    <circle cx={f.corners[2 * k]} cy={f.corners[2 * k + 1]} r={f.width / 120} />
                  {/each}
                </svg>
              {/if}
            </button>
            <div class="meta">
              <span class="name" title={f.name}>{f.name}</span>
              <span class:error-text={f.status !== "ok" && f.status !== "detecting"} class:warn-text={f.status === "ok" && !f.included} class="small">{statusLabel[f.status]} {f.message ?? ""}</span>
            </div>
            <button class="remove" aria-label="Remove {f.name}" onclick={() => removeFrame(f.id)}>×</button>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  {#if size && usable.length}
    <div class="panel coverage-panel">
      <h2>Coverage</h2>
      <CoverageMap pixels={usable.filter((f) => f.included).map((f) => f.corners)} width={size.w} height={size.h} />
    </div>
  {/if}
</section>

{#if viewing !== null}
  <FrameViewer frameId={viewing} onclose={() => (viewing = null)} />
{/if}

<style>
  .dropzone {
    border: 2px dashed var(--line-strong);
    border-radius: 6px;
    padding: 2.2rem 1rem;
    text-align: center;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    cursor: pointer;
    margin-bottom: 0.8rem;
    background: var(--surface-2);
  }
  .dropzone.dragging,
  .dropzone:hover {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 0.75rem;
  }
  .thumb {
    position: relative;
    border: 1px solid var(--line);
    border-radius: 4px;
    background: var(--surface);
    overflow: hidden;
  }
  .thumb.bad {
    border-color: var(--bad);
  }
  .thumb.excluded {
    opacity: 0.45;
  }
  .image {
    display: block;
    position: relative;
    width: 100%;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: #222;
    aspect-ratio: 4 / 3;
  }
  .image img,
  .image svg,
  .img-placeholder {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .image svg circle {
    fill: #22c55e;
  }
  .meta {
    display: flex;
    flex-direction: column;
    padding: 0.3rem 0.45rem;
    font-size: 0.8rem;
    line-height: 1.3;
  }
  .name {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .remove {
    position: absolute;
    top: 4px;
    right: 4px;
    padding: 0 0.45rem;
    line-height: 1.4;
    background: rgb(255 255 255 / 0.85);
  }
  .coverage-panel {
    max-width: 720px;
  }
</style>
