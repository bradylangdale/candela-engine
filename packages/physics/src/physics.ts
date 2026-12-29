// ADR-005: Rapier WASM world driven by a fixed-step accumulator.
// M3-1 (#166): the world is stepped only at a fixed timestep (1/60 s
// by default); render poses are interpolated between the previous and
// current physics state. Stepping is headless — no GL context needed.
// #217: full-featured bridge — every Rapier shape/body/joint kind,
// rotation-aware poses, forces, motors, scene queries, sensor events.
// All types crossing this boundary are JSON-friendly (tuples/numbers).
import RAPIER from "@dimforge/rapier3d/rapier.js";

/** 3D vector as a readonly [x, y, z] tuple. */
export type Vec3 = readonly [number, number, number];
/** Quaternion as a readonly [x, y, z, w] tuple. */
export type Quat = readonly [number, number, number, number];

/**
 * Supported collider/body shape kinds. `size` is kind-specific:
 * - box: full extents [x, y, z]
 * - sphere: [radius]
 * - capsule: [halfHeight, radius] (halfHeight is the cylindrical
 *   mid-section; total height is 2*(halfHeight+radius))
 * - cylinder / cone: [halfHeight, radius] (total height 2*halfHeight)
 * - round-box: [x, y, z, border] full extents *including* the border
 * - round-cylinder / round-cone: [halfHeight, radius, border], where
 *   halfHeight/radius are totals *including* the border
 * - convex-hull, trimesh, heightfield, segment, triangle, polyline,
 *   halfspace: size is ignored (pass []); geometry comes from options.
 *   These are normally `fixed` (segment/triangle/polyline/trimesh/
 *   heightfield/halfspace have no volume, hence no useful dynamic mass
 *   unless `mass` is set explicitly).
 */
export type BodyKind =
  | "box"
  | "sphere"
  | "capsule"
  | "cylinder"
  | "cone"
  | "round-box"
  | "round-cylinder"
  | "round-cone"
  | "convex-hull"
  | "trimesh"
  | "heightfield"
  | "segment"
  | "triangle"
  | "polyline"
  | "halfspace";

/** How a body moves. Kinematic bodies push dynamic ones, never vice versa. */
export type BodyType =
  "dynamic" | "fixed" | "kinematic-position" | "kinematic-velocity";

/** Rule for combining friction/restitution of a contacting pair. */
export type CombineRule = "average" | "min" | "multiply" | "max";

/** Interaction groups: 16-bit memberships + 16-bit filter. */
export interface CollisionGroups {
  /** Bitmask of groups this collider belongs to (0..0xffff). */
  memberships: number;
  /** Bitmask of groups this collider interacts with (0..0xffff). */
  filter: number;
}

/** Geometry payload for the option-driven shape kinds. */
export interface ShapeOptions {
  /** convex-hull: flat xyz point cloud; the hull is computed. */
  points?: readonly number[];
  /** trimesh/polyline: flat xyz vertices. */
  vertices?: readonly number[];
  /** trimesh: triangle indices (multiple of 3). polyline: optional
   *  segment index pairs; omitted means a line strip. */
  indices?: readonly number[];
  /** heightfield: heights, column-major, length rows*cols. */
  heights?: readonly number[];
  /** heightfield: number of rows (>= 2). */
  rows?: number;
  /** heightfield: number of columns (>= 2). */
  cols?: number;
  /** heightfield: total extent scale [x, y, z]. Default [1, 1, 1]. */
  scale?: Vec3;
  /** segment/triangle: first point (local space). */
  a?: Vec3;
  /** segment/triangle: second point (local space). */
  b?: Vec3;
  /** triangle: third point (local space). */
  c?: Vec3;
  /** halfspace: outward plane normal (normalized internally). */
  normal?: Vec3;
}

/** Options for spawning a rigid body via addBody(). */
export interface AddBodyOptions extends ShapeOptions {
  /** World-space spawn position. Default [0, 0, 0]. */
  position?: Vec3;
  /** Spawn orientation quaternion [x, y, z, w]. Wins over eulerDeg. */
  rotation?: Quat;
  /**
   * Spawn orientation as Euler angles in degrees, XYZ intrinsic
   * (rotate about local X, then new Y, then new Z; q = qx * qy * qz).
   */
  eulerDeg?: Vec3;
  /** Initial linear velocity. Default [0, 0, 0]. */
  linvel?: Vec3;
  /** Initial angular velocity (rad/s, world axes). Default [0, 0, 0]. */
  angvel?: Vec3;
  /** Body type. Wins over `fixed`. Default "dynamic". */
  bodyType?: BodyType;
  /** Fixed (non-dynamic) body, e.g. a floor. Default false. */
  fixed?: boolean;
  /** Multiplier on world gravity for this body. Default 1. */
  gravityScale?: number;
  /** Linear velocity damping coefficient (>= 0). Default 0. */
  linearDamping?: number;
  /** Angular velocity damping coefficient (>= 0). Default 0. */
  angularDamping?: number;
  /** Continuous collision detection. Default false. */
  ccd?: boolean;
  /** Whether the body may sleep when idle. Default true. */
  canSleep?: boolean;
  /** Spawn asleep. Default false. */
  sleeping?: boolean;
  /** Lock all translation. Overrides enabledTranslations. */
  lockTranslations?: boolean;
  /** Lock all rotation. Overrides enabledRotations. */
  lockRotations?: boolean;
  /** Per-axis translation enable [x, y, z]. */
  enabledTranslations?: readonly [boolean, boolean, boolean];
  /** Per-axis rotation enable [x, y, z]. */
  enabledRotations?: readonly [boolean, boolean, boolean];
  /** Dominance group (-128..127); higher pushes lower, one-way. */
  dominanceGroup?: number;
  /** Collider density (>= 0); mass/inertia derive from shape volume. */
  density?: number;
  /** Collider mass (>= 0); inertia derives from shape. Wins over density. */
  mass?: number;
  /** Extra mass added on top of the collider mass. */
  additionalMass?: number;
  /** Friction coefficient (>= 0). Rapier default 0.5. */
  friction?: number;
  /** Restitution (bounciness, >= 0). Rapier default 0. */
  restitution?: number;
  frictionCombine?: CombineRule;
  restitutionCombine?: CombineRule;
  /** Sensor: reports overlaps, produces no contact response. */
  sensor?: boolean;
  /** Collision interaction groups (packed memberships<<16 | filter). */
  collisionGroups?: CollisionGroups;
  /** Solver interaction groups, same packing as collisionGroups. */
  solverGroups?: CollisionGroups;
  /** Contact skin thickness (>= 0). Default 0. */
  contactSkin?: number;
  /** Spawn disabled (no simulation/queries until setEnabled). */
  enabled?: boolean;
}

/** JSON-friendly snapshot of one body (see getBodyState). */
export interface BodyState {
  id: string;
  kind: BodyKind;
  bodyType: BodyType;
  position: [number, number, number];
  /** Orientation quaternion [x, y, z, w]. */
  rotation: [number, number, number, number];
  /** Orientation as XYZ-intrinsic Euler degrees (see eulerDeg option). */
  eulerDeg: [number, number, number];
  linvel: [number, number, number];
  angvel: [number, number, number];
  /** Total mass (collider + additional). */
  mass: number;
  density: number;
  gravityScale: number;
  sleeping: boolean;
  ccd: boolean;
  sensor: boolean;
  friction: number;
  restitution: number;
  enabled: boolean;
  enabledTranslations: [boolean, boolean, boolean];
  enabledRotations: [boolean, boolean, boolean];
  /** Compat: true iff bodyType is "fixed". */
  fixed: boolean;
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

/**
 * Joint kinds. Rope/spring/generic are impulse-joint only (Rapier
 * multibody joints support prismatic/revolute/fixed/spherical only).
 */
export type JointKind =
  | "prismatic"
  | "revolute"
  | "fixed"
  | "spherical"
  | "rope"
  | "spring"
  | "generic";

/** Options for addImpulseJoint() / addMultibodyJoint(). */
export interface JointOptions {
  /** Local-space axis for prismatic/revolute/generic. Default [1, 0, 0]. */
  axis?: Vec3;
  /** Anchor on the first body, in its local space. Default [0, 0, 0]. */
  anchor1?: Vec3;
  /** Anchor on the second body, in its local space. Default [0, 0, 0]. */
  anchor2?: Vec3;
  /** Joint travel limits [min, max] for prismatic/revolute joints. */
  limits?: readonly [number, number];
  /** Whether the joint's colliders collide with each other. Default true. */
  contactsEnabled?: boolean;
  /** fixed: joint frame orientation wrt body A. Default identity. */
  frame1?: Quat;
  /** fixed: joint frame orientation wrt body B. Default identity. */
  frame2?: Quat;
  /** rope: maximum anchor distance. Required for rope (>= 0). */
  length?: number;
  /** spring: rest length. Default 0 (or `length` if given). */
  restLength?: number;
  /** spring: stiffness. Default 10. */
  stiffness?: number;
  /** spring: damping. Default 0.5. */
  damping?: number;
  /**
   * generic: bitmask of *locked* axes (1=LinX 2=LinY 4=LinZ 8=AngX
   * 16=AngY 32=AngZ), 0..63. Required for generic.
   */
  axesMask?: number;
}

/** Options for configureJointMotor(). */
export interface JointMotorOptions {
  /** Target joint coordinate (prismatic: metres, revolute: radians). */
  targetPos?: number;
  /** Target joint velocity (m/s or rad/s). */
  targetVel?: number;
  /** Position-motor stiffness; also accepted as velocity-motor factor. */
  stiffness?: number;
  /** Motor damping; the velocity-motor factor when targetVel is alone. */
  damping?: number;
  /** Max motor force/torque (>= 0). */
  maxForce?: number;
  /** Motor model. Default Rapier's (acceleration-based). */
  model?: "acceleration" | "force";
  /** spherical only: which angular axis to drive. Default "angX". */
  axis?: "angX" | "angY" | "angZ";
}

/** JSON-friendly snapshot of one joint (see getJointState). */
export interface JointState {
  id: string;
  /** Impulse vs multibody solver. */
  kind: "impulse" | "multibody";
  jointKind: JointKind;
  bodyA: string;
  bodyB: string;
  contactsEnabled: boolean;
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

/**
 * A sensor overlap start/end. Pairs where either collider is a sensor
 * emit *only* this (not a collision event), so triggers don't double up.
 */
export interface SensorEvent {
  type: "sensor";
  added: boolean;
  bodyA: string;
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

/** Union of collision, sensor, and contact-force events. */
export type PhysicsEvent = CollisionEvent | SensorEvent | ContactForceEvent;
/** Handler invoked once per collision added/removed event. */
export type CollisionHandler = (event: CollisionEvent) => void;
/** Handler invoked once per sensor overlap added/removed event. */
export type SensorHandler = (event: SensorEvent) => void;
/** Handler invoked per contact-force event. */
export type ContactForceHandler = (event: ContactForceEvent) => void;

/** A ray/shape-cast hit, resolved to a body id. */
export interface RaycastHit {
  bodyId: string;
  /** Time of impact: hit point = origin + dir * toi (dir need not be unit). */
  toi: number;
  point: [number, number, number];
  normal: [number, number, number];
}

/** A shape-cast hit; point/normal lie on the hit collider, world-space. */
export interface ShapeCastHit {
  bodyId: string;
  /** Time of impact: shape centre travels velocity * toi. */
  toi: number;
  point: [number, number, number];
  normal: [number, number, number];
}

/** Closest point on a collider to a query point. */
export interface ProjectedPoint {
  bodyId: string;
  point: [number, number, number];
  isInside: boolean;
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
  collider: RAPIER.Collider;
  kind: BodyKind;
  prev: [number, number, number];
  prevRot: [number, number, number, number];
  /** Tracked so locks also zero preset/set velocities (Rapier's locks
   *  alone only block forces/impulses, not velocity integration). */
  enabledTranslations: [boolean, boolean, boolean];
  enabledRotations: [boolean, boolean, boolean];
}

interface JointRecord {
  kind: "impulse" | "multibody";
  jointKind: JointKind;
  joint: RAPIER.ImpulseJoint | RAPIER.MultibodyJoint;
  bodyIds: [string, string];
}

const DEFAULT_FIXED_STEP = 1 / 60;
const DEFAULT_MAX_STEPS = 5;
const DEG = Math.PI / 180;

// ---------------------------------------------------------------------------
// Validation + math helpers (all throw RangeError on bad input)
// ---------------------------------------------------------------------------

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

function requireQuat(q: Quat, name: string): [number, number, number, number] {
  if (
    !Array.isArray(q) ||
    q.length !== 4 ||
    q.some((n) => !Number.isFinite(n))
  ) {
    throw new RangeError(`${name} must be a finite [x, y, z, w] tuple`);
  }
  const norm = Math.hypot(q[0], q[1], q[2], q[3]);
  if (norm < 1e-12) throw new RangeError(`${name} must be non-zero`);
  return [q[0] / norm, q[1] / norm, q[2] / norm, q[3] / norm];
}

function requireFinite(n: number, name: string): number {
  if (!Number.isFinite(n)) throw new RangeError(`${name} must be finite`);
  return n;
}

function requireNonNegative(n: number, name: string): number {
  requireFinite(n, name);
  if (n < 0) throw new RangeError(`${name} must be >= 0`);
  return n;
}

function requireBoolTuple(
  v: readonly [boolean, boolean, boolean],
  name: string,
): [boolean, boolean, boolean] {
  if (
    !Array.isArray(v) ||
    v.length !== 3 ||
    v.some((b) => typeof b !== "boolean")
  ) {
    throw new RangeError(`${name} must be a [bool, bool, bool] tuple`);
  }
  return [v[0], v[1], v[2]];
}

function packGroups(groups: CollisionGroups, name: string): number {
  const { memberships, filter } = groups ?? ({} as CollisionGroups);
  for (const [value, label] of [
    [memberships, "memberships"],
    [filter, "filter"],
  ] as const) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new RangeError(`${name}.${label} must be an integer in 0..65535`);
    }
  }
  return ((memberships << 16) | filter) >>> 0;
}

function unpackGroups(packed: number): CollisionGroups {
  return { memberships: (packed >>> 16) & 0xffff, filter: packed & 0xffff };
}

function combineRule(
  rule: CombineRule,
  name: string,
): RAPIER.CoefficientCombineRule {
  switch (rule) {
    case "average":
      return RAPIER.CoefficientCombineRule.Average;
    case "min":
      return RAPIER.CoefficientCombineRule.Min;
    case "multiply":
      return RAPIER.CoefficientCombineRule.Multiply;
    case "max":
      return RAPIER.CoefficientCombineRule.Max;
    default:
      throw new RangeError(`${name} must be average|min|multiply|max`);
  }
}

/**
 * Quaternion product a * b: applies b first, then a (Hamilton,
 * column-vector convention, matching Rapier/three.js).
 */
export function quatMultiply(
  a: Quat,
  b: Quat,
): [number, number, number, number] {
  const [ax, ay, az, aw] = requireQuat(a, "a");
  const [bx, by, bz, bw] = requireQuat(b, "b");
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/**
 * Euler degrees (XYZ intrinsic: q = qx * qy * qz) to quaternion.
 * Inverse of eulerDegFromQuat.
 */
export function quatFromEulerDeg(
  eulerDeg: Vec3,
): [number, number, number, number] {
  const [x, y, z] = requireFiniteVec3(eulerDeg, "eulerDeg");
  const qx: Quat = [Math.sin((x * DEG) / 2), 0, 0, Math.cos((x * DEG) / 2)];
  const qy: Quat = [0, Math.sin((y * DEG) / 2), 0, Math.cos((y * DEG) / 2)];
  const qz: Quat = [0, 0, Math.sin((z * DEG) / 2), Math.cos((z * DEG) / 2)];
  return quatMultiply(qx, quatMultiply(qy, qz));
}

/** Quaternion to Euler degrees (XYZ intrinsic; y in [-90, 90]). */
export function eulerDegFromQuat(q: Quat): [number, number, number] {
  const [x, y, z, w] = requireQuat(q, "rotation");
  // Rotation matrix elements for R = Rx * Ry * Rz.
  const m00 = 1 - 2 * (y * y + z * z);
  const m01 = 2 * (x * y - z * w);
  const m02 = 2 * (x * z + y * w);
  const m11 = 1 - 2 * (x * x + z * z);
  const m12 = 2 * (y * z - x * w);
  const m21 = 2 * (y * z + x * w);
  const m22 = 1 - 2 * (x * x + y * y);
  const sinY = Math.max(-1, Math.min(1, m02));
  const ey = Math.asin(sinY);
  let ex: number;
  let ez: number;
  if (Math.abs(sinY) > 0.9999999) {
    // Gimbal lock: fold z into x.
    ex = Math.atan2(m21, m11);
    ez = 0;
  } else {
    ex = Math.atan2(-m12, m22);
    ez = Math.atan2(-m01, m00);
  }
  return [ex / DEG, ey / DEG, ez / DEG];
}

/** Spherical interpolation between quaternions, t in [0, 1]. */
export function quatSlerp(
  a: Quat,
  b: Quat,
  t: number,
): [number, number, number, number] {
  const qa = requireQuat(a, "a");
  let qb = requireQuat(b, "b");
  requireFinite(t, "t");
  let dot = qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3];
  if (dot < 0) {
    qb = [-qb[0], -qb[1], -qb[2], -qb[3]];
    dot = -dot;
  }
  if (dot > 0.9995) {
    const out: [number, number, number, number] = [
      qa[0] + (qb[0] - qa[0]) * t,
      qa[1] + (qb[1] - qa[1]) * t,
      qa[2] + (qb[2] - qa[2]) * t,
      qa[3] + (qb[3] - qa[3]) * t,
    ];
    return requireQuat(out, "slerp result");
  }
  const theta = Math.acos(Math.min(1, dot));
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return [
    wa * qa[0] + wb * qb[0],
    wa * qa[1] + wb * qb[1],
    wa * qa[2] + wb * qb[2],
    wa * qa[3] + wb * qb[3],
  ];
}

function vec(v: Vec3, name: string): { x: number; y: number; z: number } {
  const [x, y, z] = requireFiniteVec3(v, name);
  return { x, y, z };
}

function quatObj(
  q: Quat,
  name: string,
): { x: number; y: number; z: number; w: number } {
  const [x, y, z, w] = requireQuat(q, name);
  return { x, y, z, w };
}

// ---------------------------------------------------------------------------
// Shape construction
// ---------------------------------------------------------------------------

function requireSize(
  size: number[],
  lengths: readonly number[],
  kind: BodyKind,
  spec: string,
): number[] {
  if (
    !Array.isArray(size) ||
    !lengths.includes(size.length) ||
    size.some((n) => !Number.isFinite(n) || n <= 0)
  ) {
    throw new RangeError(`${kind} size must be ${spec} (positive finite)`);
  }
  return size;
}

function requireFlatPoints(
  values: readonly number[] | undefined,
  name: string,
  minPoints: number,
): Float32Array {
  if (
    !values ||
    values.length < minPoints * 3 ||
    values.length % 3 !== 0 ||
    values.some((n) => !Number.isFinite(n))
  ) {
    throw new RangeError(
      `${name} must be flat xyz numbers for at least ${minPoints} points`,
    );
  }
  return new Float32Array(values);
}

function requireIndices(
  indices: readonly number[] | undefined,
  name: string,
  multiple: number,
  vertexCount: number,
): Uint32Array {
  if (
    !indices ||
    indices.length === 0 ||
    indices.length % multiple !== 0 ||
    indices.some((i) => !Number.isInteger(i) || i < 0 || i >= vertexCount)
  ) {
    throw new RangeError(
      `${name} must be indices in [0, ${vertexCount}) with length a multiple of ${multiple}`,
    );
  }
  return new Uint32Array(indices);
}

/** True iff the point cloud spans a non-degenerate 3D volume. */
function spansVolume(points: Float32Array): boolean {
  const n = points.length / 3;
  const p = (i: number): [number, number, number] => [
    points[i * 3] as number,
    points[i * 3 + 1] as number,
    points[i * 3 + 2] as number,
  ];
  const sub = (
    a: [number, number, number],
    b: [number, number, number],
  ): [number, number, number] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (
    a: [number, number, number],
    b: [number, number, number],
  ): [number, number, number] => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const norm = (a: [number, number, number]): number => Math.hypot(...a);
  const p0 = p(0);
  let p1 = p0;
  let best = 0;
  for (let i = 1; i < n; i++) {
    const d = norm(sub(p(i), p0));
    if (d > best) {
      best = d;
      p1 = p(i);
    }
  }
  if (best < 1e-12) return false;
  const axis = sub(p1, p0);
  let p2 = p0;
  best = 0;
  for (let i = 0; i < n; i++) {
    const d = norm(cross(axis, sub(p(i), p0)));
    if (d > best) {
      best = d;
      p2 = p(i);
    }
  }
  if (best < 1e-12) return false;
  const planeNormal = cross(axis, sub(p2, p0));
  best = 0;
  for (let i = 0; i < n; i++) {
    const d = sub(p(i), p0);
    const vol = Math.abs(
      planeNormal[0] * d[0] + planeNormal[1] * d[1] + planeNormal[2] * d[2],
    );
    if (vol > best) best = vol;
  }
  return best > 1e-12;
}

function makeShape(
  kind: BodyKind,
  size: number[],
  options: ShapeOptions,
): RAPIER.Shape {
  switch (kind) {
    case "box": {
      const [sx, sy, sz] = requireSize(size, [3], kind, "[x, y, z]") as [
        number,
        number,
        number,
      ];
      return new RAPIER.Cuboid(sx / 2, sy / 2, sz / 2);
    }
    case "sphere": {
      // Compat: extra size entries are ignored, as before.
      const radius = Array.isArray(size) ? size[0] : undefined;
      if (radius === undefined || !(radius > 0) || !Number.isFinite(radius)) {
        throw new RangeError("sphere size must be [radius] (positive finite)");
      }
      return new RAPIER.Ball(radius);
    }
    case "capsule": {
      const [hh, r] = requireSize(size, [2], kind, "[halfHeight, radius]") as [
        number,
        number,
      ];
      return new RAPIER.Capsule(hh, r);
    }
    case "cylinder": {
      const [hh, r] = requireSize(size, [2], kind, "[halfHeight, radius]") as [
        number,
        number,
      ];
      return new RAPIER.Cylinder(hh, r);
    }
    case "cone": {
      const [hh, r] = requireSize(size, [2], kind, "[halfHeight, radius]") as [
        number,
        number,
      ];
      return new RAPIER.Cone(hh, r);
    }
    case "round-box": {
      const [sx, sy, sz, border] = requireSize(
        size,
        [4],
        kind,
        "[x, y, z, border]",
      ) as [number, number, number, number];
      if (border >= Math.min(sx, sy, sz) / 2) {
        throw new RangeError(
          "round-box border must be < half the smallest extent",
        );
      }
      return new RAPIER.RoundCuboid(
        sx / 2 - border,
        sy / 2 - border,
        sz / 2 - border,
        border,
      );
    }
    case "round-cylinder": {
      const [hh, r, border] = requireSize(
        size,
        [3],
        kind,
        "[halfHeight, radius, border]",
      ) as [number, number, number];
      if (border >= hh || border >= r) {
        throw new RangeError(
          "round-cylinder border must be < halfHeight and < radius",
        );
      }
      return new RAPIER.RoundCylinder(hh - border, r - border, border);
    }
    case "round-cone": {
      const [hh, r, border] = requireSize(
        size,
        [3],
        kind,
        "[halfHeight, radius, border]",
      ) as [number, number, number];
      if (border >= hh || border >= r) {
        throw new RangeError(
          "round-cone border must be < halfHeight and < radius",
        );
      }
      return new RAPIER.RoundCone(hh - border, r - border, border);
    }
    case "convex-hull": {
      const points = requireFlatPoints(options.points, "points", 4);
      if (!spansVolume(points)) {
        throw new RangeError("convex-hull points must span a 3D volume");
      }
      return new RAPIER.ConvexPolyhedron(points, null);
    }
    case "trimesh": {
      const vertices = requireFlatPoints(options.vertices, "vertices", 3);
      const indices = requireIndices(
        options.indices,
        "indices",
        3,
        vertices.length / 3,
      );
      return new RAPIER.TriMesh(vertices, indices);
    }
    case "heightfield": {
      const { heights, rows, cols } = options;
      if (
        !Number.isInteger(rows) ||
        (rows as number) < 2 ||
        !Number.isInteger(cols) ||
        (cols as number) < 2
      ) {
        throw new RangeError("heightfield rows/cols must be integers >= 2");
      }
      if (
        !heights ||
        heights.length !== (rows as number) * (cols as number) ||
        heights.some((n) => !Number.isFinite(n))
      ) {
        throw new RangeError(
          "heightfield heights must be finite, length rows*cols",
        );
      }
      const scale = requireFiniteVec3(options.scale ?? [1, 1, 1], "scale");
      if (scale.some((n) => n <= 0)) {
        throw new RangeError("heightfield scale must be positive");
      }
      // Rapier's nrows/ncols are subdivision counts (heights is
      // (nrows+1)*(ncols+1)); our rows/cols are matrix dimensions.
      return new RAPIER.Heightfield(
        (rows as number) - 1,
        (cols as number) - 1,
        new Float32Array(heights),
        { x: scale[0], y: scale[1], z: scale[2] },
      );
    }
    case "segment": {
      if (!options.a || !options.b) {
        throw new RangeError("segment requires options.a and options.b");
      }
      const a = vec(options.a, "a");
      const b = vec(options.b, "b");
      if (a.x === b.x && a.y === b.y && a.z === b.z) {
        throw new RangeError("segment endpoints must differ");
      }
      return new RAPIER.Segment(a, b);
    }
    case "triangle": {
      if (!options.a || !options.b || !options.c) {
        throw new RangeError(
          "triangle requires options.a, options.b, options.c",
        );
      }
      const a = requireFiniteVec3(options.a, "a");
      const b = requireFiniteVec3(options.b, "b");
      const c = requireFiniteVec3(options.c, "c");
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const area2 = Math.hypot(
        (u[1] ?? 0) * (v[2] ?? 0) - (u[2] ?? 0) * (v[1] ?? 0),
        (u[2] ?? 0) * (v[0] ?? 0) - (u[0] ?? 0) * (v[2] ?? 0),
        (u[0] ?? 0) * (v[1] ?? 0) - (u[1] ?? 0) * (v[0] ?? 0),
      );
      if (area2 < 1e-12)
        throw new RangeError("triangle must be non-degenerate");
      return new RAPIER.Triangle(vec(a, "a"), vec(b, "b"), vec(c, "c"));
    }
    case "polyline": {
      const vertices = requireFlatPoints(options.vertices, "vertices", 2);
      const indices = options.indices
        ? requireIndices(options.indices, "indices", 2, vertices.length / 3)
        : undefined;
      return new RAPIER.Polyline(vertices, indices);
    }
    case "halfspace": {
      if (!options.normal) {
        throw new RangeError("halfspace requires options.normal");
      }
      const n = requireFiniteVec3(options.normal, "normal");
      const norm = Math.hypot(...n);
      if (norm < 1e-12)
        throw new RangeError("halfspace normal must be non-zero");
      return new RAPIER.HalfSpace({
        x: n[0] / norm,
        y: n[1] / norm,
        z: n[2] / norm,
      });
    }
    default:
      throw new RangeError(`unknown body kind: ${String(kind)}`);
  }
}

function bodyTypeToRapier(type: BodyType): RAPIER.RigidBodyType {
  switch (type) {
    case "dynamic":
      return RAPIER.RigidBodyType.Dynamic;
    case "fixed":
      return RAPIER.RigidBodyType.Fixed;
    case "kinematic-position":
      return RAPIER.RigidBodyType.KinematicPositionBased;
    case "kinematic-velocity":
      return RAPIER.RigidBodyType.KinematicVelocityBased;
    default:
      throw new RangeError(`unknown bodyType: ${String(type)}`);
  }
}

function bodyTypeFromRapier(type: RAPIER.RigidBodyType): BodyType {
  switch (type) {
    case RAPIER.RigidBodyType.Dynamic:
      return "dynamic";
    case RAPIER.RigidBodyType.Fixed:
      return "fixed";
    case RAPIER.RigidBodyType.KinematicPositionBased:
      return "kinematic-position";
    case RAPIER.RigidBodyType.KinematicVelocityBased:
      return "kinematic-velocity";
    default:
      return "dynamic"; // SoftFrame: not created by this bridge.
  }
}

/**
 * Rapier world with a fixed-step accumulator and render interpolation.
 *
 * `advance(frameDt)` accumulates real frame time and steps the world
 * only in whole fixed steps; excess time beyond `maxStepsPerFrame`
 * is dropped (accumulator reset) so a slow frame never spirals.
 * `getInterpolatedPose`/`getInterpolatedTransform` blend prev/current
 * state with the accumulator alpha, so render poses never teleport on
 * frame-time spikes.
 */
export class PhysicsWorld {
  readonly fixedStep: number;
  readonly maxStepsPerFrame: number;
  private readonly world: RAPIER.World;
  private readonly eventQueue: RAPIER.EventQueue;
  private readonly bodies = new Map<string, BodyRecord>();
  private readonly colliderToBody = new Map<number, string>();
  /** Handles of sensor colliders; kept as tombstones after removal so a
   *  sensor "removed" event drained later still classifies as sensor. */
  private readonly sensorHandles = new Set<number>();
  private readonly joints = new Map<string, JointRecord>();
  private readonly collisionHandlers = new Set<CollisionHandler>();
  private readonly sensorHandlers = new Set<SensorHandler>();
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

  // -------------------------------------------------------------------------
  // Bodies
  // -------------------------------------------------------------------------

  /**
   * Create a body. `size` is kind-specific (see BodyKind); pass [] for
   * the option-driven kinds. Returns a stable string id ("body-1", ...).
   */
  addBody(
    kind: BodyKind,
    size: number[],
    options: AddBodyOptions = {},
  ): string {
    const desc = new RAPIER.ColliderDesc(makeShape(kind, size, options));
    // Collision + contact-force events for every collider; threshold 0
    // surfaces resting contacts (magnitude is reported by the handler).
    desc.activeEvents =
      RAPIER.ActiveEvents.COLLISION_EVENTS |
      RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
    desc.contactForceEventThreshold = 0;
    if (options.sensor) {
      desc.setSensor(true);
      // Sensors must report overlaps against every body type (e.g. a
      // fixed trigger vs a kinematic body), which DEFAULT excludes.
      desc.activeCollisionTypes = RAPIER.ActiveCollisionTypes.ALL;
    }
    if (options.density !== undefined) {
      desc.setDensity(requireNonNegative(options.density, "density"));
    }
    if (options.mass !== undefined) {
      // After density: explicit mass wins when both are given.
      desc.setMass(requireNonNegative(options.mass, "mass"));
    }
    if (options.friction !== undefined) {
      desc.setFriction(requireNonNegative(options.friction, "friction"));
    }
    if (options.restitution !== undefined) {
      desc.setRestitution(
        requireNonNegative(options.restitution, "restitution"),
      );
    }
    if (options.frictionCombine !== undefined) {
      desc.setFrictionCombineRule(
        combineRule(options.frictionCombine, "frictionCombine"),
      );
    }
    if (options.restitutionCombine !== undefined) {
      desc.setRestitutionCombineRule(
        combineRule(options.restitutionCombine, "restitutionCombine"),
      );
    }
    if (options.collisionGroups !== undefined) {
      desc.setCollisionGroups(
        packGroups(options.collisionGroups, "collisionGroups"),
      );
    }
    if (options.solverGroups !== undefined) {
      desc.setSolverGroups(packGroups(options.solverGroups, "solverGroups"));
    }
    if (options.contactSkin !== undefined) {
      desc.setContactSkin(
        requireNonNegative(options.contactSkin, "contactSkin"),
      );
    }

    const bodyType: BodyType =
      options.bodyType ?? (options.fixed ? "fixed" : "dynamic");
    let bodyDesc: RAPIER.RigidBodyDesc;
    switch (bodyType) {
      case "dynamic":
        bodyDesc = RAPIER.RigidBodyDesc.dynamic();
        break;
      case "fixed":
        bodyDesc = RAPIER.RigidBodyDesc.fixed();
        break;
      case "kinematic-position":
        bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased();
        break;
      case "kinematic-velocity":
        bodyDesc = RAPIER.RigidBodyDesc.kinematicVelocityBased();
        break;
      default:
        throw new RangeError(`unknown bodyType: ${String(bodyType)}`);
    }
    const position = requireFiniteVec3(
      options.position ?? [0, 0, 0],
      "position",
    );
    bodyDesc.setTranslation(position[0], position[1], position[2]);
    const rotation: [number, number, number, number] = options.rotation
      ? requireQuat(options.rotation, "rotation")
      : options.eulerDeg
        ? quatFromEulerDeg(options.eulerDeg)
        : [0, 0, 0, 1];
    bodyDesc.setRotation({
      x: rotation[0],
      y: rotation[1],
      z: rotation[2],
      w: rotation[3],
    });
    // Locks override the per-axis enables.
    const enabledTranslations: [boolean, boolean, boolean] =
      options.lockTranslations
        ? [false, false, false]
        : options.enabledTranslations !== undefined
          ? requireBoolTuple(options.enabledTranslations, "enabledTranslations")
          : [true, true, true];
    const enabledRotations: [boolean, boolean, boolean] = options.lockRotations
      ? [false, false, false]
      : options.enabledRotations !== undefined
        ? requireBoolTuple(options.enabledRotations, "enabledRotations")
        : [true, true, true];
    bodyDesc.enabledTranslations(...enabledTranslations);
    bodyDesc.enabledRotations(...enabledRotations);
    if (options.linvel) {
      const linvel = requireFiniteVec3(options.linvel, "linvel");
      // A locked axis must not drift: zero preset velocity on it
      // (dynamic only; kinematic bodies ignore locks in Rapier).
      if (bodyType === "dynamic") {
        for (let i = 0; i < 3; i++) if (!enabledTranslations[i]) linvel[i] = 0;
      }
      bodyDesc.setLinvel(linvel[0], linvel[1], linvel[2]);
    }
    if (options.angvel) {
      const angvel = requireFiniteVec3(options.angvel, "angvel");
      if (bodyType === "dynamic") {
        for (let i = 0; i < 3; i++) if (!enabledRotations[i]) angvel[i] = 0;
      }
      bodyDesc.setAngvel({ x: angvel[0], y: angvel[1], z: angvel[2] });
    }
    if (options.gravityScale !== undefined) {
      bodyDesc.setGravityScale(
        requireFinite(options.gravityScale, "gravityScale"),
      );
    }
    if (options.linearDamping !== undefined) {
      bodyDesc.setLinearDamping(
        requireNonNegative(options.linearDamping, "linearDamping"),
      );
    }
    if (options.angularDamping !== undefined) {
      bodyDesc.setAngularDamping(
        requireNonNegative(options.angularDamping, "angularDamping"),
      );
    }
    if (options.ccd !== undefined) bodyDesc.setCcdEnabled(options.ccd);
    if (options.canSleep !== undefined) bodyDesc.setCanSleep(options.canSleep);
    if (options.sleeping !== undefined) bodyDesc.setSleeping(options.sleeping);
    if (options.dominanceGroup !== undefined) {
      if (
        !Number.isInteger(options.dominanceGroup) ||
        options.dominanceGroup < -128 ||
        options.dominanceGroup > 127
      ) {
        throw new RangeError("dominanceGroup must be an integer in -128..127");
      }
      bodyDesc.setDominanceGroup(options.dominanceGroup);
    }
    if (options.additionalMass !== undefined) {
      bodyDesc.setAdditionalMass(
        requireFinite(options.additionalMass, "additionalMass"),
      );
    }
    if (options.enabled !== undefined) bodyDesc.setEnabled(options.enabled);

    const body = this.world.createRigidBody(bodyDesc);
    const collider = this.world.createCollider(desc, body);
    if (options.additionalMass !== undefined) {
      // Spawn additional mass isn't in mass() until a recompute/step.
      body.recomputeMassPropertiesFromColliders();
    }
    const id = `body-${this.nextId++}`;
    this.bodies.set(id, {
      rapier: body,
      collider,
      kind,
      prev: [position[0], position[1], position[2]],
      prevRot: rotation,
      enabledTranslations,
      enabledRotations,
    });
    this.colliderToBody.set(collider.handle, id);
    // Clear any tombstone in case Rapier reused this handle.
    this.sensorHandles.delete(collider.handle);
    if (options.sensor) this.sensorHandles.add(collider.handle);
    return id;
  }

  /**
   * Remove a body and its attached collider, plus any joints attached to
   * it. Throws on an unknown id.
   */
  removeBody(id: string): void {
    const record = this.requireBody(id);
    for (const [jointId, jointRecord] of [...this.joints]) {
      if (jointRecord.bodyIds.includes(id)) {
        this.removeJointRecord(jointId, jointRecord);
      }
    }
    this.world.removeRigidBody(record.rapier);
    this.colliderToBody.delete(record.collider.handle);
    this.bodies.delete(id);
  }

  /**
   * Remove every body and joint and drop pending events. Handlers and
   * the id counters survive (ids keep counting, never reused);
   * stepCount/droppedTime are kept, the accumulator resets to 0.
   */
  clear(): void {
    for (const [jointId, jointRecord] of [...this.joints]) {
      this.removeJointRecord(jointId, jointRecord);
    }
    for (const record of this.bodies.values()) {
      this.world.removeRigidBody(record.rapier);
    }
    this.bodies.clear();
    this.colliderToBody.clear();
    this.sensorHandles.clear();
    this.eventQueue.clear();
    this.accumulator = 0;
  }

  /** Full JSON-friendly snapshot of one body. */
  getBodyState(id: string): BodyState {
    const record = this.requireBody(id);
    const body = record.rapier;
    const collider = record.collider;
    const bodyType = bodyTypeFromRapier(body.bodyType());
    const rotation = this.getRotation(id);
    return {
      id,
      kind: record.kind,
      bodyType,
      position: this.getPose(id),
      rotation,
      eulerDeg: eulerDegFromQuat(rotation),
      linvel: this.getLinvel(id),
      angvel: this.getAngvel(id),
      mass: body.mass(),
      density: collider.density(),
      gravityScale: body.gravityScale(),
      sleeping: body.isSleeping(),
      ccd: body.isCcdEnabled(),
      sensor: collider.isSensor(),
      friction: collider.friction(),
      restitution: collider.restitution(),
      enabled: body.isEnabled(),
      enabledTranslations: [...record.enabledTranslations],
      enabledRotations: [...record.enabledRotations],
      fixed: bodyType === "fixed",
    };
  }

  /** Snapshots of every body, in creation order. */
  listBodyStates(): BodyState[] {
    return [...this.bodies.keys()].map((id) => this.getBodyState(id));
  }

  /** Change a body's type at runtime (e.g. dynamic -> fixed). */
  setBodyType(id: string, type: BodyType): void {
    this.requireBody(id).rapier.setBodyType(bodyTypeToRapier(type), true);
  }

  /** Enable/disable a body (disabled bodies don't simulate or collide). */
  setEnabled(id: string, enabled: boolean): void {
    this.requireBody(id).rapier.setEnabled(enabled);
  }

  isEnabled(id: string): boolean {
    return this.requireBody(id).rapier.isEnabled();
  }

  // -------------------------------------------------------------------------
  // Pose
  // -------------------------------------------------------------------------

  /** Current (post-step) translation of a body. */
  getPose(id: string): [number, number, number] {
    const t = this.requireBody(id).rapier.translation();
    return [t.x, t.y, t.z];
  }

  /** Current orientation quaternion [x, y, z, w]. */
  getRotation(id: string): [number, number, number, number] {
    const r = this.requireBody(id).rapier.rotation();
    return [r.x, r.y, r.z, r.w];
  }

  /** Current orientation as XYZ-intrinsic Euler degrees. */
  getEulerDeg(id: string): [number, number, number] {
    return eulerDegFromQuat(this.getRotation(id));
  }

  /** Teleport a body (also resets its interpolation origin). */
  setPosition(id: string, position: Vec3): void {
    const record = this.requireBody(id);
    const p = requireFiniteVec3(position, "position");
    record.rapier.setTranslation({ x: p[0], y: p[1], z: p[2] }, true);
    record.prev = [p[0], p[1], p[2]];
  }

  /** Set orientation from a quaternion (normalized internally). */
  setRotation(id: string, rotation: Quat): void {
    const record = this.requireBody(id);
    const q = requireQuat(rotation, "rotation");
    record.rapier.setRotation({ x: q[0], y: q[1], z: q[2], w: q[3] }, true);
    record.prevRot = q;
  }

  /** Set orientation from XYZ-intrinsic Euler degrees. */
  setEulerDeg(id: string, eulerDeg: Vec3): void {
    this.setRotation(id, quatFromEulerDeg(eulerDeg));
  }

  /** Teleport position + orientation together. */
  setPose(id: string, position: Vec3, rotation: Quat): void {
    this.setPosition(id, position);
    this.setRotation(id, rotation);
  }

  /**
   * Next pose for a kinematic-position body: Rapier derives the
   * velocity needed to reach it next step, so it pushes dynamic
   * bodies realistically. Call once per fixed step.
   */
  setNextKinematicPose(id: string, position: Vec3, rotation: Quat): void {
    const record = this.requireBody(id);
    record.rapier.setNextKinematicTranslation(vec(position, "position"));
    record.rapier.setNextKinematicRotation(quatObj(rotation, "rotation"));
  }

  /** Position-only variant of setNextKinematicPose. */
  setNextKinematicPosition(id: string, position: Vec3): void {
    this.requireBody(id).rapier.setNextKinematicTranslation(
      vec(position, "position"),
    );
  }

  /** Rotation-only variant of setNextKinematicPose. */
  setNextKinematicRotation(id: string, rotation: Quat): void {
    this.requireBody(id).rapier.setNextKinematicRotation(
      quatObj(rotation, "rotation"),
    );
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

  /** Interpolated position + slerped rotation (the render transform). */
  getInterpolatedTransform(id: string): {
    position: [number, number, number];
    rotation: [number, number, number, number];
  } {
    const record = this.requireBody(id);
    return {
      position: this.getInterpolatedPose(id),
      rotation: quatSlerp(record.prevRot, this.getRotation(id), this.alpha()),
    };
  }

  // -------------------------------------------------------------------------
  // Velocity and forces (all wake the body)
  // -------------------------------------------------------------------------

  getLinvel(id: string): [number, number, number] {
    const v = this.requireBody(id).rapier.linvel();
    return [v.x, v.y, v.z];
  }

  /** Compat alias for getLinvel. */
  getVelocity(id: string): [number, number, number] {
    return this.getLinvel(id);
  }

  setLinvel(id: string, linvel: Vec3): void {
    const record = this.requireBody(id);
    const v = requireFiniteVec3(linvel, "linvel");
    // Locked axes stay locked even against direct velocity sets
    // (dynamic bodies only; kinematic bodies ignore locks).
    if (record.rapier.isDynamic()) {
      for (let i = 0; i < 3; i++) if (!record.enabledTranslations[i]) v[i] = 0;
    }
    record.rapier.setLinvel({ x: v[0], y: v[1], z: v[2] }, true);
  }

  getAngvel(id: string): [number, number, number] {
    const v = this.requireBody(id).rapier.angvel();
    return [v.x, v.y, v.z];
  }

  setAngvel(id: string, angvel: Vec3): void {
    const record = this.requireBody(id);
    const v = requireFiniteVec3(angvel, "angvel");
    if (record.rapier.isDynamic()) {
      for (let i = 0; i < 3; i++) if (!record.enabledRotations[i]) v[i] = 0;
    }
    record.rapier.setAngvel({ x: v[0], y: v[1], z: v[2] }, true);
  }

  /** Add a persistent force (cleared by resetForces, not per-step). */
  addForce(id: string, force: Vec3): void {
    this.requireBody(id).rapier.addForce(vec(force, "force"), true);
  }

  /** Add a persistent torque (cleared by resetForces). */
  addTorque(id: string, torque: Vec3): void {
    this.requireBody(id).rapier.addTorque(vec(torque, "torque"), true);
  }

  /** Add a persistent force applied at a world-space point. */
  addForceAtPoint(id: string, force: Vec3, point: Vec3): void {
    this.requireBody(id).rapier.addForceAtPoint(
      vec(force, "force"),
      vec(point, "point"),
      true,
    );
  }

  /** Instantaneous linear impulse. */
  applyImpulse(id: string, impulse: Vec3): void {
    this.requireBody(id).rapier.applyImpulse(vec(impulse, "impulse"), true);
  }

  /** Instantaneous angular (torque) impulse. */
  applyAngularImpulse(id: string, torqueImpulse: Vec3): void {
    this.requireBody(id).rapier.applyTorqueImpulse(
      vec(torqueImpulse, "torqueImpulse"),
      true,
    );
  }

  /** Instantaneous impulse at a world-space point (induces spin). */
  applyImpulseAtPoint(id: string, impulse: Vec3, point: Vec3): void {
    this.requireBody(id).rapier.applyImpulseAtPoint(
      vec(impulse, "impulse"),
      vec(point, "point"),
      true,
    );
  }

  /** Clear all persistent forces and torques on a body. */
  resetForces(id: string): void {
    const body = this.requireBody(id).rapier;
    body.resetForces(true);
    body.resetTorques(true);
  }

  // -------------------------------------------------------------------------
  // World + per-body controls
  // -------------------------------------------------------------------------

  getGravity(): [number, number, number] {
    const g = this.world.gravity;
    return [g.x, g.y, g.z];
  }

  setGravity(gravity: Vec3): void {
    const [x, y, z] = requireFiniteVec3(gravity, "gravity");
    this.world.gravity = { x, y, z };
    for (const record of this.bodies.values()) record.rapier.wakeUp();
  }

  setGravityScale(id: string, scale: number): void {
    this.requireBody(id).rapier.setGravityScale(
      requireFinite(scale, "gravityScale"),
      true,
    );
  }

  setDamping(id: string, linear: number, angular: number): void {
    const body = this.requireBody(id).rapier;
    body.setLinearDamping(requireNonNegative(linear, "linearDamping"));
    body.setAngularDamping(requireNonNegative(angular, "angularDamping"));
  }

  setCcd(id: string, enabled: boolean): void {
    this.requireBody(id).rapier.enableCcd(enabled);
  }

  sleep(id: string): void {
    this.requireBody(id).rapier.sleep();
  }

  wakeUp(id: string): void {
    this.requireBody(id).rapier.wakeUp();
  }

  isSleeping(id: string): boolean {
    return this.requireBody(id).rapier.isSleeping();
  }

  lockTranslations(id: string, locked: boolean): void {
    this.setEnabledTranslations(
      id,
      locked ? [false, false, false] : [true, true, true],
    );
  }

  lockRotations(id: string, locked: boolean): void {
    this.setEnabledRotations(
      id,
      locked ? [false, false, false] : [true, true, true],
    );
  }

  setEnabledTranslations(
    id: string,
    enabled: readonly [boolean, boolean, boolean],
  ): void {
    const record = this.requireBody(id);
    const tuple = requireBoolTuple(enabled, "enabledTranslations");
    record.enabledTranslations = tuple;
    record.rapier.setEnabledTranslations(tuple[0], tuple[1], tuple[2], true);
    if (record.rapier.isDynamic()) {
      // Zero velocity on newly locked axes so the body doesn't drift.
      const v = record.rapier.linvel();
      record.rapier.setLinvel(
        {
          x: tuple[0] ? v.x : 0,
          y: tuple[1] ? v.y : 0,
          z: tuple[2] ? v.z : 0,
        },
        true,
      );
    }
  }

  setEnabledRotations(
    id: string,
    enabled: readonly [boolean, boolean, boolean],
  ): void {
    const record = this.requireBody(id);
    const tuple = requireBoolTuple(enabled, "enabledRotations");
    record.enabledRotations = tuple;
    record.rapier.setEnabledRotations(tuple[0], tuple[1], tuple[2], true);
    if (record.rapier.isDynamic()) {
      const v = record.rapier.angvel();
      record.rapier.setAngvel(
        {
          x: tuple[0] ? v.x : 0,
          y: tuple[1] ? v.y : 0,
          z: tuple[2] ? v.z : 0,
        },
        true,
      );
    }
  }

  setDominanceGroup(id: string, group: number): void {
    if (!Number.isInteger(group) || group < -128 || group > 127) {
      throw new RangeError("dominanceGroup must be an integer in -128..127");
    }
    this.requireBody(id).rapier.setDominanceGroup(group);
  }

  // -------------------------------------------------------------------------
  // Mass and material
  // -------------------------------------------------------------------------

  /** Total mass (collider + additional). */
  getMass(id: string): number {
    return this.requireBody(id).rapier.mass();
  }

  getDensity(id: string): number {
    return this.requireBody(id).collider.density();
  }

  setDensity(id: string, density: number): void {
    const record = this.requireBody(id);
    record.collider.setDensity(requireNonNegative(density, "density"));
    // Rapier doesn't refresh the parent body's mass on its own.
    record.rapier.recomputeMassPropertiesFromColliders();
  }

  /** Set collider mass directly (inertia re-derives from the shape). */
  setMass(id: string, mass: number): void {
    const record = this.requireBody(id);
    record.collider.setMass(requireNonNegative(mass, "mass"));
    record.rapier.recomputeMassPropertiesFromColliders();
  }

  setAdditionalMass(id: string, mass: number): void {
    const record = this.requireBody(id);
    record.rapier.setAdditionalMass(
      requireFinite(mass, "additionalMass"),
      true,
    );
    // Otherwise the total only refreshes on the next step.
    record.rapier.recomputeMassPropertiesFromColliders();
  }

  /** World-space centre of mass. */
  getCenterOfMass(id: string): [number, number, number] {
    const com = this.requireBody(id).rapier.worldCom();
    return [com.x, com.y, com.z];
  }

  /**
   * Principal angular inertia (eigenvalues of the inertia tensor, in
   * the body's principal frame) — the diagonal Rapier integrates with.
   */
  getInertia(id: string): [number, number, number] {
    const inertia = this.requireBody(id).rapier.principalInertia();
    return [inertia.x, inertia.y, inertia.z];
  }

  /** Alias for getInertia. */
  getPrincipalInertia(id: string): [number, number, number] {
    return this.getInertia(id);
  }

  setFriction(id: string, friction: number): void {
    this.requireBody(id).collider.setFriction(
      requireNonNegative(friction, "friction"),
    );
  }

  getFriction(id: string): number {
    return this.requireBody(id).collider.friction();
  }

  setRestitution(id: string, restitution: number): void {
    this.requireBody(id).collider.setRestitution(
      requireNonNegative(restitution, "restitution"),
    );
  }

  getRestitution(id: string): number {
    return this.requireBody(id).collider.restitution();
  }

  setSensor(id: string, sensor: boolean): void {
    const record = this.requireBody(id);
    record.collider.setSensor(sensor);
    record.collider.setActiveCollisionTypes(
      sensor
        ? RAPIER.ActiveCollisionTypes.ALL
        : RAPIER.ActiveCollisionTypes.DEFAULT,
    );
    if (sensor) this.sensorHandles.add(record.collider.handle);
    else this.sensorHandles.delete(record.collider.handle);
  }

  isSensor(id: string): boolean {
    return this.requireBody(id).collider.isSensor();
  }

  setCollisionGroups(id: string, groups: CollisionGroups): void {
    this.requireBody(id).collider.setCollisionGroups(
      packGroups(groups, "collisionGroups"),
    );
  }

  getCollisionGroups(id: string): CollisionGroups {
    return unpackGroups(this.requireBody(id).collider.collisionGroups());
  }

  setSolverGroups(id: string, groups: CollisionGroups): void {
    this.requireBody(id).collider.setSolverGroups(
      packGroups(groups, "solverGroups"),
    );
  }

  getSolverGroups(id: string): CollisionGroups {
    return unpackGroups(this.requireBody(id).collider.solverGroups());
  }

  setContactSkin(id: string, thickness: number): void {
    this.requireBody(id).collider.setContactSkin(
      requireNonNegative(thickness, "contactSkin"),
    );
  }

  // -------------------------------------------------------------------------
  // Joints
  // -------------------------------------------------------------------------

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
    return this.createJoint("impulse", bodyA, bodyB, kind, options);
  }

  /**
   * Create a multibody joint between two bodies (same options as
   * addImpulseJoint). Multibody joints form kinematic chains and are
   * solved in a single pass by Rapier. Rope/spring/generic are not
   * supported as multibody joints and throw RangeError.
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

  getJointState(id: string): JointState {
    const record = this.joints.get(id);
    if (!record) throw new RangeError(`unknown joint id: ${id}`);
    return {
      id,
      kind: record.kind,
      jointKind: record.jointKind,
      bodyA: record.bodyIds[0],
      bodyB: record.bodyIds[1],
      contactsEnabled: record.joint.contactsEnabled(),
    };
  }

  /** Snapshots of every joint, in creation order. */
  listJoints(): JointState[] {
    return [...this.joints.keys()].map((id) => this.getJointState(id));
  }

  setJointContactsEnabled(id: string, enabled: boolean): void {
    const record = this.joints.get(id);
    if (!record) throw new RangeError(`unknown joint id: ${id}`);
    record.joint.setContactsEnabled(enabled);
  }

  /**
   * Configure a joint motor. Impulse prismatic/revolute joints take a
   * single motor; impulse spherical joints drive one angular axis
   * (options.axis, default angX). Multibody, fixed, rope, spring, and
   * generic joints have no motor in Rapier and throw RangeError.
   * With only targetVel, damping (else stiffness, else 1) is the
   * velocity-motor factor. maxForce is applied after configuring so
   * Rapier doesn't reset it.
   */
  configureJointMotor(id: string, options: JointMotorOptions): void {
    const record = this.joints.get(id);
    if (!record) throw new RangeError(`unknown joint id: ${id}`);
    const { targetPos, targetVel, stiffness, damping, maxForce, model } =
      options;
    if (targetPos !== undefined) requireFinite(targetPos, "targetPos");
    if (targetVel !== undefined) requireFinite(targetVel, "targetVel");
    if (stiffness !== undefined) requireNonNegative(stiffness, "stiffness");
    if (damping !== undefined) requireNonNegative(damping, "damping");
    if (maxForce !== undefined) requireNonNegative(maxForce, "maxForce");
    if (model !== undefined && model !== "acceleration" && model !== "force") {
      throw new RangeError('model must be "acceleration" or "force"');
    }
    const motorModel =
      model === "force"
        ? RAPIER.MotorModel.ForceBased
        : RAPIER.MotorModel.AccelerationBased;

    if (record.kind !== "impulse") {
      throw new RangeError("joint motors require an impulse joint");
    }
    if (record.jointKind === "prismatic" || record.jointKind === "revolute") {
      const joint = record.joint as RAPIER.UnitImpulseJoint;
      if (model !== undefined) joint.configureMotorModel(motorModel);
      if (targetPos !== undefined && targetVel !== undefined) {
        joint.configureMotor(
          targetPos,
          targetVel,
          stiffness ?? 1,
          damping ?? 0,
        );
      } else if (targetPos !== undefined) {
        joint.configureMotorPosition(targetPos, stiffness ?? 1, damping ?? 0);
      } else if (targetVel !== undefined) {
        joint.configureMotorVelocity(targetVel, damping ?? stiffness ?? 1);
      }
      if (maxForce !== undefined) joint.setMotorMaxForce(maxForce);
      return;
    }
    if (record.jointKind === "spherical") {
      const joint = record.joint as RAPIER.SphericalImpulseJoint;
      const axis =
        options.axis === "angY"
          ? RAPIER.JointAxis.AngY
          : options.axis === "angZ"
            ? RAPIER.JointAxis.AngZ
            : options.axis === undefined || options.axis === "angX"
              ? RAPIER.JointAxis.AngX
              : (() => {
                  throw new RangeError(
                    'axis must be "angX", "angY", or "angZ"',
                  );
                })();
      if (model !== undefined) joint.configureMotorModel(axis, motorModel);
      if (targetPos !== undefined && targetVel !== undefined) {
        joint.configureMotor(
          axis,
          targetPos,
          targetVel,
          stiffness ?? 1,
          damping ?? 0,
        );
      } else if (targetPos !== undefined) {
        joint.configureMotorPosition(
          axis,
          targetPos,
          stiffness ?? 1,
          damping ?? 0,
        );
      } else if (targetVel !== undefined) {
        joint.configureMotorVelocity(
          axis,
          targetVel,
          damping ?? stiffness ?? 1,
        );
      }
      if (maxForce !== undefined) joint.setMotorMaxForce(axis, maxForce);
      return;
    }
    throw new RangeError(`${record.jointKind} joints have no motor`);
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
    if (
      kind === "multibody" &&
      (jointKind === "rope" ||
        jointKind === "spring" ||
        jointKind === "generic")
    ) {
      throw new RangeError(
        `${jointKind} joints are impulse-only; use addImpulseJoint`,
      );
    }
    const recordA = this.requireBody(bodyA);
    const recordB = this.requireBody(bodyB);
    const v1 = vec(options.anchor1 ?? [0, 0, 0], "anchor1");
    const v2 = vec(options.anchor2 ?? [0, 0, 0], "anchor2");
    const ax = vec(options.axis ?? [1, 0, 0], "axis");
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
          options.frame1
            ? quatObj(options.frame1, "frame1")
            : RAPIER.RotationOps.identity(),
          v2,
          options.frame2
            ? quatObj(options.frame2, "frame2")
            : RAPIER.RotationOps.identity(),
        );
        break;
      case "spherical":
        data = RAPIER.JointData.spherical(v1, v2);
        break;
      case "rope": {
        if (options.length === undefined) {
          throw new RangeError("rope joint requires options.length");
        }
        data = RAPIER.JointData.rope(
          requireNonNegative(options.length, "length"),
          v1,
          v2,
        );
        break;
      }
      case "spring": {
        const restLength = options.restLength ?? options.length ?? 0;
        data = RAPIER.JointData.spring(
          requireNonNegative(restLength, "restLength"),
          requireNonNegative(options.stiffness ?? 10, "stiffness"),
          requireNonNegative(options.damping ?? 0.5, "damping"),
          v1,
          v2,
        );
        break;
      }
      case "generic": {
        if (
          options.axesMask === undefined ||
          !Number.isInteger(options.axesMask) ||
          options.axesMask < 0 ||
          options.axesMask > 63
        ) {
          throw new RangeError(
            "generic joint requires axesMask, an integer in 0..63",
          );
        }
        data = RAPIER.JointData.generic(
          v1,
          v2,
          ax,
          options.axesMask as RAPIER.JointAxesMask,
        );
        break;
      }
      default:
        throw new RangeError(`unknown joint kind: ${String(jointKind)}`);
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
      jointKind,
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

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  /**
   * Register a collision handler, called once per contact start/end
   * (`added`/`removed`), drained once per fixed step inside advance().
   * Sensor pairs emit onSensor instead, never both. Returns an
   * unsubscribe function.
   */
  onCollision(handler: CollisionHandler): () => void {
    this.collisionHandlers.add(handler);
    return () => {
      this.collisionHandlers.delete(handler);
    };
  }

  /**
   * Register a sensor handler, called once per sensor overlap
   * start/end. Returns an unsubscribe function.
   */
  onSensor(handler: SensorHandler): () => void {
    this.sensorHandlers.add(handler);
    return () => {
      this.sensorHandlers.delete(handler);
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
      const isSensorPair =
        this.sensorHandles.has(h1) || this.sensorHandles.has(h2);
      if (isSensorPair) {
        if (this.sensorHandlers.size === 0) return;
        const event: SensorEvent = {
          type: "sensor",
          added: started,
          bodyA: this.resolveHandle(h1),
          bodyB: this.resolveHandle(h2),
        };
        for (const handler of this.sensorHandlers) handler(event);
        return;
      }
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

  // -------------------------------------------------------------------------
  // Stepping
  // -------------------------------------------------------------------------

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
        record.prevRot = [r.x, r.y, r.z, r.w];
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

  // -------------------------------------------------------------------------
  // Scene queries (broadphase settles after a step; query post-advance)
  // -------------------------------------------------------------------------

  /** Cast a ray; returns the hit body id (or `collider:<handle>`), else null. */
  raycast(origin: Vec3, dir: Vec3): string | null {
    const hit = this.raycastHit(origin, dir);
    return hit ? hit.bodyId : null;
  }

  /**
   * Cast a ray and report the nearest hit with point and normal.
   * `dir` need not be unit length; toi scales with it
   * (point = origin + dir * toi). maxToi defaults to Infinity.
   */
  raycastHit(origin: Vec3, dir: Vec3, maxToi?: number): RaycastHit | null {
    const o = requireFiniteVec3(origin, "origin");
    const d = requireFiniteVec3(dir, "dir");
    if (Math.hypot(...d) < 1e-12) throw new RangeError("dir must be non-zero");
    const limit = this.requireMaxToi(maxToi);
    const hit = this.world.castRayAndGetNormal(
      new RAPIER.Ray(
        { x: o[0], y: o[1], z: o[2] },
        { x: d[0], y: d[1], z: d[2] },
      ),
      limit,
      true,
    );
    if (!hit) return null;
    const toi = hit.timeOfImpact;
    return {
      bodyId: this.resolveHandle(hit.collider.handle),
      toi,
      point: [o[0] + d[0] * toi, o[1] + d[1] * toi, o[2] + d[2] * toi],
      normal: [hit.normal.x, hit.normal.y, hit.normal.z],
    };
  }

  /** All ray hits within maxToi, sorted by ascending toi. */
  raycastAll(origin: Vec3, dir: Vec3, maxToi?: number): RaycastHit[] {
    const o = requireFiniteVec3(origin, "origin");
    const d = requireFiniteVec3(dir, "dir");
    if (Math.hypot(...d) < 1e-12) throw new RangeError("dir must be non-zero");
    const limit = this.requireMaxToi(maxToi);
    const hits: RaycastHit[] = [];
    this.world.intersectionsWithRay(
      new RAPIER.Ray(
        { x: o[0], y: o[1], z: o[2] },
        { x: d[0], y: d[1], z: d[2] },
      ),
      limit,
      true,
      (hit) => {
        const toi = hit.timeOfImpact;
        hits.push({
          bodyId: this.resolveHandle(hit.collider.handle),
          toi,
          point: [o[0] + d[0] * toi, o[1] + d[1] * toi, o[2] + d[2] * toi],
          normal: [hit.normal.x, hit.normal.y, hit.normal.z],
        });
        return true;
      },
    );
    hits.sort((a, b) => a.toi - b.toi);
    return hits;
  }

  /**
   * Sweep a shape from `position`/`rotation` along `velocity` and
   * report the first hit within maxToi (centre travels velocity*toi).
   * Stops at penetration (toi 0 if already overlapping).
   */
  castShape(
    kind: BodyKind,
    size: number[],
    position: Vec3,
    rotation: Quat,
    velocity: Vec3,
    maxToi: number,
    options: ShapeOptions = {},
  ): ShapeCastHit | null {
    const shape = makeShape(kind, size, options);
    const hit = this.world.castShape(
      vec(position, "position"),
      quatObj(rotation, "rotation"),
      vec(velocity, "velocity"),
      shape,
      0,
      this.requireMaxToi(maxToi),
      true,
    );
    if (!hit) return null;
    return {
      bodyId: this.resolveHandle(hit.collider.handle),
      toi: hit.time_of_impact,
      point: [hit.witness1.x, hit.witness1.y, hit.witness1.z],
      normal: [hit.normal1.x, hit.normal1.y, hit.normal1.z],
    };
  }

  /** Closest collider point to `point`, or null in an empty world. */
  projectPoint(point: Vec3): ProjectedPoint | null {
    const projection = this.world.projectPoint(vec(point, "point"), true);
    if (!projection) return null;
    return {
      bodyId: this.resolveHandle(projection.collider.handle),
      point: [projection.point.x, projection.point.y, projection.point.z],
      isInside: projection.isInside,
    };
  }

  /** Body ids whose colliders intersect the given shape at a pose. */
  intersectionsWithShape(
    kind: BodyKind,
    size: number[],
    position: Vec3,
    rotation: Quat,
    options: ShapeOptions = {},
  ): string[] {
    const shape = makeShape(kind, size, options);
    const ids: string[] = [];
    this.world.intersectionsWithShape(
      vec(position, "position"),
      quatObj(rotation, "rotation"),
      shape,
      (collider) => {
        const id = this.resolveHandle(collider.handle);
        if (!ids.includes(id)) ids.push(id);
        return true;
      },
    );
    return ids;
  }

  private requireMaxToi(maxToi: number | null | undefined): number {
    // null arrives from JSON bridges (Python None) meaning "no limit".
    if (maxToi === undefined || maxToi === null)
      return Number.POSITIVE_INFINITY;
    if (Number.isNaN(maxToi) || maxToi < 0) {
      throw new RangeError("maxToi must be >= 0");
    }
    return maxToi;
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

  /** `__candela`-style handle for headless harnesses: same stats, by reference. */
  get candela(): PhysicsStats {
    return this.getStats();
  }

  free(): void {
    this.eventQueue.free();
    this.world.free();
    this.bodies.clear();
    this.colliderToBody.clear();
    this.sensorHandles.clear();
    this.joints.clear();
    this.collisionHandlers.clear();
    this.sensorHandlers.clear();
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
