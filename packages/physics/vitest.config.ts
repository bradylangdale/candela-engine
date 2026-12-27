import wasm from "vite-plugin-wasm";
import { defineConfig } from "vitest/config";

// Rapier 0.21 imports its WASM binary as a module
// (`import * as wasm from "./rapier_wasm3d_bg.wasm"`). Vite's default
// asset handling returns a URL for .wasm, leaving wasm.memory
// undefined; the wasm plugin instantiates it as a real module.
export default defineConfig({
  plugins: [wasm()],
  test: {
    include: ["src/**/*.test.ts"],
    // Inline @dimforge/rapier3d so Vite (not Node's native .wasm
    // loader) owns the single WASM instance; externalizing splits
    // the glue heap and translation() reads undefined.
    server: { deps: { inline: true } },
  },
});
