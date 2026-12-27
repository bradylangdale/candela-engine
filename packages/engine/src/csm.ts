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
 * every cascade renders the same ±5 ortho cross-section with its own
 * near/far, so depth precision improves per cascade instead of the
 * cross-section shrinking.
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
