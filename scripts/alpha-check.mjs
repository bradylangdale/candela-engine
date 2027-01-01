#!/usr/bin/env node
// #261 / #373 leg 2: alpha-test proof. Serves apps/web/alpha-demo.html
// through scripts/harness.mjs and re-asserts every number externally
// from the raw sample buffers the page publishes as __alphaSamples,
// rather than trusting the page's self-reported __alphaReport: MASK
// (cutoff 0.5) draws ~half the bright pixels of OPAQUE on the same
// alpha-ramp quad, the 0.25/0.5/0.75 cutoff sweep is monotonic, a
// from-behind render is culled unless doubleSided, and a MASK caster
// casts a cutout shadow in the CSM depth pass (floor under the
// discarded half stays lit, under the kept half is shadowed; OPAQUE
// shadows both), on both lanes:
//   node scripts/alpha-check.mjs [--profile webgl2|webgpu-vulkan] [--out alpha-check.json]
import { writeFileSync } from "node:fs";
import puppeteer from "puppeteer-core";
import {
  collectPageErrors,
  launchOptions,
  opt,
  serveRepo,
  waitForFrames,
} from "./harness.mjs";

const profile = opt("profile", "webgl2");
const outPath = opt("out", "alpha-check.json");
const exe = opt("executable", process.env.CHROME_PATH);
const record = { profile, ok: false, lanes: [], errors: [] };

// --- External re-assertion (#373 leg 2): independent recompute from raw px.
// Mirrors the demo's definitions, computed here from __alphaSamples only.
const BRIGHT_SUM = 30; // r+g+b > 30 counts as bright (demo brightCount)
function brightCount(px) {
  let bright = 0;
  for (let i = 0; i < px.length; i += 4)
    if (px[i] + px[i + 1] + px[i + 2] > BRIGHT_SUM) bright++;
  return bright;
}
function leftClear(sample) {
  const cx = Math.floor(sample.w * 0.25), cy = Math.floor(sample.h / 2);
  const li = (cy * sample.w + cx) * 4;
  return sample.px[li] + sample.px[li + 1] + sample.px[li + 2] <= 20;
}
// 5x5 mean luminance of a world point projected through shadowVp.
function shadowLum(sample, vp, world) {
  const x = vp[0] * world[0] + vp[4] * world[1] + vp[8] * world[2] + vp[12];
  const y = vp[1] * world[0] + vp[5] * world[1] + vp[9] * world[2] + vp[13];
  const w = vp[3] * world[0] + vp[7] * world[1] + vp[11] * world[2] + vp[15];
  if (w === 0) return -1;
  const px = Math.round((x / w * 0.5 + 0.5) * sample.w);
  const py = Math.round((1 - (y / w * 0.5 + 0.5)) * sample.h);
  let acc = 0, n = 0;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const sx = px + dx, sy = py + dy;
    if (sx < 0 || sy < 0 || sx >= sample.w || sy >= sample.h) continue;
    const i = (sy * sample.w + sx) * 4;
    acc += (sample.px[i] + sample.px[i + 1] + sample.px[i + 2]) / 3; n++;
  }
  return n ? Math.round(acc / n * 10) / 10 : -1;
}
function reassert(samples, report) {
  const maskBright = brightCount(samples.mask.px);
  const opaqueBright = brightCount(samples.opaque.px);
  const ratio = opaqueBright > 0 ? maskBright / opaqueBright : null;
  const sweep = {};
  for (const c of ["0.25", "0.5", "0.75"]) sweep[c] = brightCount(samples.sweep[c].px);
  const sweepMonotonic = sweep["0.25"] >= sweep["0.5"] && sweep["0.5"] >= sweep["0.75"]
    && sweep["0.25"] > sweep["0.75"] && sweep["0.25"] > 0;
  const behindCulledBright = brightCount(samples.behindCulled.px);
  const behindDoubleSidedBright = brightCount(samples.behindDouble.px);
  const behindOk = behindDoubleSidedBright > 0
    && behindCulledBright < behindDoubleSidedBright * 0.1;
  const vp = samples.shadowVp;
  const shadow = {
    mask: { lit: shadowLum(samples.shadow.maskLit, vp, [-1.6, -1, -1.38]),
            shadowed: shadowLum(samples.shadow.maskShadowed, vp, [-0.9, -1, -1.38]) },
    opaque: { lit: shadowLum(samples.shadow.opaqueLit, vp, [-1.6, -1, -1.38]),
              shadowed: shadowLum(samples.shadow.opaqueShadowed, vp, [-0.9, -1, -1.38]) },
    none: { lit: shadowLum(samples.shadow.noneLit, vp, [-1.6, -1, -1.38]),
            shadowed: shadowLum(samples.shadow.noneShadowed, vp, [-0.9, -1, -1.38]) },
  };
  const shadowOk = shadow.mask.lit > shadow.mask.shadowed * 1.4
    && shadow.mask.lit - shadow.mask.shadowed >= 8
    && shadow.opaque.lit < shadow.mask.lit * 0.8
    && shadow.none.lit >= shadow.mask.lit * 0.8
    && shadow.none.shadowed >= shadow.mask.lit * 0.8;
  const ext = { maskBright, opaqueBright, ratio, maskLeftClear: leftClear(samples.mask),
    sweep, sweepMonotonic, behindCulledBright, behindDoubleSidedBright, behindOk, shadow, shadowOk };
  // The check gates on the external values; the page's report must agree
  // with them exactly (counts/booleans) or within float rounding (ratio).
  const match = report.maskBright === maskBright && report.opaqueBright === opaqueBright
    && report.maskLeftClear === ext.maskLeftClear
    && JSON.stringify(report.sweep) === JSON.stringify(sweep)
    && report.sweepMonotonic === sweepMonotonic
    && report.behindCulledBright === behindCulledBright
    && report.behindDoubleSidedBright === behindDoubleSidedBright
    && report.behindOk === behindOk
    && JSON.stringify(report.shadow) === JSON.stringify(shadow)
    && report.shadowOk === shadowOk
    && (report.ratio === null ? ratio === null : ratio !== null && Math.abs(report.ratio - ratio) < 1e-9);
  const ok = ratio !== null && ratio > 0.3 && ratio < 0.7 && maskBright > 0
    && ext.maskLeftClear && sweepMonotonic && behindOk && shadowOk && match;
  return { ...ext, match, ok };
}

const server = await serveRepo();
const base = server.base;
const browser = await puppeteer.launch(launchOptions(profile, exe));
try {
  const page = await browser.newPage();
  const errors = collectPageErrors(page);
  await page.goto(`${base}/apps/web/alpha-demo.html`, {
    waitUntil: "domcontentloaded",
    timeout: 30000,
  });
  await waitForFrames(page, 3, 30000);
  await page.waitForFunction(() => window.__alphaReport != null, { timeout: 90000 });
  const report = await page.evaluate(() => window.__alphaReport ?? null);
  const samples = await page.evaluate(() => window.__alphaSamples ?? null);
  record.report = report;
  record.errors.push(...errors);
  if (!samples?.mask || !samples.opaque || !samples.sweep || !samples.shadow || !samples.shadowVp) {
    record.errors.push("__alphaSamples incomplete — page errored before publishing all raw buffers");
  } else {
    record.external = reassert(samples, report);
    record.ok = record.external.ok && report?.ok === true && report.lane !== "none" && errors.length === 0;
  }
  record.lanes.push({ profile, lane: report?.lane ?? null, ok: record.ok });
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(
  `alpha-check (${profile}): ${record.ok ? "PASS" : "FAIL"} — ` +
    JSON.stringify({ report: record.report, external: record.external ?? null, errors: record.errors }),
);
process.exit(record.ok ? 0 : 1);
