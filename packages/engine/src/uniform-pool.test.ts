import { describe, expect, it } from "vitest";
import { UniformPool, hashFloats } from "./uniform-pool";

describe("uniform pooling (#257)", () => {
  it("hashes identical packed content identically", () => {
    const a = new Float32Array([1, 2, 3, 0.5, -1]);
    const b = new Float32Array([1, 2, 3, 0.5, -1]);
    expect(hashFloats(a)).toBe(hashFloats(b));
  });

  it("distinguishes a single changed float (material/light change)", () => {
    const base = new Float32Array([1, 2, 3, 4]);
    const changed = new Float32Array([1, 2, 3, 5]);
    expect(hashFloats(base)).not.toBe(hashFloats(changed));
  });

  it("returns the stored value on hit and counts hits/misses", () => {
    const pool = new UniformPool<string>();
    expect(pool.get("k")).toBeUndefined();
    pool.set("k", "buf");
    expect(pool.get("k")).toBe("buf");
    expect(pool.hits).toBe(1);
    expect(pool.misses).toBe(1);
    expect(pool.size).toBe(1);
  });

  it("caps memory: clears and rebuilds past the cap", () => {
    const pool = new UniformPool<number>(3);
    pool.set("a", 1);
    pool.set("b", 2);
    pool.set("c", 3);
    pool.set("d", 4);
    expect(pool.size).toBe(1);
    expect(pool.get("a")).toBeUndefined();
    expect(pool.get("d")).toBe(4);
  });

  it("clear drops every entry", () => {
    const pool = new UniformPool<number>();
    pool.set("a", 1);
    pool.clear();
    expect(pool.size).toBe(0);
    expect(pool.get("a")).toBeUndefined();
  });
});
