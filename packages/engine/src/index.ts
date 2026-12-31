// @candela/engine — M1-1 foundation: scene graph, bounds/frustum culling,
// box/plane primitives, and the RenderDevice abstraction (issue #39).
// M1-3: PBR GGX math + WGSL/GLSL shader pair + colour management (#41).
// M1-5: forward+ renderer skeleton — single pass + Tier 0 depth pre-pass (#43).
// M1-4: HDR env precompute — equirect -> prefiltered cubemap mip chain (#42).
// M1-6: clustered light culling — compute (WebGPU) + CPU texture (WebGL2) (#44).
// M0 capability probe lives in spikes/m0 (#2); no three.js runtime (ADR-002).
/** Semver of the @candela/engine package. */
export const ENGINE_VERSION = "0.1.0";

export * from "./bake";
export * from "./bounds";
export * from "./camera";
export * from "./clusters";
export * from "./counts";
export * from "./csm";
export * from "./device";
export * from "./env";
export * from "./gi";
export * from "./gltf";
export * from "./gtao";
export * from "./math";
export * from "./meshlets";
export * from "./node";
export * from "./octa";
export * from "./pbr";
export * from "./primitives";
export * from "./probes";
export * from "./proxies";
export * from "./renderer";
export * from "./sdf";
// scene-helpers.ts is the demo-artifact surface (apps/web/engine.js);
// not re-exported here — several names intentionally shadow the typed
// engine modules they were mirrored from (#204 tracks deduping them).
export * from "./shaders";
export * from "./smoke-demo";
export * from "./ssao";
export * from "./ssgi";
export * from "./submission";
