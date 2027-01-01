import { PhysicsWorld } from "./physics";

/** Fixed timestep (seconds) shared by the split physics test files. */
export const FIXED = 1 / 60;

/** Creates a gravity world with a single sphere dropped from y=10. */
export function fallingWorld(): { world: PhysicsWorld; id: string } {
  const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
  const id = world.addBody("sphere", [0.5], { position: [0, 10, 0] });
  return { world, id };
}
