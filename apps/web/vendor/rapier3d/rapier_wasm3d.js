import * as glue from "./rapier_wasm3d_bg.js";
const importObject = { "./rapier_wasm3d_bg.js": {} };
for (const [k, v] of Object.entries(glue)) {
  if (typeof v === "function") importObject["./rapier_wasm3d_bg.js"][k] = v;
}
const wasmModule = await WebAssembly.compileStreaming(
  await fetch(new URL("./rapier_wasm3d_bg.wasm", import.meta.url)));
const instance = await WebAssembly.instantiate(wasmModule, importObject);
glue.__wbg_set_wasm(instance.exports);
export * from "./rapier_wasm3d_bg.js";
