// M4-2 (#177): typed lumen API surface, documented as JSDoc so the
// docs build (scripts/build-docs.py --check) renders it. The Python
// side lives in LUMEN_PYTHON_PRELUDE (worker-source.ts); this file is
// the TS contract a main-thread consumer programs against.

import type { Vec3 } from "./plan";

/** Python `lumen.physics` handle: add bodies, read/write velocity, subscribe to events. */
export interface LumenPhysics {
  /**
   * Add a rigid body. `kind` is "box" | "sphere" | "capsule"; `size`
   * is box [x, y, z], sphere [radius], capsule [halfHeight, radius].
   * `position` defaults to [0, 0, 0], `linvel` to [0, 0, 0];
   * `fixed` makes the body non-dynamic. Returns the body handle
   * with `.position` / `.velocity` get/set properties.
   * @example
   * body = lumen.physics.add_body("sphere", [0.5], position=(0, 3, 0), linvel=(1.5, 0, 0))
   */
  add_body(
    kind: "box" | "sphere" | "capsule",
    size: number[],
    options?: { position?: Vec3; linvel?: Vec3; fixed?: boolean },
  ): { id: string; kind: string; position: Vec3; velocity: Vec3 };
  /**
   * Subscribe to a physics event: "collision" (added/removed contact)
   * or "contact-force" (force magnitudes per pair). Handlers fire
   * during fixed-step advance inside the worker.
   */
  on_event(
    event: "collision" | "contact-force",
    handler: (event: object) => void,
  ): void;
  /** Advance the world by `dt` seconds in whole 1/60 fixed steps. */
  step(dt: number): number;
  /** Drop every body/contact (script re-run/reset; no stacking). */
  clear(): void;
}

/** Python `lumen.light` handle: key-light intensity, color, position. */
export interface LumenLight {
  /** Set key-light intensity; must be in [0, 10]. */
  set_intensity(value: number): void;
  /** Set key-light color; 3 components in [0, 1]. */
  set_color(rgb: number[]): void;
  /** Set key-light position (3 components). */
  set_position(position: Vec3): void;
  /** Read back the current light state. */
  state(): { intensity: number; color: number[]; position: Vec3 };
}

/** Python `lumen.input` handle: register handlers, fire synthetic events. */
export interface LumenInput {
  /** Register `handler` for event `name` (e.g. "click", "key"). */
  on(name: string, handler: (payload: unknown) => void): void;
  /** Fire all handlers for `name` with `payload`; returns handlers fired. */
  emit(name: string, payload?: unknown): number;
}

/** Python `lumen.animate` registration: handler runs every frame tick. */
export type LumenAnimateHandler = (dt: number) => void;

/** The `lumen` Python module injected before user code runs (M4-1 + M4-2). */
export interface LumenModule {
  /** Scene spawn / move / rotate (M4-1). */
  scene: {
    spawn(kind: string, position?: Vec3): { id: string; position: Vec3 };
    /** Drop every spawned object (script re-run/reset, #202). */
    clear(): void;
  };
  /** Physics bodies + events (M4-2). */
  physics: LumenPhysics;
  /** Input event registry (M4-2). */
  input: LumenInput;
  /** Key-light intensity / color / position (M4-4 light playground). */
  light: LumenLight;
  /** Register an animate tick handler; runs every frame, worker-side. */
  animate(handler: LumenAnimateHandler): void;
}

/** API surface version: M4-2 adds physics/input/animate to the M4-1 module. */
export const LUMEN_API_VERSION = "m4-2";
