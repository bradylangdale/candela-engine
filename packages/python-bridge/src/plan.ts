// M4-1 (#176) plan layer: pure, DOM-free protocol + scene state for the
// Python bridge. The worker (worker-source.ts) and the main thread
// (index.ts) both speak this; vitest exercises it without a browser.

/** 3D vector as a readonly [x, y, z] tuple. */
export type Vec3 = readonly [number, number, number];

/** Shape kinds the Python `scene.spawn` accepts in M4-1. */
export type SpawnKind = "box" | "sphere" | "capsule";

/** One spawned object's transform state, as the worker reports it. */
export interface SceneObjectState {
  id: string;
  kind: SpawnKind;
  /** World-space position. */
  position: Vec3;
  /** Accumulated Euler rotation in degrees, [x, y, z]. */
  rotation: Vec3;
}

/** Request kinds the bridge speaks: ping, load, run. */
export type BridgeRequestKind = "ping" | "load" | "run";

/** Id-tagged request: main thread -> worker. */
export interface BridgeRequest {
  /** Monotonic id; the worker echoes it so responses pair up. */
  id: number;
  kind: BridgeRequestKind;
  /** Python source for `load` / `run`; absent for `ping`. */
  source?: string;
  /** Dedupe key for the load hook: same loadId runs the hook once. */
  loadId?: string;
}

/** Response: worker -> main thread. */
export interface BridgeResponse {
  id: number;
  ok: boolean;
  /** Worker-side Pyodide load time (ms), present on `ping`. */
  loadMs?: number;
  /** Pyodide version string, present on `ping`. */
  version?: string;
  /** `run` result repr, or null when the script returned nothing. */
  result?: string | null;
  /** Error message when ok is false — never a bare failure. */
  error?: string;
  /** Load-hook executions for this loadId (1 after the first load). */
  loadHookCount?: number;
  /** Scene state after the request, when the request mutated it. */
  state?: SceneObjectState[];
}

/** Sequential id source shared by request senders. */
export function createIdCounter(start = 1): () => number {
  let next = start;
  return () => next++;
}

/** Normalize any thrown value into a bridge error string. */
export function normalizeError(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  return String(value);
}

/**
 * Load-hook guard: a script's `load` hook runs exactly once per load.
 * Keyed by loadId (defaults to the source text itself), so re-sending
 * the same script — hot reload of an unchanged file, a retried load —
 * does not re-run the hook; a new loadId runs it once.
 */
export class LoadOnceGuard {
  private readonly seen = new Set<string>();

  /** True the first time a loadId is seen; false on every repeat. */
  shouldRun(loadId: string): boolean {
    if (this.seen.has(loadId)) return false;
    this.seen.add(loadId);
    return true;
  }

  /** How many times the hook has run for a loadId (0 or 1). */
  count(loadId: string): number {
    return this.seen.has(loadId) ? 1 : 0;
  }
}

/**
 * In-memory scene registry mirroring what the worker reports: spawn,
 * position get/set, and rotation accumulation. Mirrors
 * packages/physics addBody defaults (position defaults to origin).
 */
export class SceneRegistry {
  private readonly objects = new Map<string, SceneObjectState>();
  private counter = 0;

  spawn(kind: SpawnKind, position?: Vec3): SceneObjectState {
    this.counter += 1;
    const state: SceneObjectState = {
      id: `obj-${this.counter}`,
      kind,
      position: position ?? [0, 0, 0],
      rotation: [0, 0, 0],
    };
    this.objects.set(state.id, state);
    return state;
  }

  get(id: string): SceneObjectState | undefined {
    return this.objects.get(id);
  }

  setPosition(id: string, position: Vec3): SceneObjectState {
    const obj = this.require(id);
    if (position.some((v) => !Number.isFinite(v))) {
      throw new RangeError(
        `position must be finite, got [${position.join(", ")}]`,
      );
    }
    obj.position = [position[0], position[1], position[2]];
    return obj;
  }

  /** Accumulate `angleDeg` onto the named Euler axis ('x' | 'y' | 'z'). */
  rotate(
    id: string,
    axis: "x" | "y" | "z",
    angleDeg: number,
  ): SceneObjectState {
    const obj = this.require(id);
    const index = { x: 0, y: 1, z: 2 }[axis];
    const rotation: [number, number, number] = [
      obj.rotation[0],
      obj.rotation[1],
      obj.rotation[2],
    ];
    const current = rotation[index];
    if (current === undefined) throw new RangeError(`invalid axis: ${axis}`);
    rotation[index] = current + angleDeg;
    obj.rotation = rotation;
    return obj;
  }

  list(): SceneObjectState[] {
    return [...this.objects.values()];
  }

  private require(id: string): SceneObjectState {
    const obj = this.objects.get(id);
    if (!obj) throw new Error(`unknown scene object: ${id}`);
    return obj;
  }
}

/**
 * Typed-array state packet: one Float32Array of positions (3 floats per
 * object, in list order) and one of rotations. The worker posts these
 * with the buffers in the transfer list so large scenes don't copy.
 */
export interface StatePacket {
  ids: string[];
  positions: Float32Array;
  rotations: Float32Array;
}

/** Encode scene objects into a transferable Float32Array state packet. */
export function encodeStatePacket(
  objects: readonly SceneObjectState[],
): StatePacket {
  const positions = new Float32Array(objects.length * 3);
  const rotations = new Float32Array(objects.length * 3);
  objects.forEach((obj, i) => {
    positions[i * 3] = obj.position[0];
    positions[i * 3 + 1] = obj.position[1];
    positions[i * 3 + 2] = obj.position[2];
    rotations[i * 3] = obj.rotation[0];
    rotations[i * 3 + 1] = obj.rotation[1];
    rotations[i * 3 + 2] = obj.rotation[2];
  });
  return { ids: objects.map((o) => o.id), positions, rotations };
}

/** Decode a Float32Array state packet back into scene objects. */
export function decodeStatePacket(packet: StatePacket): SceneObjectState[] {
  return packet.ids.map((id, i) => ({
    id,
    // Kind is not carried in the typed arrays; callers that need it
    // join against the previous state. Default matches the M4-1 demo.
    kind: "box" as SpawnKind,
    position: [
      packet.positions[i * 3] ?? 0,
      packet.positions[i * 3 + 1] ?? 0,
      packet.positions[i * 3 + 2] ?? 0,
    ] as Vec3,
    rotation: [
      packet.rotations[i * 3] ?? 0,
      packet.rotations[i * 3 + 1] ?? 0,
      packet.rotations[i * 3 + 2] ?? 0,
    ] as Vec3,
  }));
}
