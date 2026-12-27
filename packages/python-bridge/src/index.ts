// ADR-004: Pyodide in a worker, `lumen` module injected.
// M4-1 (#176) implements the bridge; this replaces the stub that fixed
// the shape only.

export * from "./api";
export * from "./plan";
export {
  buildWorkerSource,
  LUMEN_PYTHON_PRELUDE,
  PYODIDE_CDN,
  PYODIDE_VERSION,
  PYTHON_MODULE,
} from "./worker-source";

import {
  type BridgeRequest,
  type BridgeResponse,
  createIdCounter,
  LoadOnceGuard,
  normalizeError,
  type SceneObjectState,
} from "./plan";
import { buildWorkerSource, PYODIDE_CDN } from "./worker-source";

/** Python bridge: load a script (hook runs once), run code, tick, dispatch input, dispose. */
export interface PythonBridge {
  load(source: string, loadId?: string): Promise<void>;
  run(code: string): Promise<unknown>;
  /** One frame tick (animate handlers + fixed-step physics) in the worker. */
  tick(dt?: number): Promise<{ tickCount: number; overheadMs: number }>;
  /** Fire a synthetic input event at `lumen.input` handlers. */
  dispatch(name: string, payload?: unknown): Promise<number>;
  dispose(): void;
}

/** What the bridge reports after a successful load / run. */
export interface PythonBridgeReport {
  ok: boolean;
  loadMs?: number | undefined;
  version?: string | undefined;
  loadHookCount?: number | undefined;
  state?: SceneObjectState[] | undefined;
  physics?: import("./plan").PhysicsBodyState[] | undefined;
  tickCount?: number | undefined;
  overheadMs?: number | undefined;
  error?: string | undefined;
}

/** Options for constructing a PythonBridge. */
export interface PythonBridgeOptions {
  /** Worker factory override for tests; defaults to a Blob Worker. */
  workerFactory?: (source: string) => Worker;
  /** Pyodide CDN indexURL (default: jsDelivr v0.27.4, decision #175). */
  indexURL?: string;
}

type Pending = {
  resolve: (value: BridgeResponse) => void;
  reject: (reason: Error) => void;
};

/**
 * Main-thread client for the Pyodide worker. Id-tagged postMessage
 * request/response pairs every reply with its request; the load hook
 * runs once per loadId (guarded main-side and worker-side).
 */
export class PythonBridgeClient implements PythonBridge {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private readonly nextId = createIdCounter();
  private readonly loadGuard = new LoadOnceGuard();
  private disposed = false;
  /** Last report from a successful ping/load/run. */
  report: PythonBridgeReport = { ok: false };

  constructor(options: PythonBridgeOptions = {}) {
    const factory =
      options.workerFactory ??
      ((source: string) =>
        new Worker(
          URL.createObjectURL(new Blob([source], { type: "text/javascript" })),
        ));
    this.worker = factory(buildWorkerSource(options.indexURL ?? PYODIDE_CDN));
    this.worker.onmessage = (event: MessageEvent<BridgeResponse>) =>
      this.onMessage(event.data);
    this.worker.onerror = (event: ErrorEvent) => {
      this.rejectAll(
        new Error(normalizeError(event.message || "worker error")),
      );
    };
  }

  async load(source: string, loadId?: string): Promise<void> {
    this.assertAlive();
    const id = loadId ?? source;
    if (!this.loadGuard.shouldRun(id)) return; // hook already ran for this load
    const response = await this.request({ kind: "load", source, loadId: id });
    if (!response.ok) throw new Error(response.error ?? "load failed");
    this.report = {
      ok: true,
      loadMs: response.loadMs,
      version: response.version,
      loadHookCount: response.loadHookCount,
      state: response.state,
      physics: response.physics,
    };
  }

  async run(code: string): Promise<unknown> {
    this.assertAlive();
    const response = await this.request({ kind: "run", source: code });
    if (!response.ok) throw new Error(response.error ?? "run failed");
    this.report = {
      ok: true,
      loadMs: response.loadMs,
      version: response.version,
      state: response.state,
    };
    return response.result ?? null;
  }

  /** One frame tick: animate handlers + fixed-step physics, worker-side. */
  async tick(dt = 1 / 60): Promise<{ tickCount: number; overheadMs: number }> {
    this.assertAlive();
    const response = await this.request({ kind: "tick", dt });
    if (!response.ok) throw new Error(response.error ?? "tick failed");
    this.report = {
      ...this.report,
      ok: true,
      physics: response.physics,
      tickCount: response.tickCount,
      overheadMs: response.overheadMs,
    };
    return {
      tickCount: response.tickCount ?? 0,
      overheadMs: response.overheadMs ?? 0,
    };
  }

  /** Fire a synthetic input event at `lumen.input` handlers. */
  async dispatch(name: string, payload?: unknown): Promise<number> {
    this.assertAlive();
    const response = await this.request({ kind: "event", name, payload });
    if (!response.ok) throw new Error(response.error ?? "event failed");
    return response.handlerCount ?? 0;
  }

  /** Ping the worker; returns loadMs/version from the worker side. */
  async ping(): Promise<PythonBridgeReport> {
    this.assertAlive();
    const response = await this.request({ kind: "ping" });
    if (!response.ok) throw new Error(response.error ?? "ping failed");
    this.report = {
      ok: true,
      loadMs: response.loadMs,
      version: response.version,
    };
    return this.report;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAll(new Error("bridge disposed"));
    this.worker.terminate();
  }

  private request(request: Omit<BridgeRequest, "id">): Promise<BridgeResponse> {
    const id = this.nextId();
    return new Promise<BridgeResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id });
    });
  }

  private onMessage(response: BridgeResponse): void {
    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.pending.delete(response.id);
    entry.resolve(response);
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error("bridge disposed");
  }
}

/** Create a PythonBridge backed by a module-type Blob worker. */
export function createPythonBridge(
  options: PythonBridgeOptions = {},
): PythonBridge {
  return new PythonBridgeClient(options);
}
