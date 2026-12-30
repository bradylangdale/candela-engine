#!/usr/bin/env node
// #304 contact-adjacency gate: a cube resting on the floor must cast a
// shadow that touches its footprint (no peter-panning gap), and open
// floor far from the caster must stay lit (no acne from bias cuts).
//
// Geometry (verified by hand, not assumed): the ground shadow of a
// cubeGeometry(0.5) centred at y=0 (bottom face on ground y=-0.5) is
// the convex hull of the projections of its 8 corners along the
// light direction, so floor points 0.05 world units outside the
// footprint in every horizontal direction are geometrically
// shadowed for both a near-vertical light and a low side light.
// Depth bias is the slack that breaks this: with near=0.05/far=30,
// dd/dr at r~3 is ~0.0056, so bias 0.0015 is ~0.27 world units of
// slack — a light ring between footprint and shadow.
//   node scripts/shadow-contact-check.mjs [--out shadow-contact-check.json]
//         [--bias N] [--normal-bias N] [--map-size N] [--near N] [--far N]
//         [--profile webgl2]   (explicit shadow opts only for tuning
//         probes; the default run uses light.shadow:true = engine defaults)
import puppeteer from 'puppeteer-core';
import { writeFileSync } from 'node:fs';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'shadow-contact-check.json');
const profile = opt('profile', 'webgl2');
const screenshot = opt('screenshot', null);
const startedAt = Date.now();
const shadowOpts = {};
for (const [key, name] of [['bias','bias'], ['normal-bias','normalBias'],
    ['map-size','mapSize'], ['near','near'], ['far','far']]) {
  const v = opt(key, null);
  if (v !== null && v !== undefined && v !== '') shadowOpts[name] = Number(v);
}
const useDefaults = Object.keys(shadowOpts).length === 0;

const served = await serveRepo();
const browser = await puppeteer.launch(launchOptions(profile));
const record = { ok: false, failures: [], profile, useDefaults, shadowOpts, cases: {} };
try {
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  await page.goto(`${served.base}/apps/web/warmup.html`,
    { waitUntil: 'domcontentloaded', timeout: 60000 });
  const results = await page.evaluate(async (engineUrl, shadowOpts, profile) => {
    const E = await import(engineUrl);
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 480;
    document.body.appendChild(canvas);
    const renderer = await E.createEngineRenderer(canvas,
      { api: profile === 'webgpu' ? 'webgpu' : 'webgl2', deferPresentUntilSample: true });
    const eye = [0, 4.5, 7];
    const vp = E.multiply(
      E.perspective(Math.PI / 3, 640 / 480, 0.1, 100),
      E.lookAt(eye, [0, 0, 0], [0, 1, 0]));
    const sceneFor = (lightPos, withCube) => {
      const meshes = [{ geometry: E.groundGeometry(), color: [0.8, 0.8, 0.8] }];
      if (withCube) meshes.push({ geometry: E.cubeGeometry(0.5),
        model: E.translation(0, 0, 0), color: [1, 1, 1] });
      return { meshes, viewProj: vp, cameraPosition: eye,
        clearColor: [0.02, 0.04, 0.12, 1], shading: 'lit', ambient: 0.05,
        light: { position: lightPos, color: [1, 1, 1], intensity: 2.6,
          shadow: Object.keys(shadowOpts).length ? shadowOpts : true } };
    };
    const project = (p) => {
      const x = vp[0]*p[0] + vp[4]*p[1] + vp[8]*p[2] + vp[12];
      const y = vp[1]*p[0] + vp[5]*p[1] + vp[9]*p[2] + vp[13];
      const w = vp[3]*p[0] + vp[7]*p[1] + vp[11]*p[2] + vp[15];
      return [(x/w*0.5+0.5)*640, (0.5 - y/w*0.5)*480];
    };
    const lumAt = async (lightPos, withCube, world) => {
      renderer.render(sceneFor(lightPos, withCube));
      const { px, w, h } = await renderer.sample();
      const [cx, cy] = project([world[0], -0.5, world[1]]);
      let sum = 0, n = 0;
      for (let yy = Math.round(cy)-1; yy <= Math.round(cy)+1; yy++)
        for (let xx = Math.round(cx)-1; xx <= Math.round(cx)+1; xx++) {
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const i = (yy*w+xx)*4;
          sum += 0.299*px[i] + 0.587*px[i+1] + 0.114*px[i+2]; n++;
        }
      return { lum: n ? sum/n : 0, error: renderer.error() };
    };
    // Footprint x,z in [-0.5,0.5]. 0.05-out samples in all four
    // directions (all geometrically shadowed, see header), plus
    // west/north 0.10-out, plus open-floor acne samples.
    const samples = {
      contactW05: [-0.55, 0], contactE05: [0.55, 0],
      contactN05: [0, 0.55], contactS05: [0, -0.55],
      contactW10: [-0.60, 0], contactN10: [0, 0.60],
      // Boundary-sensitive (high light only): just inside the
      // geometric shadow rect x in [-0.82,0.58], z in [-0.7,0.7].
      boundW75: [-0.75, 0], boundW80: [-0.80, 0],
      boundE55: [0.55, 0], boundE57: [0.57, 0],
      boundN65: [0, 0.65], boundN68: [0, 0.68],
      openSide: [-1.0, 2.5], litSide: [2.0, 0],
    };
    const cases = {};
    for (const [name, lightPos] of [['high', [0.3, 3, 0]], ['above', [0, 3, 0]], ['low', [3, 1.2, 0]]]) {
      const out = {};
      // East 0.05 is geometrically shadowed only for the near-vertical
      // light (top-east corner projects 0.08 past the footprint);
      // for a light at +x the east side is lit by definition.
      const entries = name === 'low' ? Object.entries(samples).filter(([k]) => k !== 'contactE05' && !k.startsWith('bound')) : name === 'above' ? Object.entries(samples).filter(([k]) => !k.startsWith('bound')) : Object.entries(samples);
      for (const [key, pt] of entries) {
        const ref = await lumAt(lightPos, false, pt);
        const got = await lumAt(lightPos, true, pt);
        out[key] = { lumWith: +got.lum.toFixed(2), lumWithout: +ref.lum.toFixed(2),
          shadowFactor: ref.lum > 0 ? +(got.lum/ref.lum).toFixed(4) : null,
          error: got.error ?? ref.error };
      }
      cases[name] = out;
    }
    // Final render for --screenshot: re-render the 'high' +Cube
    // scene and flush via sample() so the presented frame is the
    // one page.screenshot captures (same camera/light as 'high').
    renderer.render(sceneFor([0.3, 3, 0], true));
    await renderer.sample();
    return cases;
  }, `${served.base}/apps/web/engine.js`, shadowOpts, profile);

  if (screenshot) await page.screenshot({ path: screenshot });

  record.cases = results;
  for (const [name, c] of Object.entries(results)) {
    for (const key of Object.keys(c))
      if (c[key].error) record.failures.push(`${name}.${key}: renderer error ${c[key].error}`);
    for (const key of Object.keys(c))
      if (!(c[key].lumWithout > 10))
        record.failures.push(`${name}.${key}: unoccluded lum=${c[key].lumWithout} too dark to judge`);
    for (const key of ['contactW05','contactE05','contactN05','contactS05','contactW10','contactN10','boundW75','boundW80','boundE55','boundE57','boundN65','boundN68'])
      if (c[key] && (c[key].shadowFactor === null || c[key].shadowFactor > 0.7))
        record.failures.push(`${name}: contact gap — ${key} factor=${c[key].shadowFactor} (>0.7, shadow detaches from footprint)`);
    for (const key of ['openSide','litSide'])
      if (c[key].shadowFactor !== null && c[key].shadowFactor < 0.9)
        record.failures.push(`${name}: acne — ${key} factor=${c[key].shadowFactor} (<0.9)`);
  }
  if (pageErrors.length) record.failures.push(`pageerror: ${pageErrors.join(' | ')}`);
} finally {
  await browser.close();
  await served.close();
}
record.elapsedMs = Date.now() - startedAt;
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
