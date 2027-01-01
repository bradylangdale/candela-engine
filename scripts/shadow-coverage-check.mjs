#!/usr/bin/env node
// Shadow coverage per shading mode (#244 audit addendum, Brady
// 2026-12-29): newer demos have lights but no shadows. Verified
// matrix today — shadows exist only where CSM is wired:
//   pbr      CSM key-light shadow      (demo.html supplies csm)
//   combined CSM key-light shadow      (m2-demo supplies csm)
//   lit      point light, NO shadow    (m5-demo, tumbling-box)
//   gi       direct point light + GI, NO shadow (cornell-box)
//   ibl/sh2/unlit  no direct light to shadow
// A separate slice will implement point-light shadows; this check
// makes the coverage ready to catch it (and catches pbr/combined
// silently LOSING shadows meanwhile).
//
// Method: probe scene rendered through the real engine artifact —
// floor + occluder cube between the light and a floor sample point.
// shadowFactor = floor luminance at the geometric shadow centre
// WITH occluder / WITHOUT occluder. ~1 = no shadow, <<1 = shadowed.
// EXPECTED encodes today's matrix; lit/gi are knownGap — when the
// point-light slice lands they will measure shadowed and this check
// fails with "flip EXPECTED", forcing the table (and demo claims)
// to be updated in that PR.
//   node scripts/shadow-coverage-check.mjs [--out shadow-coverage.json]
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'shadow-coverage-check.json');

// mode -> { shadow: expected today, knownGap?: awaiting point-light slice }
const EXPECTED = {
  lit: { shadow: false, knownGap: true },
  gi: { shadow: false, knownGap: true },
  pbr: { shadow: true },
  combined: { shadow: true },
};
const SHADOW_FACTOR_MAX = 0.7; // shadowed: at most 70% of unoccluded lum
// Combined (#355) gained the modes 5/7 ACES + sRGB tail: filmic
// compression lifts the shadowed floor and the unshadowed highlight
// together, so the ratio rises from 0.4097 (pre-tonemap, measured on
// e90af9d) to 0.7813 with the shadow still present (vs 1.0 unshadowed).
// Per-mode max 0.85 keeps the 0.7 linear-space gate for the other
// modes and still separates shadowed (0.78) from unshadowed (1.0).
const SHADOW_FACTOR_MAX_BY_MODE = { combined: 0.85 };
const NO_SHADOW_FACTOR_MIN = 0.9; // unshadowed: at least 90%

const served = await serveRepo();
const browser = await puppeteer.launch(launchOptions('webgl2'));
const record = { ok: false, failures: [], modes: {} };
try {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  await page.goto(`${served.base}/apps/web/warmup.html`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  const results = await page.evaluate(async (engineUrl) => {
    const E = await import(engineUrl);
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 480;
    document.body.appendChild(canvas);
    const renderer = await E.createEngineRenderer(canvas,
      { api: 'webgl2', deferPresentUntilSample: true });
    const eye = [0, 4.5, 7];
    const vp = E.multiply(
      E.perspective(Math.PI / 3, 640 / 480, 0.1, 100),
      E.lookAt(eye, [0, 0, 0], [0, 1, 0]));
    const lightPos = [3, 3, 0];
    // Geometric shadow centre: light -> occluder centre [0,1,0]
    // extended to the ground plane (groundGeometry y=-0.5) lands
    // at x=-2.25.
    const shadowPoint = [-2.25, -0.5, 0];
    const project = (p) => {
      const m = vp;
      const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
      const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
      const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
      return [(x / w * 0.5 + 0.5) * 640, (0.5 - y / w * 0.5) * 480];
    };
    const CSM_COUNT = 6, splits = [0.1];
    for (let i = 1; i < CSM_COUNT; i++) {
      const t = i / CSM_COUNT;
      splits.push((0.1 * (30 / 0.1) ** t + (0.1 + (30 - 0.1) * t)) / 2);
    }
    splits.push(30);
    const shadowView = E.lookAt(lightPos, [0, 0, 0], [0, 1, 0]);
    const cascadeVPs = [];
    for (let ci = 0; ci < CSM_COUNT; ci++)
      cascadeVPs.push(E.multiply(
        E.ortho(-5, 5, -5, 5, splits[0], splits[ci + 1]), shadowView));
    const csm = {
      keyPosition: lightPos, keyColor: [2.0, 1.7, 1.3], shadowView,
      splits, cascadeVPs, cascadeBias: Array(6).fill(0.003),
      resolution: 512, texel: 1 / 512,
    };
    const sceneFor = (mode, withOccluder) => {
      const meshes = [{ geometry: E.groundGeometry(), color: [0.8, 0.8, 0.8],
        material: { metalness: 0, roughness: 0.95 } }];
      if (withOccluder) meshes.push({ geometry: E.cubeGeometry(0.5),
        model: E.translation(0, 1, 0), color: [1, 1, 1],
        material: { metalness: 0, roughness: 0.9 } });
      const base = { meshes, viewProj: vp, cameraPosition: eye,
        clearColor: [0.02, 0.04, 0.12, 1], shading: mode, ambient: 0.05,
        light: { position: lightPos, color: [1, 1, 1], intensity: 2.6 } };
      if (mode === 'gi') base.gi = {
        origin: [-1.75, 0.25, -1.75], spacing: [0.5, 0.5, 0.5],
        dims: [8, 6, 8], coefficients: new Float32Array(8 * 6 * 8 * 27),
        intensity: 1,
      };
      if (mode === 'pbr') {
        base.csm = csm;
        base.pbr = { pointLights: [], lightRadius: 4.5,
          envRadiance: [0.05, 0.05, 0.05], fillPosition: [-4, -6, -4],
          fillColor: [0, 0, 0] };
      }
      if (mode === 'combined') {
        base.csm = csm;
        base.envChain = E.buildEnvChain();
        base.shCoefficients = new Float32Array(27);
      }
      return base;
    };
    const lumAt = async (mode, withOccluder) => {
      renderer.render(sceneFor(mode, withOccluder));
      const { px, w, h } = await renderer.sample();
      const [cx, cy] = project(shadowPoint);
      let sum = 0, n = 0;
      for (let y = Math.round(cy) - 3; y <= Math.round(cy) + 3; y++)
        for (let x = Math.round(cx) - 3; x <= Math.round(cx) + 3; x++) {
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const i = (y * w + x) * 4;
          sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
          n++;
        }
      return { lum: n ? sum / n : 0, error: renderer.error() };
    };
    const out = {};
    for (const mode of ['lit', 'gi', 'pbr', 'combined']) {
      const without = await lumAt(mode, false);
      const withOcc = await lumAt(mode, true);
      out[mode] = {
        lumWithout: +without.lum.toFixed(2),
        lumWith: +withOcc.lum.toFixed(2),
        shadowFactor: without.lum > 0
          ? +(withOcc.lum / without.lum).toFixed(4) : null,
        error: withOcc.error ?? without.error,
      };
    }
    return out;
  }, `${served.base}/apps/web/engine.js`);

  for (const [mode, expected] of Object.entries(EXPECTED)) {
    const r = results[mode];
    record.modes[mode] = { ...r, expected };
    if (r.error) record.failures.push(`${mode}: renderer error ${r.error}`);
    if (!(r.lumWithout > 10))
      record.failures.push(`${mode}: unoccluded floor lum=${r.lumWithout} too dark to judge shadow`);
    const maxFor = SHADOW_FACTOR_MAX_BY_MODE[mode] ?? SHADOW_FACTOR_MAX;
    const shadowed = r.shadowFactor !== null && r.shadowFactor <= maxFor;
    const unshadowed = r.shadowFactor !== null && r.shadowFactor >= NO_SHADOW_FACTOR_MIN;
    if (expected.shadow && !shadowed)
      record.failures.push(
        `${mode}: expected CSM shadow, shadowFactor=${r.shadowFactor} ` +
        `(> ${maxFor}) — mode/demo silently lost shadows`);
    if (!expected.shadow && shadowed)
      record.failures.push(
        `${mode}: shadowFactor=${r.shadowFactor} — shadows arrived ` +
        `(point-light slice landed?); flip EXPECTED.${mode}.shadow to true ` +
        `and update demo shadow claims`);
    if (!expected.shadow && !unshadowed && !shadowed)
      record.failures.push(
        `${mode}: ambiguous shadowFactor=${r.shadowFactor} ` +
        `(between ${SHADOW_FACTOR_MAX} and ${NO_SHADOW_FACTOR_MIN})`);
  }
  if (pageErrors.length) record.failures.push(`pageerror: ${pageErrors.join(' | ')}`);
} finally {
  await browser.close();
  await served.close();
}
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
