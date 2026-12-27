/**
 * M2-3 cascaded shadow maps (#144): 6 cascades, PCF filtering, reusing
 * the M1 shadow pass (one depth program, one VAO, `drawShadowMesh` —
 * no second shadow architecture).
 *
 * Split strategy: uniform+log blend along light-space depth (the
 * directional key light's view distance). Pure log splits crowd near
 * the light and starve far cascades; pure uniform splits waste depth
 * precision up close. Each interior boundary is the mean of the log
 * and uniform positions, so near cascades stay tight and far cascades
 * still cover. Cascades are depth ranges, not frustum cross-sections:
 * every cascade renders the same ±5 ortho cross-section, so depth
 * precision improves per cascade instead of the cross-section
 * shrinking. The render near is the global near for every cascade
 * (see `cascadeRenderNearFar`): occluders can sit arbitrarily closer
 * to the light than the receiver they shadow, so a split-bounded
 * near clips them out of the map the receiver samples.
 *
 * PCF: 4 taps at ±1 texel on both axes, lit iff the stored occluder
 * is at or behind the fragment (stored >= d - bias) — the same
 * `step(d - bias, stored)` semantics as the WebGL2 demo and the
 * GLSL/WGSL twins in `shaders.ts`.
 */

/** Cascade count locked per Brady #141 (option B). */
export const CASCADE_COUNT = 6;
/** Default light-space near plane for the demo key light. */
export const CSM_NEAR = 0.1;
/** Default light-space far plane for the demo key light. */
export const CSM_FAR = 30;
/** Depth bias shared by the CPU reference and both shader twins. */
export const CSM_BIAS = 0.003;
/** Per-cascade shadow-map resolution (6 cascades, one M1 pass). */
export const CSM_RESOLUTION = 512;

/**
 * Boundary array of length `count + 1`: [near, ...interior, far],
 * interior points at the mean of the log and uniform positions.
 * Strictly increasing; throws on a degenerate range.
 */
export function cascadeSplits(
  near: number,
  far: number,
  count: number = CASCADE_COUNT,
): number[] {
  if (!(near > 0 && far > near))
    throw new Error(`cascadeSplits: need 0 < near < far, got ${near}/${far}`);
  if (count < 1) throw new Error(`cascadeSplits: count ${count} < 1`);
  const splits = [near];
  for (let i = 1; i < count; i++) {
    const t = i / count;
    const logPos = near * (far / near) ** t;
    const uniformPos = near + (far - near) * t;
    splits.push((logPos + uniformPos) / 2);
  }
  splits.push(far);
  return splits;
}

/** Near/far (light-space depth) of cascade `index` for `splits`. */
export function cascadeNearFar(
  index: number,
  splits: readonly number[],
): [number, number] {
  if (index < 0 || index >= splits.length - 1)
    throw new Error(
      `cascadeNearFar: index ${index} out of range for ${splits.length - 1} cascades`,
    );
  const lo = splits[index];
  const hi = splits[index + 1];
  if (lo === undefined || hi === undefined)
    throw new Error(`cascadeNearFar: missing split for index ${index}`);
  return [lo, hi];
}

/**
 * Near/far to render cascade `index` with: `[splits[0], splits[index + 1]]`.
 * The render near is the global near, not the cascade's own split.
 * A fragment samples the cascade owning its own light-space depth,
 * but an occluder can sit arbitrarily closer to the light than the
 * receiver it shadows (demo: box/quad at 6.3–9.1 light-depth shadow
 * ground receivers at 12.3–14.9), so a split-bounded near clips the
 * occluder out of the map the receiver samples and the shadow goes
 * missing — pad-by-1 fixes only boundary straddles, not that gap.
 * Every cascade therefore renders the full geometry; cascades differ
 * only by far plane, giving near cascades the tight depth range and
 * far cascades the full one. Render and sample share the same VP,
 * so depth stays consistent. Sampling is unchanged: still by owning
 * cascade.
 */
export function cascadeRenderNearFar(
  index: number,
  splits: readonly number[],
): [number, number] {
  const [, hi] = cascadeNearFar(index, splits);
  const globalNear = splits[0];
  if (globalNear === undefined)
    throw new Error("cascadeRenderNearFar: empty splits");
  return [globalNear, hi];
}

/**
 * Cascade owning `lightDepth` (distance from the light eye, -z in
 * light view space). Boundary depths belong to the nearer cascade;
 * depths outside the range clamp to the first/last cascade.
 */
export function cascadeIndexForDepth(
  lightDepth: number,
  splits: readonly number[],
): number {
  for (let i = 0; i < splits.length - 1; i++) {
    const boundary = splits[i + 1];
    if (boundary !== undefined && lightDepth < boundary) return i;
  }
  return splits.length - 2;
}

/**
 * PCF4 reference: `sample(uv)` returns the stored depth at `uv`;
 * returns the lit fraction in [0, 1] over the 2x2 ±texel neighbourhood.
 * Lit iff stored >= d - bias (step(edge, x) semantics).
 */
export function pcf4(
  sample: (uv: [number, number]) => number,
  uv: [number, number],
  d: number,
  texel: number,
  bias: number = CSM_BIAS,
): number {
  const edge = d - bias;
  let lit = 0;
  for (const dx of [-texel, texel])
    for (const dy of [-texel, texel])
      if (sample([uv[0] + dx, uv[1] + dy]) >= edge) lit += 1;
  return lit / 4;
}
