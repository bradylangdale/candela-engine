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

/** Request kinds the bridge speaks: ping, load, run, tick, event, clear-handlers. */
export type BridgeRequestKind =
  "ping" | "load" | "run" | "tick" | "event" | "clear-handlers";

/** Id-tagged request: main thread -> worker. */
export interface BridgeRequest {
  /** Monotonic id; the worker echoes it so responses pair up. */
  id: number;
  /** Kind of request. */
  kind: BridgeRequestKind;
  /** Python source for `load` / `run`; absent for `ping`. */
  source?: string;
  /** Dedupe key for the load hook: same loadId runs the hook once. */
  loadId?: string;
  /** Frame dt in seconds for `tick` (default 1/60). */
  dt?: number;
  /** Input event name for `event` (e.g. "click"). */
  name?: string;
  /** Payload delivered to `input.on` handlers for `event`. */
  payload?: unknown;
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
  /** Physics body state after the request, when physics is present. */
  physics?: PhysicsBodyState[];
  /** Ticks executed so far, present on `tick`. */
  tickCount?: number;
  /** Handler + physics-step overhead in ms for the last `tick`. */
  overheadMs?: number;
  /** Handlers fired for an `event` request. */
  handlerCount?: number;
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

/** One physics body as the Python `candela.physics` layer reports it. */
export interface PhysicsBodyState {
  /** Stable id ("body-1", ...), matching packages/physics. */
  id: string;
  /** Shape kind the body was added with (box/sphere/capsule/cylinder/...). */
  kind: string;
  /** Kind-specific size: box [x,y,z], sphere [radius], capsule [halfHeight, radius]. */
  size: number[];
  /** World-space position. */
  position: Vec3;
  /** Orientation quaternion [x, y, z, w] (#217). */
  rotation: readonly [number, number, number, number];
  /** Orientation as XYZ euler degrees (#217). */
  eulerDeg: Vec3;
  /** Linear velocity. */
  velocity: Vec3;
  /** Angular velocity, rad/s (#217). */
  angvel: Vec3;
  /** Rigid body type (#217). */
  bodyType: string;
  /** Mass (kg-ish Rapier units). */
  mass: number;
  /** Whether the body is fixed (non-dynamic). */
  fixed: boolean;
  /** Whether the body is asleep. */
  sleeping: boolean;
  /** Whether the collider is a sensor. */
  sensor: boolean;
}

/** Collision event shape, identical to packages/physics CollisionEvent. */
export interface PythonCollisionEvent {
  /** Always "collision". */
  type: "collision";
  /** True when the contact started, false when it ended. */
  added: boolean;
  /** First body id. */
  bodyA: string;
  /** Second body id. */
  bodyB: string;
}

/** Contact-force event shape, identical to packages/physics ContactForceEvent. */
export interface PythonContactForceEvent {
  /** Always "contact-force". */
  type: "contact-force";
  /** First body id. */
  bodyA: string;
  /** Second body id. */
  bodyB: string;
  /** Sum of force magnitudes for the pair. */
  totalForceMagnitude: number;
  /** Largest force magnitude at a contact point. */
  maxForceMagnitude: number;
}

/** Union of the physics events `candela.physics.on_event` subscribes. */
/** Sensor intersection event shape (#217). */
export interface PythonSensorEvent {
  type: "sensor";
  added: boolean;
  bodyA: string;
  bodyB: string;
}

/** Union of physics events delivered to Python handlers. */
export type PythonPhysicsEvent =
  PythonCollisionEvent | PythonContactForceEvent | PythonSensorEvent;

/** Registry of Python input handlers by event name. */
export class InputRegistry {
  private readonly handlers = new Map<
    string,
    Set<(payload: unknown) => void>
  >();

  /** Register a handler for an event name; returns an unsubscribe function. */
  on(name: string, handler: (payload: unknown) => void): () => void {
    const set = this.handlers.get(name) ?? new Set();
    set.add(handler);
    this.handlers.set(name, set);
    return () => set.delete(handler);
  }

  /** Fire all handlers for a name; returns the number fired. */
  emit(name: string, payload?: unknown): number {
    let fired = 0;
    for (const h of this.handlers.get(name) ?? []) {
      h(payload);
      fired += 1;
    }
    return fired;
  }

  /** Alias for emit(). */
  fire(name: string, payload?: unknown): number {
    return this.emit(name, payload);
  }
}

/** Result of one TickRegistry.tick call. */
export interface TickReport {
  /** Ticks executed so far (including this one). */
  tickCount: number;
  /** Handler dispatch overhead in ms for this tick. */
  overheadMs: number;
}

/**
 * Animate tick registry mirroring the Python `candela.animate` layer:
 * handlers run once per tick with the frame dt. Tick overhead is
 * measured so callers can assert the <1 ms SCOPE budget.
 */
export class TickRegistry {
  private readonly handlers = new Set<(dt: number) => void>();
  /** Ticks executed since construction. */
  tickCount = 0;

  /** Register an animate handler; returns an unsubscribe function. */
  animate(handler: (dt: number) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Run all handlers with dt; returns tick count and overhead in ms. */
  tick(dt: number): TickReport {
    const t0 = performance.now();
    for (const h of [...this.handlers]) h(dt);
    this.tickCount += 1;
    return { tickCount: this.tickCount, overheadMs: performance.now() - t0 };
  }
}
