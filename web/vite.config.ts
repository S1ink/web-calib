import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// Relative base so the build works under any GitHub Pages path (/<repo>/).
export default defineConfig({
  base: "./",
  plugins: [svelte()],
  worker: { format: "es" },
});
