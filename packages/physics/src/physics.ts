// ADR-005: Rapier WASM world driven by a fixed-step accumulator.
// M3-1 (#166): the world is stepped only at a fixed timestep (1/60 s
// by default); render poses are interpolated between the previous and
// current physics state. Stepping is headless — no GL context needed.
import RAPIER from "@dimforge/rapier3d/rapier.js";

/** 3D vector as a readonly [x, y, z] tuple. */
export type Vec3 = readonly [number, number, number];
/** Quaternion as a readonly [x, y, z, w] tuple. */
export type Quat = readonly [number, number, number, number];
/** Supported collider/body shape kinds. */
export type BodyKind = "box" | "sphere" | "capsule";

/** Options for spawning a rigid body via addBody(). */
export interface AddBodyOptions {
  /** World-space spawn position. Default [0, 0, 0]. */
  position?: Vec3;
  /** Initial orientation as a quaternion [x, y, z, w]. Default identity. */
  rotation?: Quat;
  /** Initial linear velocity. Default [0, 0, 0]. */
  linvel?: Vec3;
  /** Initial angular velocity [x, y, z] rad/s. Default [0, 0, 0]. */
  angvel?: Vec3;
  /** Fixed (non-dynamic) body, e.g. a floor. Default false. */
  fixed?: boolean;
  /** Kinematic body: "position" (position-based) or "velocity". */
  kinematic?: "position" | "velocity";
}

/**
 * Build a quaternion [x, y, z, w] from Euler angles in degrees,
 * applied in X→Y→Z order (extrinsic ZYX-free: q = qz * qy * qx).
 */
export function quatFromEulerDegrees(
  xDeg: number,
  yDeg: number,
  zDeg: number,
): Quat {
  const deg = Math.PI / 180;
  const hx = (xDeg * deg) / 2;
  const hy = (yDeg * deg) / 2;
  const hz = (zDeg * deg) / 2;
  const cx = Math.cos(hx);
  const sx = Math.sin(hx);
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cz = Math.cos(hz);
  const sz = Math.sin(hz);
  // qx ⊗ qy ⊗ qz composition in X→Y→Z application order:
  // result = qz * qy * qx (Hamilton product, w last).
  const qx = { x: sx, y: 0, z: 0, w: cx };
  const qy = { x: 0, y: sy, z: 0, w: cy };
  const qz = { x: 0, y: 0, z: sz, w: cz };
  const mul = (a: typeof qx, b: typeof qx) => ({
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  });
  const q = mul(mul(qz, qy), qx);
  return [q.x, q.y, q.z, q.w];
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
  jointCount: number;
}

/** Joint kinds available as impulse and multibody joints. */
export type JointKind = "prismatic" | "revolute" | "fixed" | "spherical";

/** Options for addImpulseJoint() / addMultibodyJoint(). */
export interface JointOptions {
  /** Local-space axis for prismatic/revolute joints. Default [1, 0, 0]. */
  axis?: Vec3;
  /** Anchor on the first body, in its local space. Default [0, 0, 0]. */
  anchor1?: Vec3;
  /** Anchor on the second body, in its local space. Default [0, 0, 0]. */
  anchor2?: Vec3;
  /** Joint travel limits [min, max] for prismatic/revolute joints. */
  limits?: readonly [number, number];
  /** Whether the joint's colliders collide with each other. Default true. */
  contactsEnabled?: boolean;
}

/** A contact start/end between two colliders, resolved to body ids. */
export interface CollisionEvent {
  type: "collision";
  /** True when the contact started (`added`), false when it ended (`removed`). */
  added: boolean;
  /** First body id (`body-N`), or `collider:<handle>` if unresolved. */
  bodyA: string;
  /** Second body id (`body-N`), or `collider:<handle>` if unresolved. */
  bodyB: string;
}

/** A contact-force event: summed force magnitudes for one collider pair. */
export interface ContactForceEvent {
  type: "contact-force";
  /** First body id (`body-N`), or `collider:<handle>` if unresolved. */
  bodyA: string;
  /** Second body id (`body-N`), or `collider:<handle>` if unresolved. */
  bodyB: string;
  /** Sum of the magnitudes of each force between the two colliders. */
  totalForceMagnitude: number;
  /** Magnitude of the largest force at a contact point. */
  maxForceMagnitude: number;
}

/** Union of collision and contact-force events. */
export type PhysicsEvent = CollisionEvent | ContactForceEvent;
/** Handler invoked once per collision added/removed event. */
export type CollisionHandler = (event: CollisionEvent) => void;
/** Handler invoked per contact-force event. */
export type ContactForceHandler = (event: ContactForceEvent) => void;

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
  prevQuat: [number, number, number, number];
  colliderHandle: number;
}

interface JointRecord {
  kind: "impulse" | "multibody";
  joint: RAPIER.ImpulseJoint | RAPIER.MultibodyJoint;
  bodyIds: [string, string];
}

const DEFAULT_FIXED_STEP = 1 / 60;
const DEFAULT_MAX_STEPS = 5;

function requireQuat(v: Quat, name: string): [number, number, number, number] {
  if (
    !Array.isArray(v) ||
    v.length !== 4 ||
    v.some((n) => !Number.isFinite(n))
  ) {
    throw new RangeError(`${name} must be a finite [x, y, z, w] quaternion`);
  }
  const norm = Math.hypot(v[0], v[1], v[2], v[3]);
  if (norm === 0) throw new RangeError(`${name} must be a non-zero quaternion`);
  return [v[0] / norm, v[1] / norm, v[2] / norm, v[3] / norm];
}

/** Spherical linear interpolation of quaternions, shortest path. */
function slerpQuat(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
  t: number,
): [number, number, number, number] {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  if (dot < 0) dot = -dot;
  if (dot > 0.9995) {
    const q: [number, number, number, number] = [
      a[0] + sign * (b[0] - sign * a[0]) * t,
      a[1] + sign * (b[1] - sign * a[1]) * t,
      a[2] + sign * (b[2] - sign * a[2]) * t,
      a[3] + sign * (b[3] - sign * a[3]) * t,
    ];
    const n = Math.hypot(...q);
    return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
  }
  const theta = Math.acos(Math.min(1, dot));
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return [
    wa * a[0] + wb * sign * b[0],
    wa * a[1] + wb * sign * b[1],
    wa * a[2] + wb * sign * b[2],
    wa * a[3] + wb * sign * b[3],
  ];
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
  private readonly eventQueue: RAPIER.EventQueue;
  private readonly bodies = new Map<string, BodyRecord>();
  private readonly colliderToBody = new Map<number, string>();
  private readonly joints = new Map<string, JointRecord>();
  private readonly collisionHandlers = new Set<CollisionHandler>();
  private readonly contactForceHandlers = new Set<ContactForceHandler>();
  private nextId = 1;
  private nextJointId = 1;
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
    // Manual drain (autoDrain=false): advance() drains after every fixed
    // step, so multi-step frames dispatch events in step order.
    this.eventQueue = new RAPIER.EventQueue(false);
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
    // Collision + contact-force events for every collider; threshold 0
    // surfaces resting contacts (magnitude is reported by the handler).
    desc.activeEvents =
      RAPIER.ActiveEvents.COLLISION_EVENTS |
      RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
    desc.contactForceEventThreshold = 0;
    const position = requireFiniteVec3(
      options.position ?? [0, 0, 0],
      "position",
    );
    const bodyDesc =
      options.fixed && options.kinematic
        ? RAPIER.RigidBodyDesc.fixed()
        : options.kinematic === "position"
          ? RAPIER.RigidBodyDesc.kinematicPositionBased()
          : options.kinematic === "velocity"
            ? RAPIER.RigidBodyDesc.kinematicVelocityBased()
            : options.fixed
              ? RAPIER.RigidBodyDesc.fixed()
              : RAPIER.RigidBodyDesc.dynamic();
    bodyDesc.setTranslation(position[0], position[1], position[2]);
    if (options.rotation) {
      const q = requireQuat(options.rotation, "rotation");
      bodyDesc.setRotation({ x: q[0], y: q[1], z: q[2], w: q[3] });
    }
    if (options.linvel) {
      const linvel = requireFiniteVec3(options.linvel, "linvel");
      bodyDesc.setLinvel(linvel[0], linvel[1], linvel[2]);
    }
    if (options.angvel) {
      const angvel = requireFiniteVec3(options.angvel, "angvel");
      bodyDesc.setAngvel({ x: angvel[0], y: angvel[1], z: angvel[2] });
    }
    const body = this.world.createRigidBody(bodyDesc);
    const collider = this.world.createCollider(desc, body);
    const id = `body-${this.nextId++}`;
    const initialQuat = options.rotation
      ? requireQuat(options.rotation, "rotation")
      : ([0, 0, 0, 1] as [number, number, number, number]);
    this.bodies.set(id, {
      rapier: body,
      prev: [position[0], position[1], position[2]],
      prevQuat: initialQuat,
      colliderHandle: collider.handle,
    });
    this.colliderToBody.set(collider.handle, id);
    return id;
  }

  /**
   * Remove a body and its attached collider, plus any joints attached to
   * it. Throws on an unknown id.
   */
  removeBody(id: string): void {
    const record = this.requireBody(id);
    for (const [jointId, jointRecord] of this.joints) {
      if (jointRecord.bodyIds.includes(id)) {
        this.removeJointRecord(jointId, jointRecord);
      }
    }
    this.world.removeRigidBody(record.rapier);
    this.colliderToBody.delete(record.colliderHandle);
    this.bodies.delete(id);
  }

  /** Current linear velocity of a body. */
  getVelocity(id: string): [number, number, number] {
    const v = this.requireBody(id).rapier.linvel();
    return [v.x, v.y, v.z];
  }

  /** Set linear velocity. */
  setLinvel(id: string, linvel: Vec3): void {
    const v = requireFiniteVec3(linvel, "linvel");
    this.requireBody(id).rapier.setLinvel({ x: v[0], y: v[1], z: v[2] }, true);
  }

  /** Current orientation as a quaternion [x, y, z, w]. */
  getRotation(id: string): [number, number, number, number] {
    const r = this.requireBody(id).rapier.rotation();
    return [r.x, r.y, r.z, r.w];
  }

  /** Set orientation from a quaternion [x, y, z, w] (normalized). */
  setRotation(id: string, rotation: Quat): void {
    const q = requireQuat(rotation, "rotation");
    this.requireBody(id).rapier.setRotation(
      { x: q[0], y: q[1], z: q[2], w: q[3] },
      true,
    );
  }

  /** Current angular velocity [x, y, z] rad/s. */
  getAngvel(id: string): [number, number, number] {
    const v = this.requireBody(id).rapier.angvel();
    return [v.x, v.y, v.z];
  }

  /** Set angular velocity [x, y, z] rad/s. */
  setAngvel(id: string, angvel: Vec3): void {
    const v = requireFiniteVec3(angvel, "angvel");
    this.requireBody(id).rapier.setAngvel({ x: v[0], y: v[1], z: v[2] }, true);
  }

  /** Apply a linear impulse. */
  applyImpulse(id: string, impulse: Vec3): void {
    const v = requireFiniteVec3(impulse, "impulse");
    this.requireBody(id).rapier.applyImpulse(
      { x: v[0], y: v[1], z: v[2] },
      true,
    );
  }

  /** Apply a torque impulse. */
  applyTorqueImpulse(id: string, torqueImpulse: Vec3): void {
    const v = requireFiniteVec3(torqueImpulse, "torqueImpulse");
    this.requireBody(id).rapier.applyTorqueImpulse(
      { x: v[0], y: v[1], z: v[2] },
      true,
    );
  }

  /** Apply an impulse at a world-space point. */
  applyImpulseAtPoint(id: string, impulse: Vec3, point: Vec3): void {
    const v = requireFiniteVec3(impulse, "impulse");
    const p = requireFiniteVec3(point, "point");
    this.requireBody(id).rapier.applyImpulseAtPoint(
      { x: v[0], y: v[1], z: v[2] },
      { x: p[0], y: p[1], z: p[2] },
      true,
    );
  }

  /**
   * Create an impulse joint between two bodies. Returns a stable string
   * id ("joint-1", ...). Anchors are local-space; prismatic/revolute
   * default to the [1, 0, 0] axis.
   */
  addImpulseJoint(
    bodyA: string,
    bodyB: string,
    kind: JointKind,
    options: JointOptions = {},
  ): string {
    const joint = this.createJoint("impulse", bodyA, bodyB, kind, options);
    return joint;
  }

  /**
   * Create a multibody joint between two bodies (same options as
   * addImpulseJoint). Multibody joints form kinematic chains and are
   * solved in a single pass by Rapier.
   */
  addMultibodyJoint(
    bodyA: string,
    bodyB: string,
    kind: JointKind,
    options: JointOptions = {},
  ): string {
    return this.createJoint("multibody", bodyA, bodyB, kind, options);
  }

  /** Remove a joint by id. Throws on an unknown id. */
  removeJoint(id: string): void {
    const record = this.joints.get(id);
    if (!record) throw new RangeError(`unknown joint id: ${id}`);
    this.removeJointRecord(id, record);
  }

  private createJoint(
    kind: "impulse" | "multibody",
    bodyA: string,
    bodyB: string,
    jointKind: JointKind,
    options: JointOptions,
  ): string {
    if (bodyA === bodyB)
      throw new RangeError("a joint needs two distinct bodies");
    const recordA = this.requireBody(bodyA);
    const recordB = this.requireBody(bodyB);
    const anchor1 = requireFiniteVec3(options.anchor1 ?? [0, 0, 0], "anchor1");
    const anchor2 = requireFiniteVec3(options.anchor2 ?? [0, 0, 0], "anchor2");
    const axis = requireFiniteVec3(options.axis ?? [1, 0, 0], "axis");
    const v1 = { x: anchor1[0], y: anchor1[1], z: anchor1[2] };
    const v2 = { x: anchor2[0], y: anchor2[1], z: anchor2[2] };
    const ax = { x: axis[0], y: axis[1], z: axis[2] };
    let data: RAPIER.JointData;
    switch (jointKind) {
      case "prismatic":
        data = RAPIER.JointData.prismatic(v1, v2, ax);
        break;
      case "revolute":
        data = RAPIER.JointData.revolute(v1, v2, ax);
        break;
      case "fixed":
        data = RAPIER.JointData.fixed(
          v1,
          RAPIER.RotationOps.identity(),
          v2,
          RAPIER.RotationOps.identity(),
        );
        break;
      case "spherical":
        data = RAPIER.JointData.spherical(v1, v2);
        break;
    }
    if (options.limits) {
      const [min, max] = options.limits;
      if (!Number.isFinite(min) || !Number.isFinite(max) || min > max)
        throw new RangeError(
          "limits must be a finite [min, max] with min <= max",
        );
      data.limitsEnabled = true;
      data.limits = [min, max];
    }
    const joint =
      kind === "impulse"
        ? this.world.createImpulseJoint(
            data,
            recordA.rapier,
            recordB.rapier,
            true,
          )
        : this.world.createMultibodyJoint(
            data,
            recordA.rapier,
            recordB.rapier,
            true,
          );
    joint.setContactsEnabled(options.contactsEnabled ?? true);
    const id = `joint-${this.nextJointId++}`;
    this.joints.set(id, {
      kind,
      joint,
      bodyIds: [bodyA, bodyB],
    });
    return id;
  }

  private removeJointRecord(id: string, record: JointRecord): void {
    if (record.kind === "impulse") {
      this.world.removeImpulseJoint(record.joint as RAPIER.ImpulseJoint, true);
    } else {
      this.world.removeMultibodyJoint(
        record.joint as RAPIER.MultibodyJoint,
        true,
      );
    }
    this.joints.delete(id);
  }

  /**
   * Register a collision handler, called once per contact start/end
   * (`added`/`removed`), drained once per fixed step inside advance().
   * Returns an unsubscribe function.
   */
  onCollision(handler: CollisionHandler): () => void {
    this.collisionHandlers.add(handler);
    return () => {
      this.collisionHandlers.delete(handler);
    };
  }

  /**
   * Register a contact-force handler, called per contact-force event
   * (magnitude above the collider threshold), drained once per fixed
   * step inside advance(). Returns an unsubscribe function.
   */
  onContactForce(handler: ContactForceHandler): () => void {
    this.contactForceHandlers.add(handler);
    return () => {
      this.contactForceHandlers.delete(handler);
    };
  }

  private resolveHandle(handle: number): string {
    return this.colliderToBody.get(handle) ?? `collider:${handle}`;
  }

  private drainEvents(): void {
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      if (this.collisionHandlers.size === 0) return;
      const event: CollisionEvent = {
        type: "collision",
        added: started,
        bodyA: this.resolveHandle(h1),
        bodyB: this.resolveHandle(h2),
      };
      for (const handler of this.collisionHandlers) handler(event);
    });
    this.eventQueue.drainContactForceEvents((event) => {
      if (this.contactForceHandlers.size === 0) return;
      const payload: ContactForceEvent = {
        type: "contact-force",
        bodyA: this.resolveHandle(event.collider1()),
        bodyB: this.resolveHandle(event.collider2()),
        totalForceMagnitude: event.totalForceMagnitude(),
        maxForceMagnitude: event.maxForceMagnitude(),
      };
      for (const handler of this.contactForceHandlers) handler(payload);
    });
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
        const r = record.rapier.rotation();
        record.prevQuat = [r.x, r.y, r.z, r.w];
      }
      this.world.step(this.eventQueue);
      this.drainEvents();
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

  /**
   * Orientation interpolated between the previous and current physics
   * state with the accumulator alpha (slerp). Pairs with
   * `getInterpolatedPose` for render-time pose.
   */
  getInterpolatedRotation(id: string): [number, number, number, number] {
    const record = this.requireBody(id);
    const current = this.getRotation(id);
    return slerpQuat(record.prevQuat, current, this.alpha());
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
      jointCount: this.joints.size,
    };
  }

  /** `__lumen`-style handle for headless harnesses: same stats, by reference. */
  get lumen(): PhysicsStats {
    return this.getStats();
  }

  free(): void {
    this.eventQueue.free();
    this.world.free();
    this.bodies.clear();
    this.colliderToBody.clear();
    this.joints.clear();
    this.collisionHandlers.clear();
    this.contactForceHandlers.clear();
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
