// M4-2 (#177): typed candela API surface, documented as JSDoc so the
// docs build (scripts/build-docs.py --check) renders it. The Python
// side lives in CANDELA_PYTHON_PRELUDE (worker-source.ts); this file is
// the TS contract a main-thread consumer programs against.

import type { Vec3 } from "./plan";

/** Shape kinds `candela.physics.add_body` accepts (#217, Rapier parity). */
export type PhysicsShapeKind =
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

/** Rigid body types (#217). */
export type PhysicsBodyType =
  "dynamic" | "fixed" | "kinematic-position" | "kinematic-velocity";

/** Joint kinds (#217): impulse and multibody variants. */
export type PhysicsJointKind =
  | "fixed"
  | "revolute"
  | "prismatic"
  | "spherical"
  | "rope"
  | "spring"
  | "generic";

/** Options for `candela.physics.add_body` (snake_case in Python). */
export interface AddBodyOptions {
  position?: Vec3;
  /** Orientation quaternion [x, y, z, w]. */
  rotation?: readonly [number, number, number, number];
  /** Orientation as XYZ euler degrees. */
  euler_deg?: Vec3;
  linvel?: Vec3;
  /** Angular velocity, rad/s. */
  angvel?: Vec3;
  fixed?: boolean;
  body_type?: PhysicsBodyType;
  gravity_scale?: number;
  linear_damping?: number;
  angular_damping?: number;
  ccd?: boolean;
  can_sleep?: boolean;
  sleeping?: boolean;
  lock_translations?: boolean;
  lock_rotations?: boolean;
  enabled_translations?: readonly [boolean, boolean, boolean];
  enabled_rotations?: readonly [boolean, boolean, boolean];
  dominance_group?: number;
  density?: number;
  mass?: number;
  additional_mass?: number;
  friction?: number;
  restitution?: number;
  friction_combine?: "average" | "min" | "multiply" | "max";
  restitution_combine?: "average" | "min" | "multiply" | "max";
  sensor?: boolean;
  collision_groups?: { memberships: number; filter: number };
  solver_groups?: { memberships: number; filter: number };
  contact_skin?: number;
  enabled?: boolean;
  /** convex-hull: flat xyz points. */
  points?: number[];
  /** trimesh/polyline: flat xyz vertices. */
  vertices?: number[];
  indices?: number[];
  /** heightfield: heights grid + dimensions + scale. */
  heights?: number[];
  rows?: number;
  cols?: number;
  scale?: Vec3;
  /** segment/triangle endpoints. */
  a?: Vec3;
  b?: Vec3;
  c?: Vec3;
  /** halfspace normal. */
  normal?: Vec3;
}

/** Python rigid-body handle: pose, velocities, forces, material. */
export interface CandelaBody {
  id: string;
  kind: string;
  size: number[];
  fixed: boolean;
  body_type: PhysicsBodyType;
  position: Vec3;
  /** Orientation quaternion [x, y, z, w]. */
  rotation: readonly [number, number, number, number];
  euler_deg: Vec3;
  velocity: Vec3;
  linvel: Vec3;
  angvel: Vec3;
  mass: number;
  density: number;
  gravity_scale: number;
  sleeping: boolean;
  center_of_mass: Vec3;
  inertia: Vec3;
  friction: number;
  restitution: number;
  sensor: boolean;
  rotate(axis: "x" | "y" | "z", angleDeg: number): void;
  set_pose(
    position: Vec3,
    rotation?: readonly [number, number, number, number],
    euler_deg?: Vec3,
  ): void;
  set_next_kinematic_pose(
    position: Vec3,
    rotation?: readonly [number, number, number, number],
    euler_deg?: Vec3,
  ): void;
  add_force(force: Vec3): void;
  add_torque(torque: Vec3): void;
  add_force_at_point(force: Vec3, point: Vec3): void;
  apply_impulse(impulse: Vec3): void;
  apply_angular_impulse(impulse: Vec3): void;
  apply_impulse_at_point(impulse: Vec3, point: Vec3): void;
  reset_forces(): void;
  sleep(): void;
  wake_up(): void;
  set_ccd(enabled: boolean): void;
  set_damping(linear?: number, angular?: number): void;
  lock_translations(locked?: boolean): void;
  lock_rotations(locked?: boolean): void;
  set_enabled_translations(x: boolean, y: boolean, z: boolean): void;
  set_enabled_rotations(x: boolean, y: boolean, z: boolean): void;
  set_dominance_group(group: number): void;
  set_mass(mass: number): void;
  set_additional_mass(mass: number): void;
  set_collision_groups(memberships: number, filter: number): void;
  set_contact_skin(thickness: number): void;
  set_enabled(enabled: boolean): void;
  remove(): void;
}

/** Python joint handle. */
export interface CandelaJoint {
  id: string;
  kind: string;
  state(): Record<string, unknown>;
  configure_motor(options: {
    target_pos?: number;
    target_vel?: number;
    stiffness?: number;
    damping?: number;
    max_force?: number;
    model?: string;
  }): void;
  remove(): void;
}

/** Ray/shape-cast hit readback. */
export interface PhysicsHit {
  bodyId: string;
  toi: number;
  point: Vec3;
  normal: Vec3;
}

/**
 * Python `candela.physics` handle (#217): full Rapier surface backed
 * by the real PhysicsWorld in the worker — rotation/orientation,
 * joints, queries, events. No fake Python sim.
 * @example
 * box = candela.physics.add_body("box", [1, 1, 1], position=(0, 2.5, 0),
 *                              euler_deg=(25, 0, 15), angvel=(1, 2, 0))
 * hinge = candela.physics.add_joint("revolute", anchor, box, axis=(0, 0, 1))
 */
export interface CandelaPhysics {
  gravity: Vec3;
  add_body(
    kind: PhysicsShapeKind,
    size?: number[],
    options?: AddBodyOptions,
  ): CandelaBody;
  remove_body(body: CandelaBody | string): void;
  get_body(bodyId: string): CandelaBody;
  add_joint(
    kind: PhysicsJointKind,
    a: CandelaBody | string,
    b: CandelaBody | string,
    options?: Record<string, unknown>,
  ): CandelaJoint;
  add_impulse_joint(
    kind: PhysicsJointKind,
    a: CandelaBody | string,
    b: CandelaBody | string,
    options?: Record<string, unknown>,
  ): CandelaJoint;
  add_multibody_joint(
    kind: PhysicsJointKind,
    a: CandelaBody | string,
    b: CandelaBody | string,
    options?: Record<string, unknown>,
  ): CandelaJoint;
  remove_joint(joint: CandelaJoint | string): void;
  joints(): Record<string, unknown>[];
  get_position(bodyId: string): Vec3;
  get_rotation(bodyId: string): readonly [number, number, number, number];
  get_velocity(bodyId: string): Vec3;
  set_velocity(bodyId: string, velocity: Vec3): void;
  raycast(origin: Vec3, direction: Vec3, maxToi?: number): PhysicsHit | null;
  raycast_all(origin: Vec3, direction: Vec3, maxToi?: number): PhysicsHit[];
  cast_shape(
    kind: PhysicsShapeKind,
    size: number[],
    position: Vec3,
    velocity: Vec3,
    rotation?: readonly [number, number, number, number],
    maxToi?: number,
  ): PhysicsHit | null;
  project_point(
    point: Vec3,
  ): { bodyId: string; point: Vec3; isInside: boolean } | null;
  intersections_with_shape(
    kind: PhysicsShapeKind,
    size: number[],
    position: Vec3,
    rotation?: readonly [number, number, number, number],
  ): string[];
  on_event(
    event: "collision" | "contact-force" | "sensor",
    handler: (event: object) => void,
  ): void;
  step(dt: number): number;
  clear(): void;
  state(): Record<string, unknown>[];
  stats(): Record<string, unknown>;
}

/** Python `candela.light` handle: key-light intensity, color, position. */
export interface CandelaLight {
  /** Set key-light intensity; must be in [0, 10]. */
  set_intensity(value: number): void;
  /** Set key-light color; 3 components in [0, 1]. */
  set_color(rgb: number[]): void;
  /** Set key-light position (3 components). */
  set_position(position: Vec3): void;
  /** Read back the current light state. */
  state(): { intensity: number; color: number[]; position: Vec3 };
}

/** Python `candela.input` handle: register handlers, fire synthetic events. */
export interface CandelaInput {
  /** Register `handler` for event `name` (e.g. "click", "key"). */
  on(name: string, handler: (payload: unknown) => void): void;
  /** Fire all handlers for `name` with `payload`; returns handlers fired. */
  emit(name: string, payload?: unknown): number;
}

/** Python `candela.animate` registration: handler runs every frame tick. */
export type CandelaAnimateHandler = (dt: number) => void;

/** The `candela` Python module injected before user code runs (M4-1 + M4-2). */
export interface CandelaModule {
  /** Scene spawn / move / rotate (M4-1). */
  scene: {
    spawn(kind: string, position?: Vec3): { id: string; position: Vec3 };
    /** Drop every spawned object (script re-run/reset, #202). */
    clear(): void;
  };
  /** Physics bodies + events (M4-2). */
  physics: CandelaPhysics;
  /** Input event registry (M4-2). */
  input: CandelaInput;
  /** Key-light intensity / color / position (M4-4 light playground). */
  light: CandelaLight;
  /** Register an animate tick handler; runs every frame, worker-side. */
  animate(handler: CandelaAnimateHandler): void;
}

/** API surface version: #217 full Rapier physics bridge. */
export const CANDELA_API_VERSION = "physics-full-217";
