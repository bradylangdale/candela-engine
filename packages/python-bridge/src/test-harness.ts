// #217 test harness: real Pyodide + real Rapier backend in Node.
// The prelude delegates to `_candela_physics_backend`; here that is
// createPhysicsBackend(PhysicsWorld) exactly as the worker builds
// it — no fake sim anywhere in the test path.
import { PhysicsWorld } from "../../physics/src/physics";
import { CANDELA_PYTHON_PRELUDE, PHYSICS_BACKEND_JS } from "./worker-source";

// biome-ignore lint/suspicious/noExplicitAny: pyodide has no bundled types here
type Pyodide = any;

let pyPromise: Promise<Pyodide> | undefined;

async function loadPy(): Promise<Pyodide> {
  if (!pyPromise) {
    pyPromise = (async () => {
      const { loadPyodide } = await import("pyodide");
      return loadPyodide();
    })();
  }
  return pyPromise;
}

/** Fresh Python namespace with prelude + real physics backend. */
export async function freshCandela(): Promise<{
  run: (code: string) => unknown;
  runJson: <T>(code: string) => T;
}> {
  const py = await loadPy();
  // biome-ignore lint/security/noGlobalEval: backend source is ours
  const createPhysicsBackend = eval(
    `${PHYSICS_BACKEND_JS}; createPhysicsBackend`,
  ) as (ctor: typeof PhysicsWorld) => unknown;
  const ns = py.globals.get("dict")();
  ns.set("_candela_physics_backend", createPhysicsBackend(PhysicsWorld));
  let stdout = "";
  py.setStdout({
    batched: (line: string) => {
      stdout += `${line}\n`;
    },
  });
  const run = (code: string): unknown => py.runPython(code, { globals: ns });
  run(CANDELA_PYTHON_PRELUDE);
  return {
    run,
    runJson: <T>(code: string): T => {
      stdout = "";
      const value = run(code);
      const text = typeof value === "string" ? value : stdout.trim();
      return JSON.parse(text) as T;
    },
  };
}
