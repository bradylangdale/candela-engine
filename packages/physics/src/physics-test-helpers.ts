import { PhysicsWorld } from "./physics";

export const FIXED = 1 / 60;

export function fallingWorld(): { world: PhysicsWorld; id: string } {
  const world = new PhysicsWorld({ gravity: [0, -9.81, 0] });
  const id = world.addBody("sphere", [0.5], { position: [0, 10, 0] });
  return { world, id };
}
