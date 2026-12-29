/**
 * Physics consumer of the shared proxy-box set (#264).
 *
 * Deliberately imports nothing from the engine: a proxy is just
 * `{min, max}` corners, converted here to a Rapier fixed box
 * collider (centre + full extents). The physics test imports
 * `SPONZA_PROXIES` from `packages/engine/src/proxies` and passes
 * the same array through — one set, two consumers, proven by the
 * test rather than by a second hand-maintained copy.
 */

import type { PhysicsWorld } from "./physics";

/** Minimal structural shape shared by engine proxy boxes. */
export interface ProxyBoxLike {
  min: readonly [number, number, number];
  max: readonly [number, number, number];
}

/** Centre + full extents of a proxy box (addBody `box` size units). */
export function proxyColliderSpec(box: ProxyBoxLike): {
  center: [number, number, number];
  size: [number, number, number];
} {
  return {
    center: [
      (box.min[0] + box.max[0]) / 2,
      (box.min[1] + box.max[1]) / 2,
      (box.min[2] + box.max[2]) / 2,
    ],
    size: [
      box.max[0] - box.min[0],
      box.max[1] - box.min[1],
      box.max[2] - box.min[2],
    ],
  };
}

/**
 * Add every proxy box as a fixed (non-dynamic) collider.
 * Returns the body ids in input order. `friction` defaults to 0.5
 * (Rapier default); pass a lower value for low-friction legs.
 */
export function addProxyColliders(
  world: PhysicsWorld,
  boxes: readonly ProxyBoxLike[],
  options: { friction?: number } = {},
): string[] {
  return boxes.map((b) => {
    const { center, size } = proxyColliderSpec(b);
    return world.addBody("box", [...size], {
      position: center,
      fixed: true,
      friction: options.friction ?? 0.5,
    });
  });
}
