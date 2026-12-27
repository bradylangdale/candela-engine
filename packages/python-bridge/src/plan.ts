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
  | "ping"
  | "load"
  | "run"
  | "tick"
  | "event"
  | "clear-handlers";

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

/** One physics body as the Python `lumen.physics` layer reports it. */
export interface PhysicsBodyState {
  /** Stable id ("body-1", ...), matching packages/physics. */
  id: string;
  /** Shape kind the body was added with. */
  kind: SpawnKind;
  /** Kind-specific size: box [x,y,z], sphere [radius], capsule [halfHeight, radius]. */
  size: number[];
  /** World-space position. */
  position: Vec3;
  /** Linear velocity. */
  velocity: Vec3;
  /** Whether the body is fixed (non-dynamic). */
  fixed: boolean;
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

/** Union of the physics events `lumen.physics.on_event` subscribes. */
export type PythonPhysicsEvent = PythonCollisionEvent | PythonContactForceEvent;

/** Options for PhysicsRegistry.addBody, mirroring PhysicsWorld. */
export interface AddPhysicsBodyOptions {
  /** World-space spawn position. Default [0, 0, 0]. */
  position?: Vec3;
  /** Initial linear velocity. Default [0, 0, 0]. */
  linvel?: Vec3;
  /** Fixed (non-dynamic) body. Default false. */
  fixed?: boolean;
}

const DEFAULT_FIXED_STEP = 1 / 60;
const DEFAULT_MAX_STEPS = 5;

/** Contact-radius approximation: sphere -> radius, box -> half max extent, capsule -> max(halfHeight, radius). */
export function bodyRadius(kind: SpawnKind, size: readonly number[]): number {
  switch (kind) {
    case "sphere":
      return size[0] ?? 0;
    case "capsule":
      return Math.max(size[0] ?? 0, size[1] ?? 0);
    case "box":
      return (size.length ? Math.max(...size) : 0) / 2;
  }
}

function requireFiniteVec3(v: Vec3, name: string): [number, number, number] {
  if (
    !Array.isArray(v) ||
    v.length !== 3 ||
    v.some((n) => !Number.isFinite(n))
  ) {
    throw new RangeError(`${name} must be a finite [x, y, z] tuple`);
  }
  return [v[0] as number, v[1] as number, v[2] as number];
}

/**
 * Fixed-step (1/60) physics registry mirroring the Python
 * `lumen.physics` layer: gravity integration, sphere-approximate
 * contacts, and collision / contact-force event dispatch. Mirrors
 * packages/physics PhysicsWorld semantics without Rapier so the
 * main thread can predict what the worker will report.
 */
export class PhysicsRegistry {
  private readonly bodies = new Map<string, PhysicsBodyState>();
  private readonly contacts = new Set<string>();
  private readonly collisionHandlers = new Set<
    (e: PythonCollisionEvent) => void
  >();
  private readonly forceHandlers = new Set<
    (e: PythonContactForceEvent) => void
  >();
  private nextId = 1;
  private accumulator = 0;
  /** Fixed steps executed since construction. */
  stepCount = 0;

  /** Create a body; returns its state. Throws RangeError on bad size/position. */
  addBody(
    kind: SpawnKind,
    size: number[],
    options: AddPhysicsBodyOptions = {},
  ): PhysicsBodyState {
    const expected = { box: 3, sphere: 1, capsule: 2 }[kind];
    if (
      size.length !== expected ||
      !size.every((n) => Number.isFinite(n) && n > 0)
    ) {
      throw new RangeError(
        `${kind} size must be ${expected} positive finite number(s)`,
      );
    }
    const position = requireFiniteVec3(
      options.position ?? [0, 0, 0],
      "position",
    );
    const velocity = requireFiniteVec3(options.linvel ?? [0, 0, 0], "linvel");
    const state: PhysicsBodyState = {
      id: `body-${this.nextId++}`,
      kind,
      size: [...size],
      position,
      velocity,
      fixed: options.fixed ?? false,
    };
    this.bodies.set(state.id, state);
    return state;
  }

  /** Current position of a body. */
  getPosition(id: string): Vec3 {
    return this.require(id).position;
  }

  /** Current velocity of a body. */
  getVelocity(id: string): Vec3 {
    return this.require(id).velocity;
  }

  /** Set a body's linear velocity. */
  setVelocity(id: string, velocity: Vec3): void {
    this.require(id).velocity = requireFiniteVec3(velocity, "velocity");
  }

  /** Register a collision handler; returns an unsubscribe function. */
  onCollision(handler: (e: PythonCollisionEvent) => void): () => void {
    this.collisionHandlers.add(handler);
    return () => this.collisionHandlers.delete(handler);
  }

  /** Register a contact-force handler; returns an unsubscribe function. */
  onContactForce(handler: (e: PythonContactForceEvent) => void): () => void {
    this.forceHandlers.add(handler);
    return () => this.forceHandlers.delete(handler);
  }

  /** All bodies in insertion order. */
  list(): PhysicsBodyState[] {
    return [...this.bodies.values()];
  }

  /**
   * Advance by dt seconds in whole 1/60 fixed steps (max 5, excess
   * dropped). Returns the number of steps executed.
   */
  step(dt: number): number {
    if (!Number.isFinite(dt) || dt < 0)
      throw new RangeError("dt must be a non-negative finite number");
    this.accumulator += dt;
    let steps = 0;
    while (
      this.accumulator >= DEFAULT_FIXED_STEP &&
      steps < DEFAULT_MAX_STEPS
    ) {
      this.fixedStep();
      this.accumulator -= DEFAULT_FIXED_STEP;
      steps += 1;
      this.stepCount += 1;
    }
    if (steps === DEFAULT_MAX_STEPS && this.accumulator >= DEFAULT_FIXED_STEP) {
      this.accumulator = 0;
    }
    return steps;
  }

  /** Alias for step(). */
  advance(dt: number): number {
    return this.step(dt);
  }

  private fixedStep(): void {
    const h = DEFAULT_FIXED_STEP;
    for (const body of this.bodies.values()) {
      if (body.fixed) continue;
      body.velocity = [
        body.velocity[0],
        body.velocity[1] - 9.81 * h,
        body.velocity[2],
      ];
      body.position = [
        body.position[0] + body.velocity[0] * h,
        body.position[1] + body.velocity[1] * h,
        body.position[2] + body.velocity[2] * h,
      ] as Vec3;
    }
    const bodies = [...this.bodies.values()];
    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        this.resolvePair(
          bodies[i] as PhysicsBodyState,
          bodies[j] as PhysicsBodyState,
        );
      }
    }
  }

  private resolvePair(a: PhysicsBodyState, b: PhysicsBodyState): void {
    const dx = a.position[0] - b.position[0];
    const dy = a.position[1] - b.position[1];
    const dz = a.position[2] - b.position[2];
    const dist = Math.hypot(dx, dy, dz);
    const reach = bodyRadius(a.kind, a.size) + bodyRadius(b.kind, b.size);
    const key = `${a.id}|${b.id}`;
    if (dist < reach) {
      const n: Vec3 = dist > 0 ? [dx / dist, dy / dist, dz / dist] : [0, 1, 0];
      const relBefore: [number, number, number] = [
        a.velocity[0] - b.velocity[0],
        a.velocity[1] - b.velocity[1],
        a.velocity[2] - b.velocity[2],
      ];
      const push = reach - dist;
      if (!a.fixed && !b.fixed) {
        a.position = [
          a.position[0] + (n[0] * push) / 2,
          a.position[1] + (n[1] * push) / 2,
          a.position[2] + (n[2] * push) / 2,
        ] as Vec3;
        b.position = [
          b.position[0] - (n[0] * push) / 2,
          b.position[1] - (n[1] * push) / 2,
          b.position[2] - (n[2] * push) / 2,
        ] as Vec3;
      } else if (!a.fixed) {
        a.position = [
          a.position[0] + n[0] * push,
          a.position[1] + n[1] * push,
          a.position[2] + n[2] * push,
        ] as Vec3;
      } else if (!b.fixed) {
        b.position = [
          b.position[0] - n[0] * push,
          b.position[1] - n[1] * push,
          b.position[2] - n[2] * push,
        ] as Vec3;
      }
      for (const dyn of [a, b]) {
        if (dyn.fixed) continue;
        const vn =
          dyn.velocity[0] * n[0] +
          dyn.velocity[1] * n[1] +
          dyn.velocity[2] * n[2];
        if (vn > 0) {
          dyn.velocity = [
            dyn.velocity[0] - n[0] * vn,
            dyn.velocity[1] - n[1] * vn,
            dyn.velocity[2] - n[2] * vn,
          ] as Vec3;
        }
      }
      if (!this.contacts.has(key)) {
        this.contacts.add(key);
        const approaching = Math.max(
          0,
          -(relBefore[0] * n[0] + relBefore[1] * n[1] + relBefore[2] * n[2]),
        );
        const total = Math.round(approaching * 10 * 1000) / 1000;
        for (const h of this.collisionHandlers)
          h({ type: "collision", added: true, bodyA: a.id, bodyB: b.id });
        for (const h of this.forceHandlers)
          h({
            type: "contact-force",
            bodyA: a.id,
            bodyB: b.id,
            totalForceMagnitude: total,
            maxForceMagnitude: total,
          });
      }
    } else if (this.contacts.has(key)) {
      this.contacts.delete(key);
      for (const h of this.collisionHandlers)
        h({ type: "collision", added: false, bodyA: a.id, bodyB: b.id });
    }
  }

  private require(id: string): PhysicsBodyState {
    const body = this.bodies.get(id);
    if (!body) throw new RangeError(`unknown body id: ${id}`);
    return body;
  }
}

/**
 * Input event registry mirroring the Python `lumen.input` layer:
 * on(name, handler) registers, emit(name, payload) fires handlers
 * and returns how many ran.
 */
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
 * Animate tick registry mirroring the Python `lumen.animate` layer:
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
