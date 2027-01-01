#!/usr/bin/env node
// #360: GTAO grazing-ground banding — discriminating capture + gate.
// The m2-demo WebGPU lane enables SSAO only on WebGPU (FLAGS.ssao),
// CSM shadow code is shared across lanes, so a ground row profile
// on WebGPU with AO on vs AO off (same camera, ?ao=off) separates
// AO banding from shadow acne. Profile: open ground at x=1.5,
// y=-0.5, z from -2 to 2 in 0.25 steps (the line m2-ssao-check
// already treats as open ground), 3x3-mean luminance per point.
// Gates:
//  - AO effect: per-point |aoOn - aoOff| <= 5/255 on WebGPU.
//    AO confirmed only if ao-on's second-largest adjacent step
//    exceeds ao-off's by >= 10; otherwise verdict is CSM acne.
//  - Row-profile smoothness: second-largest adjacent step <= 15/255
//    per profile (the largest step is the legit shadow edge, as in
//    the #314 face-profile gate which also excludes edge rows).
//  - Contract: WebGPU ao=off drops the pass (drawCalls 14, 98 tris,
//    ssao false); WebGPU ao-on keeps it (15, 99, ssao true). Shadow
//    draws count 2 casters × 6 cascades (#364), not a flat +6.
//   node scripts/m2-ground-profile-check.mjs [--out m2-ground-profile-check.json]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'm2-ground-profile-check.json');
const minFrames = 30, timeoutMs = 30000, webgpuTimeoutMs = 120000;
const SMOOTHNESS_MAX = 15, AO_EFFECT_MAX = 5, AO_CONFIRM_DELTA = 10;
//  - Cross-lane lit-ground parity: z >= -1.75 (outside the legit
//    shadow edge at z=-2) WebGPU lum within 5/255 of WebGL2 per
//    point — the CSM acne dip (210 vs 229 at z=-1.5, bias 1.3x)
//    passes the 15 second-max gate but fails parity.
const LIT_GROUND_MAX_DIFF = 5;
const served = await serveRepo();
const base = served.base;

// 3x3 mean luminance at a projected world point (same form as
// m2-ssao-check lumAt). Engine sample() returns top-down rows.
async function lumAt(page, sample, x, y, z) {
  const p = await page.evaluate(([x, y, z]) => window.__candelaProject(x, y, z), [x, y, z]);
  if (!p) return null;
  const row = Math.round(p.y);
  let sum = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const px = Math.round(p.x) + dx, py = row + dy;
    if (px < 0 || py < 0 || px >= sample.w || py >= sample.h) continue;
    const i = (py * sample.w + px) * 4;
    sum += (sample.px[i] + sample.px[i + 1] + sample.px[i + 2]) / 3; n++;
  }
  return n ? +(sum / n).toFixed(2) : null;
}

async function groundProfile(page) {
  const sample = await page.evaluate(() => window.__candelaSample());
  const rows = [];
  for (let z = -2; z <= 2.001; z += 0.25) {
    rows.push({ z: +z.toFixed(2), lum: await lumAt(page, sample, 1.5, -0.5, +z.toFixed(2)) });
  }
  return rows;
}

function sortedAdjacentDeltas(profile) {
  const deltas = [];
  for (let i = 1; i < profile.length; i++) {
    if (profile[i].lum !== null && profile[i - 1].lum !== null)
      deltas.push(+Math.abs(profile[i].lum - profile[i - 1].lum).toFixed(2));
  }
  return deltas.sort((a, b) => b - a);
}

async function loadVariant(browser, api, extra, timeout) {
  const entry = { candela: null, proof: null, profile: null, failures: [], errors: [] };
  const page = await browser.newPage();
  const pageErrors = collectPageErrors(page);
  try {
    const q = api === 'webgpu' ? `?api=webgpu&sample=1${extra ? '&' + extra : ''}` : (extra ? `?${extra}` : '');
    await page.goto(`${base}/apps/web/m2-demo.html${q}`, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForFunction((n) => (window.__candelaFrame ?? 0) >= n || Boolean(window.__candela?.initError), { timeout }, minFrames);
    entry.candela = await page.evaluate(() => window.__candela);
    entry.proof = await page.evaluate(() => window.__candelaAOProof ?? null);
    const L = entry.candela || {};
    if (!(L.frame >= minFrames)) entry.failures.push(`frame=${L.frame} < ${minFrames}`);
    if (L.glError !== null) entry.failures.push(`glError=${L.glError}`);
    if (L.initError) entry.failures.push(`initError: ${L.initError}`);
    if (!L.initError) entry.profile = await groundProfile(page);
    if (entry.profile?.some((r) => r.lum === null))
      entry.failures.push(`profile projection missed: ${JSON.stringify(entry.profile)}`);
  } catch (e) { entry.failures.push(`exception: ${e.message}`); }
  entry.errors.push(...pageErrors);
  await page.close();
  return entry;
}

const webgl2 = await puppeteer.launch(launchOptions('webgl2'));
let wg, wgoff;
try { wg = await loadVariant(webgl2, 'webgl2', '', timeoutMs); } finally { await webgl2.close(); }
const webgpu = await puppeteer.launch(launchOptions('webgpu-vulkan'));
try {
  wgoff = await loadVariant(webgpu, 'webgpu', 'ao=off', webgpuTimeoutMs);
  const wgon = await loadVariant(webgpu, 'webgpu', '', webgpuTimeoutMs);
  Object.assign(wg, { webgpuOn: wgon, webgpuOff: wgoff });
} finally { await webgpu.close(); await served.close(); }

const record = { when: new Date().toISOString(), url: `${base}/apps/web/m2-demo.html`, ok: false, verdict: null, webgl2: wg };
const on = wg.webgpuOn, off = wg.webgpuOff;
const summaries = {};
for (const [key, v] of [['webgl2', wg], ['webgpuOn', on], ['webgpuOff', off]]) {
  const s = { failures: [...v.failures, ...v.errors.map((e) => `pageerror: ${e}`)], profile: v.profile ?? null,
    candela: v.candela, proof: v.proof };
  if (v.profile && !v.profile.some((r) => r.lum === null)) {
    const d = sortedAdjacentDeltas(v.profile);
    s.maxAdjacentDelta = d[0] ?? null;
    s.secondMaxAdjacentDelta = d[1] ?? null;
    if ((d[1] ?? 0) > SMOOTHNESS_MAX) s.failures.push(`secondMaxAdjacentDelta=${d[1]} > ${SMOOTHNESS_MAX}/255`);
  }
  summaries[key] = s;
}
record.webgl2 = summaries.webgl2;
record.webgpuOn = summaries.webgpuOn;
record.webgpuOff = summaries.webgpuOff;
// Contract: AO pass presence toggles drawCalls/triangles/ssao.
if (on.candela?.drawCalls !== 15 || on.candela?.triangles !== 99 || on.candela?.ssao !== true)
  record.webgpuOn.failures.push(`ao-on contract: drawCalls=${on.candela?.drawCalls} triangles=${on.candela?.triangles} ssao=${on.candela?.ssao}`);
if (off.candela?.drawCalls !== 14 || off.candela?.triangles !== 98 || off.candela?.ssao !== false)
  record.webgpuOff.failures.push(`ao-off contract: drawCalls=${off.candela?.drawCalls} triangles=${off.candela?.triangles} ssao=${off.candela?.ssao}`);
if (on.proof?.aoPass !== true || off.proof?.aoPass !== false)
  record.webgpuOn.failures.push(`AO proof: on=${on.proof?.aoPass} off=${off.proof?.aoPass}`);
// Discriminating comparison: per-point AO effect + smoothness delta.
if (on.profile && off.profile && !on.profile.some((r) => r.lum === null) && !off.profile.some((r) => r.lum === null)) {
  const diffs = on.profile.map((r, i) => ({ z: r.z, aoOn: r.lum, aoOff: off.profile[i].lum, diff: +Math.abs(r.lum - off.profile[i].lum).toFixed(2) }));
  record.aoEffect = { maxDiff: Math.max(...diffs.map((d) => d.diff)), diffs };
  if (record.aoEffect.maxDiff > AO_EFFECT_MAX)
    record.webgpuOn.failures.push(`AO effect maxDiff=${record.aoEffect.maxDiff} > ${AO_EFFECT_MAX}/255`);
  const confirm = (summaries.webgpuOn.secondMaxAdjacentDelta ?? 0) - (summaries.webgpuOff.secondMaxAdjacentDelta ?? 0);
  record.verdict = confirm >= AO_CONFIRM_DELTA ? 'ao-confirmed' : 'csm-acne';
  record.verdictDetail = `secondMax ao-on=${summaries.webgpuOn.secondMaxAdjacentDelta} ao-off=${summaries.webgpuOff.secondMaxAdjacentDelta} (confirm >= ${AO_CONFIRM_DELTA})`;
} else record.verdict = 'inconclusive';
// Cross-lane lit-ground parity (z >= -1.75): WebGPU vs WebGL2.
for (const [key, v] of [['webgpuOn', on], ['webgpuOff', off]]) {
  if (v.profile && wg.profile && !v.profile.some((r) => r.lum === null) && !wg.profile.some((r) => r.lum === null)) {
    for (const r of v.profile) {
      if (r.z < -1.75) continue;
      const ref = wg.profile.find((q) => q.z === r.z);
      if (ref && Math.abs(r.lum - ref.lum) > LIT_GROUND_MAX_DIFF)
        summaries[key].failures.push(`lit-ground parity z=${r.z}: webgpu=${r.lum} webgl2=${ref.lum} diff=${+Math.abs(r.lum - ref.lum).toFixed(2)} > ${LIT_GROUND_MAX_DIFF}/255`);
    }
  }
}
record.ok = [summaries.webgl2, summaries.webgpuOn, summaries.webgpuOff].every((s) => s.failures.length === 0);
writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
process.exit(record.ok ? 0 : 1);
