/**
 * Per-draw uniform / bind-group pooling for the submission layer (#257).
 *
 * Before this, the WebGPU draw loop created a main uniform buffer, a
 * CSM uniform buffer, a PBR uniform buffer, a fresh sampler, and a
 * bind group per mesh per frame — and re-packed the scene-level CSM
 * and PBR blocks for every mesh even though they are identical for
 * all draws in a frame. At Sponza scale (hundreds of draws) that is
 * hundreds of device allocations per frame for one frame's worth of
 * data.
 *
 * Pooling is keyed by packed content, not by mesh identity: a mesh
 * whose packed uniforms hash to an existing entry reuses that buffer
 * (and bind group); a changed model/material/light produces a new
 * entry and is drawn with the new contents the same frame — no
 * one-frame lag, no stale uniforms. Scene-level blocks (CSM, PBR)
 * pool under their own hashes and are shared by every draw.
 *
 * Memory is bounded: each pool holds at most `cap` entries; past
 * the cap the whole pool is cleared and rebuilt (the next frame
 * re-creates its entries once, then steady state returns). Pools
 * live on the renderer, so device loss / recreation is handled by
 * the renderer dropping its pools with the device.
 *
 * Pure helpers only — no GPU types here, so the keying and cap
 * behaviour is unit-testable without a device.
 */

/** FNV-1a over the float32 bytes of `data` (deterministic, cheap). */
export function hashFloats(data: Float32Array): string {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let h = 0x811c9dc5;
  for (let i = 0; i < data.byteLength; i++) {
    h ^= view.getUint8(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${h >>> 0}`;
}

/**
 * Pool accounting snapshot: last-frame allocations, cumulative
 * creations, cache hits/misses, and entries held.
 */
export interface PoolStats {
  /** Allocations (buffers + bind groups + samplers) in the last frame. */
  frameAllocations: number;
  /** Cumulative buffer creations since renderer construction. */
  totalBuffersCreated: number;
  /** Cumulative bind-group creations since renderer construction. */
  totalBindGroupsCreated: number;
  /** Cumulative pool lookups that reused an existing entry. */
  cacheHits: number;
  /** Cumulative pool lookups that created a new entry. */
  cacheMisses: number;
  /** Entries currently held across all pools. */
  cacheSize: number;
}

/**
 * Content-keyed value cache with a hard entry cap. `get` returns
 * the stored value on hit; on miss it returns undefined and the
 * caller creates + stores. Callers count allocations themselves
 * (see WebGPURenderer.draw) — the pool only tracks hits/misses.
 */
export class UniformPool<T> {
  private entries = new Map<string, T>();
  readonly cap: number;
  hits = 0;
  misses = 0;

  constructor(cap = 4096) {
    this.cap = cap;
  }

  get(key: string): T | undefined {
    const v = this.entries.get(key);
    if (v === undefined) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    return v;
  }

  set(key: string, value: T): void {
    if (this.entries.size >= this.cap) this.entries.clear();
    this.entries.set(key, value);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
