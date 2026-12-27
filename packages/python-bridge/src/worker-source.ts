// M4-1 (#176): the Pyodide worker as a Blob source string.
// ADR-004 / decision #175 option A: module-type Blob worker, Pyodide
// v0.27.4 from the jsDelivr CDN via `indexURL`, id-tagged postMessage
// request/response. The `lumen` module is injected into the Python
// namespace before any user code runs. apps/web/python-bridge.html
// carries a JS twin of this source (static pages have no bundler).

/** Pyodide version pinned for the bridge (decision #175). */
export const PYODIDE_VERSION = "v0.27.4";
/** jsDelivr CDN indexURL for the pinned Pyodide build. */
export const PYODIDE_CDN = `https://cdn.jsdelivr.net/pyodide/${PYODIDE_VERSION}/full`;
/** Name of the Python module injected before user code runs. */
export const PYTHON_MODULE = "lumen";

/**
 * Python prelude injected before user code: a `lumen` module with
 * `scene.spawn("box", ...)` returning an object with a `position`
 * get/set property and a `rotate(axis, angle)` method. State lives in
 * a Python-side registry; the worker extracts it after each request
 * and ships it as Float32Array transferables.
 */
export const LUMEN_PYTHON_PRELUDE = `
import types as _types

class _LumenObject:
    def __init__(self, hid, kind):
        self.id = hid
        self.kind = kind
        self._pos = [0.0, 0.0, 0.0]
        self._rot = [0.0, 0.0, 0.0]
    @property
    def position(self):
        return tuple(self._pos)
    @position.setter
    def position(self, value):
        vals = [float(v) for v in value]
        if len(vals) != 3:
            raise ValueError("position must have exactly 3 components")
        self._pos = vals
    def rotate(self, axis, angle_deg):
        idx = {"x": 0, "y": 1, "z": 2}.get(axis)
        if idx is None:
            raise ValueError("axis must be 'x', 'y', or 'z'")
        self._rot[idx] += float(angle_deg)

class _LumenScene:
    def __init__(self):
        self._objects = {}
        self._next = 0
    def spawn(self, kind, position=None, **_kwargs):
        if kind not in ("box", "sphere", "capsule"):
            raise ValueError("unknown kind: %r" % (kind,))
        self._next += 1
        obj = _LumenObject("obj-%d" % self._next, kind)
        if position is not None:
            obj.position = position
        self._objects[obj.id] = obj
        return obj
    def state(self):
        return [{"id": o.id, "kind": o.kind,
                 "position": list(o._pos), "rotation": list(o._rot)}
                for o in self._objects.values()]

lumen = _types.SimpleNamespace(scene=_LumenScene())
`;

/** Build the worker source: import pyodide, inject `lumen`, serve requests. */
export function buildWorkerSource(indexURL: string = PYODIDE_CDN): string {
  return `
const CDN = ${JSON.stringify(indexURL)};
const t0 = performance.now();
let py = null, loadMs = null, version = null;
const loadedIds = new Set();

function reportState() {
  // Extract scene state as JSON, then ship transforms as typed arrays.
  const raw = py.runPython(
    "import json; json.dumps(lumen.scene.state())");
  const objects = JSON.parse(raw);
  const positions = new Float32Array(objects.length * 3);
  const rotations = new Float32Array(objects.length * 3);
  objects.forEach((o, i) => {
    positions[i * 3] = o.position[0]; positions[i * 3 + 1] = o.position[1]; positions[i * 3 + 2] = o.position[2];
    rotations[i * 3] = o.rotation[0]; rotations[i * 3 + 1] = o.rotation[1]; rotations[i * 3 + 2] = o.rotation[2];
  });
  return { objects, positions, rotations };
}

async function init() {
  const { loadPyodide } = await import(CDN + '/pyodide.mjs');
  py = await loadPyodide({ indexURL: CDN });
  loadMs = Math.round(performance.now() - t0);
  version = py.versionString || py.version || '0.27.4';
  py.runPython(${JSON.stringify(LUMEN_PYTHON_PRELUDE)});
  ready = true;
  for (const e of queue) void handle(e);
  queue.length = 0;
}

init().catch(e => postMessage({ id: 0, ok: false, loadMs: Math.round(performance.now() - t0), error: String(e && e.message || e) }));
let ready = false;
const queue = [];
onmessage = (e) => { if (!ready) { queue.push(e); return; } void handle(e); };
async function handle(e) {
  const { id, kind, source, loadId } = e.data || {};
  if (!py) {
    postMessage({ id, ok: false, error: 'pyodide not ready' });
    return;
  }
  try {
    if (kind === 'ping') {
      postMessage({ id, ok: true, loadMs, version });
      return;
    }
    if (kind === 'load') {
      // Load hook runs exactly once per loadId.
      if (loadId && loadedIds.has(loadId)) {
        postMessage({ id, ok: true, loadHookCount: 1, skipped: true });
        return;
      }
      await py.runPythonAsync(source);
      if (loadId) loadedIds.add(loadId);
      const state = reportState();
      postMessage(
        { id, ok: true, loadHookCount: 1, state: state.objects,
          positions: state.positions, rotations: state.rotations },
        [state.positions.buffer, state.rotations.buffer]);
      return;
    }
    if (kind === 'run') {
      const value = await py.runPythonAsync(source);
      const state = reportState();
      postMessage(
        { id, ok: true, result: value === undefined ? null : String(value),
          state: state.objects,
          positions: state.positions, rotations: state.rotations },
        [state.positions.buffer, state.rotations.buffer]);
      return;
    }
    postMessage({ id, ok: false, error: 'unknown kind: ' + kind });
  } catch (err) {
    // Script errors surface as bridge errors, not a hung worker.
    postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
}
`;
}
