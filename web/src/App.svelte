<script lang="ts">
  import { session, usableFrames } from "./lib/session.svelte";
  import TargetStep from "./components/TargetStep.svelte";
  import CaptureStep from "./components/CaptureStep.svelte";
  import CalibrateStep from "./components/CalibrateStep.svelte";
  import ExportStep from "./components/ExportStep.svelte";

  const steps = [
    { key: "target", label: "1. Target" },
    { key: "capture", label: "2. Capture" },
    { key: "calibrate", label: "3. Calibrate" },
    { key: "export", label: "4. Export" },
  ] as const;

  const badge = (key: string) => {
    if (key === "capture") return usableFrames().length ? `${usableFrames().length}` : "";
    if (key === "calibrate") return session.result ? `${session.result.rms.toFixed(3)} px` : "";
    return "";
  };
</script>

<div class="app">
  <header class="topbar">
    <div class="brand">
      <strong>Camera calibration</strong>
      <span class="muted">runs entirely in your browser</span>
    </div>
    <nav>
      {#each steps as s}
        <button
          class="tab"
          class:active={session.step === s.key}
          disabled={s.key === "export" && !session.result}
          onclick={() => (session.step = s.key)}
        >
          {s.label}
          {#if badge(s.key)}<span class="badge">{badge(s.key)}</span>{/if}
        </button>
      {/each}
    </nav>
  </header>

  <main class="page">
    {#if session.step === "target"}
      <TargetStep />
    {:else if session.step === "capture"}
      <CaptureStep />
    {:else if session.step === "calibrate"}
      <CalibrateStep />
    {:else}
      <ExportStep />
    {/if}
  </main>

  <footer class="footer muted">
    Images never leave your computer: detection (OpenCV.js) and solving run locally.
    Based on <a href="https://github.com/gitbharrat/MRCalibration">MRCalibration</a> (MIT) and ideas from
    <a href="https://mrcal.secretsauce.net/">mrcal</a>.
    <a href="./spike.html">Feasibility spike</a>
  </footer>
</div>
