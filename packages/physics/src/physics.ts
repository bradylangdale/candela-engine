// ADR-005: Rapier WASM world driven by a fixed-step accumulator.
// M3-1 (#166): the world is stepped only at a fixed timestep (1/60 s
// by default); render poses are interpolated between the previous and
// current physics state. Stepping is headless — no GL context needed.
import RAPIER from "@dimforge/rapier3d/rapier.js";

/** 3D vector as a readonly [x, y, z] tuple. */
export type Vec3 = readonly [number, number, number];
/** Supported collider/body shape kinds. */
export type BodyKind = "box" | "sphere" | "capsule";

/** Options for spawning a rigid body via addBody(). */
export interface AddBodyOptions {
  /** World-space spawn position. Default [0, 0, 0]. */
  position?: Vec3;
  /** Initial linear velocity. Default [0, 0, 0]. */
  linvel?: Vec3;
  /** Fixed (non-dynamic) body, e.g. a floor. Default false. */
  fixed?: boolean;
}

/** Snapshot of accumulator, interpolation, and step counters. */
export interface PhysicsStats {
  /** Fixed steps executed since construction. */
  stepCount: number;
  /** Leftover accumulated time not yet stepped, in seconds. */
  accumulator: number;
  /** Interpolation factor in [0, 1) between prev and current state. */
  alpha: number;
  /** Time dropped by the max-steps cap, in seconds (accumulator resets). */
  droppedTime: number;
  bodyCount: number;
}

/** Options for constructing a PhysicsWorld. */
export interface PhysicsWorldOptions {
  /** Gravity vector. Default [0, -9.81, 0]. */
  gravity?: Vec3;
  /** Fixed simulation step in seconds. Default 1/60. */
  fixedStep?: number;
  /** Max fixed steps per advance() call. Default 5 (never spiral). */
  maxStepsPerFrame?: number;
}

interface BodyRecord {
  rapier: RAPIER.RigidBody;
  prev: [number, number, number];
  colliderHandle: number;
}

const DEFAULT_FIXED_STEP = 1 / 60;
const DEFAULT_MAX_STEPS = 5;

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
 * Rapier world with a fixed-step accumulator and render interpolation.
 *
 * `advance(frameDt)` accumulates real frame time and steps the world
 * only in whole fixed steps; excess time beyond `maxStepsPerFrame`
 * is dropped (accumulator reset) so a slow frame never spirals.
 * `getInterpolatedPose` blends prev/current state with the accumulator
 * alpha, so render poses never teleport on frame-time spikes.
 */
export class PhysicsWorld {
  readonly fixedStep: number;
  readonly maxStepsPerFrame: number;
  private readonly world: RAPIER.World;
  private readonly bodies = new Map<string, BodyRecord>();
  private readonly colliderToBody = new Map<number, string>();
  private nextId = 1;
  private accumulator = 0;
  private stepCount = 0;
  private droppedTime = 0;

  constructor(options: PhysicsWorldOptions = {}) {
    const fixedStep = options.fixedStep ?? DEFAULT_FIXED_STEP;
    if (!Number.isFinite(fixedStep) || fixedStep <= 0) {
      throw new RangeError("fixedStep must be a positive finite number");
    }
    const maxStepsPerFrame = options.maxStepsPerFrame ?? DEFAULT_MAX_STEPS;
    if (!Number.isInteger(maxStepsPerFrame) || maxStepsPerFrame <= 0) {
      throw new RangeError("maxStepsPerFrame must be a positive integer");
    }
    this.fixedStep = fixedStep;
    this.maxStepsPerFrame = maxStepsPerFrame;
    const gravity = requireFiniteVec3(
      options.gravity ?? [0, -9.81, 0],
      "gravity",
    );
    this.world = new RAPIER.World({
      x: gravity[0],
      y: gravity[1],
      z: gravity[2],
    });
    this.world.timestep = fixedStep;
  }

  /**
   * Create a body. `size` is kind-specific: box = full extents
   * [x, y, z], sphere = [radius], capsule = [halfHeight, radius].
   * Returns a stable string id ("body-1", ...).
   */
  addBody(
    kind: BodyKind,
    size: number[],
    options: AddBodyOptions = {},
  ): string {
    if (!size.every((n) => Number.isFinite(n) && n > 0)) {
      throw new RangeError("size must contain only positive finite numbers");
    }
    let desc: RAPIER.ColliderDesc;
    switch (kind) {
      case "box": {
        if (size.length !== 3)
          throw new RangeError("box size must be [x, y, z]");
        const [sx, sy, sz] = size;
        if (sx === undefined || sy === undefined || sz === undefined) {
          throw new RangeError("box size must be [x, y, z]");
        }
        desc = RAPIER.ColliderDesc.cuboid(sx / 2, sy / 2, sz / 2);
        break;
      }
      case "sphere": {
        if (size.length < 1 || size[0] === undefined) {
          throw new RangeError("sphere size must be [radius]");
        }
        desc = RAPIER.ColliderDesc.ball(size[0]);
        break;
      }
      case "capsule": {
        if (
          size.length !== 2 ||
          size[0] === undefined ||
          size[1] === undefined
        ) {
          throw new RangeError("capsule size must be [halfHeight, radius]");
        }
        desc = RAPIER.ColliderDesc.capsule(size[0], size[1]);
        break;
      }
    }
    const position = requireFiniteVec3(
      options.position ?? [0, 0, 0],
      "position",
    );
    const bodyDesc = options.fixed
      ? RAPIER.RigidBodyDesc.fixed()
      : RAPIER.RigidBodyDesc.dynamic();
    bodyDesc.setTranslation(position[0], position[1], position[2]);
    if (options.linvel) {
      const linvel = requireFiniteVec3(options.linvel, "linvel");
      bodyDesc.setLinvel(linvel[0], linvel[1], linvel[2]);
    }
    const body = this.world.createRigidBody(bodyDesc);
    const collider = this.world.createCollider(desc, body);
    const id = `body-${this.nextId++}`;
    this.bodies.set(id, {
      rapier: body,
      prev: [position[0], position[1], position[2]],
      colliderHandle: collider.handle,
    });
    this.colliderToBody.set(collider.handle, id);
    return id;
  }

  /**
   * Accumulate `frameDt` seconds of real time and step the world in
   * whole fixed steps. Returns the number of steps executed.
   * Negative or non-finite frame times are rejected, not absorbed.
   */
  advance(frameDt: number): number {
    if (!Number.isFinite(frameDt) || frameDt < 0) {
      throw new RangeError("frameDt must be a non-negative finite number");
    }
    this.accumulator += frameDt;
    let steps = 0;
    while (
      this.accumulator >= this.fixedStep &&
      steps < this.maxStepsPerFrame
    ) {
      for (const record of this.bodies.values()) {
        const t = record.rapier.translation();
        record.prev = [t.x, t.y, t.z];
      }
      this.world.step();
      this.accumulator -= this.fixedStep;
      steps += 1;
      this.stepCount += 1;
    }
    if (steps === this.maxStepsPerFrame && this.accumulator >= this.fixedStep) {
      // Cap hit with time still queued: drop the excess instead of
      // spiralling into ever more catch-up steps on later frames.
      this.droppedTime += this.accumulator;
      this.accumulator = 0;
    }
    return steps;
  }

  /** Alias matching the original stub shape: advance by `dt` of frame time. */
  step(dt: number): void {
    this.advance(dt);
  }

  /** Current (post-step) translation of a body. */
  getPose(id: string): [number, number, number] {
    const record = this.requireBody(id);
    const t = record.rapier.translation();
    return [t.x, t.y, t.z];
  }

  /**
   * Pose interpolated between the previous and current physics state
   * using the accumulator alpha. Between steps this is the render pose;
   * after a step it sits `alpha` of the way from prev to current.
   */
  getInterpolatedPose(id: string): [number, number, number] {
    const record = this.requireBody(id);
    const current = this.getPose(id);
    const alpha = this.alpha();
    return [
      record.prev[0] + (current[0] - record.prev[0]) * alpha,
      record.prev[1] + (current[1] - record.prev[1]) * alpha,
      record.prev[2] + (current[2] - record.prev[2]) * alpha,
    ];
  }

  /** Cast a ray; returns the hit body id (or `collider:<handle>`), else null. */
  raycast(origin: Vec3, dir: Vec3): string | null {
    const o = requireFiniteVec3(origin, "origin");
    const d = requireFiniteVec3(dir, "dir");
    const hit = this.world.castRay(
      new RAPIER.Ray(
        { x: o[0], y: o[1], z: o[2] },
        { x: d[0], y: d[1], z: d[2] },
      ),
      Number.POSITIVE_INFINITY,
      true,
    );
    if (!hit) return null;
    return (
      this.colliderToBody.get(hit.collider.handle) ??
      `collider:${hit.collider.handle}`
    );
  }

  /** Debug-draw buffers from Rapier, as flat Float32Arrays. */
  debugRender(): { vertices: Float32Array; colors: Float32Array } {
    const buffers = this.world.debugRender();
    return {
      vertices: new Float32Array(buffers.vertices),
      colors: new Float32Array(buffers.colors),
    };
  }

  /** Explicit harness output: step count / accumulator state, no literals. */
  getStats(): PhysicsStats {
    return {
      stepCount: this.stepCount,
      accumulator: this.accumulator,
      alpha: this.alpha(),
      droppedTime: this.droppedTime,
      bodyCount: this.bodies.size,
    };
  }

  /** `__lumen`-style handle for headless harnesses: same stats, by reference. */
  get lumen(): PhysicsStats {
    return this.getStats();
  }

  free(): void {
    this.world.free();
    this.bodies.clear();
    this.colliderToBody.clear();
  }

  private alpha(): number {
    return this.fixedStep > 0 ? this.accumulator / this.fixedStep : 0;
  }

  private requireBody(id: string): BodyRecord {
    const record = this.bodies.get(id);
    if (!record) throw new RangeError(`unknown body id: ${id}`);
    return record;
  }
}

export { PhysicsWorld as default };
