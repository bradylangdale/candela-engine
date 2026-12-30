import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

// #217: bridge tests run the real stack in Node — Pyodide + the
// Rapier PhysicsWorld backend. Rapier's WASM module import needs
// vite-plugin-wasm (declared by @candela/physics; resolved from there
// so the bridge needs no extra dependency/lockfile change).
const requireFromPhysics = createRequire(
  new URL("../physics/package.json", import.meta.url),
);
const wasm = requireFromPhysics("vite-plugin-wasm").default;

export default defineConfig({
  plugins: [wasm()],
  test: {
    include: ["src/**/*.test.ts"],
    server: { deps: { inline: true } },
    testTimeout: 60_000,
  },
});
