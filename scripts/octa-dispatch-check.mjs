#!/usr/bin/env node
// Octahedral probe dispatch check (#416): serves the Cornell demo
// exactly as the docs build lays it out (plain static: demo page +
// engine.js sibling, no rewrites) on the WebGPU lane with the CPU
// GI term off (gi=0), the light pinned (animate=0,
// light=0,2.55,0.6), and asserts the octahedral cache is what
// produces the colour bleeding in actual pixels:
//
//   leg "on"        ?octa=1            dispatch runs, cache shape
//                                      sane (RES8: 64 texels/probe
//                                      x 5 vec4 slots x 4 bytes),
//                                      floor tinted by both walls
//   leg "toggleOff" __candelaCornellSetOcta(false) then (true)
//                                      flag flips, dispatch resumes
//   leg "moving"    light=-1.5,2.4,0.6 (fresh page, centred-light
//                                      baseline is the "on" leg)
//                                      dispatch continues, floor sample
//                                      changes, published lightPosition
//                                      matches the pin
//   leg "teleportRight" light=+1.5,2.4,0.6 (fresh page)
//                                      symmetric teleport leg: same
//                                      change bound vs "on", pin
//                                      published — light-teleport
//                                      sequence, both directions
//   leak leg       floorCentre R-G on vs off, normalised by the
//                                      near-wall on-vs-off deltas
//                                      (ratio <= 0.1: centre picks up
//                                      no one-sided wall bias)
//   perf leg       "on" leg state published frameMs + dispatch
//                                      counters, recorded with lane /
//                                      resolution / SwiftShader
//                                      (correctness only, never perf)
//   leg "off"       ?octa=0            no dispatch, tint baseline
//   leg "albedoZero" ?octa=1&octaAlbedo=0
//                                      dispatch runs but the tint
//                                      delta vs off collapses to
//                                      <= 1/3 of the on delta
//
// Floor points are world-space, projected through the page's own
// __candelaCornellProject contract and averaged 9x9 from
// __candelaSample(), same points as scripts/cornell-box-check.mjs.
// Every wait polls window.__candelaCornell state/version (no fixed
// sleeps); per-wait and total runtimes are bounded by
// --timeout-ms / --total-timeout-ms.
//   node scripts/octa-dispatch-check.mjs [--out octa-dispatch-check.json]
//     [--settle-frames 6] [--timeout-ms 60000] [--total-timeout-ms 300000]
import { writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { collectPageErrors, launchOptions, opt, serveRepo } from './harness.mjs';

const out = opt('out', 'octa-dispatch-check.json');
const clampInt = (value, dflt, lo, hi) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt;
};
const settleFrames = clampInt(opt('settle-frames', '3'), 16, 4, 60);
const timeoutMs = clampInt(opt('timeout-ms', '60000'), 60000, 5000, 120000);
const totalTimeoutMs = clampInt(opt('total-timeout-ms', '300000'), 300000, 30000, 900000);
const startedAt = Date.now();

// RES8 cache layout: 8x8 octahedral texels per probe, 5 vec4
// slots per texel, 4 bytes per component.
const CACHE_BYTES_PER_PROBE = 64 * 5 * 4;
const MIN_TINT_DELTA = 8;
const MIN_MOVING_CHANGE = 12;

// World-space sample points on the white floor (cornell-box-check).
const POINTS = {
  floorNearRed: [-1.65, 0.02, 0.9],
  floorCentre: [0, 0.02, 0.9],
  floorNearGreen: [1.65, 0.02, 0.9],
};

const record = {
  ok: false,
  failures: [],
  settleFrames,
  timeoutMs,
  totalTimeoutMs,
  urls: {},
  legs: {},
  deltas: {},
  leakRatio: null,
  perf: {},
  pageErrors: [],
};
const fail = (msg) => record.failures.push(msg);
const assert = (cond, msg) => { if (!cond) fail(msg); };

const getState = (page) => page.evaluate(() => window.__candelaCornell ?? null);
const getHooks = (page) => page.evaluate(() => ({
  sample: typeof window.__candelaSample,
  project: typeof window.__candelaCornellProject,
  setLight: typeof window.__candelaCornellSetLight,
  setOcta: typeof window.__candelaCornellSetOcta,
}));

// Poll page state until `predicate(arg)` holds; on timeout throw
// with the last published state so the JSON shows where it stuck.
async function waitForState(page, label, predicate, arg) {
  try {
    await page.waitForFunction(predicate, { timeout: timeoutMs, polling: 100 }, arg);
  } catch (e) {
    const last = await getState(page).catch(() => null);
    throw new Error(
      `${label}: state wait timed out after ${timeoutMs}ms ` +
      `(${e.message}); lastState=${JSON.stringify(last)}`);
  }
}

// Wait for the leg's terminal published state: either an error
// state (fail fast in the assertions below) or ok with the
// expected octa flag and, when on, availability + first dispatch.
const waitReady = (page, label, wantOctaOn) => waitForState(
  page, label,
  (want) => {
    const s = window.__candelaCornell;
    if (!s) return false;
    if (s.glError) return true;
    if (s.ok !== true) return false;
    if (s.octaOn !== want) return false;
    return want === false || (s.octaAvailable === true && s.octaDispatches > 0);
  },
  wantOctaOn);

// Let the probe cache / temporal terms settle for `frames`
// published versions after an action, optionally also requiring
// the dispatch counter to reach minDispatches. Version is the
// frame clock; there are no wall-clock sleeps.
async function settle(page, label, frames, { octaOn = null, minDispatches = null } = {}) {
  const before = await getState(page);
  const clock = Number.isFinite(before?.frames) ? 'frames' : 'version';
  const targetVersion = Number.isFinite(before?.[clock])
    ? before[clock] + frames
    : null;
  await waitForState(page, label, (t) => {
    const s = window.__candelaCornell;
    if (!s || s.ok !== true) return false;
    if (t.octaOn !== null && s.octaOn !== t.octaOn) return false;
    if (t.minDispatches !== null && !(s.octaDispatches >= t.minDispatches)) return false;
    if (t.targetVersion !== null) return s[t.clock] >= t.targetVersion;
    // No version published: dispatch progress is the only clock.
    return t.minDispatches !== null;
  }, { octaOn, minDispatches, targetVersion, clock });
  return getState(page);
}

function assertState(label, state, wantOctaOn) {
  assert(state !== null && typeof state === 'object',
    `${label}: window.__candelaCornell missing`);
  if (!state) return;
  assert(state.lane === 'webgpu', `${label}: lane=${state.lane} != webgpu`);
  assert(state.ok === true, `${label}: ok=${state.ok} glError=${state.glError}`);
  assert(!state.glError, `${label}: glError=${state.glError}`);
  assert(Number.isFinite(state.frameMs) && state.frameMs >= 0 && state.frameMs < 10000,
    `${label}: frameMs=${state.frameMs} not sane`);
  assert(state.octaOn === wantOctaOn,
    `${label}: octaOn=${state.octaOn} != ${wantOctaOn}`);
  if (wantOctaOn) {
    assert(state.octaAvailable === true,
      `${label}: octaAvailable=${state.octaAvailable} != true`);
    assert(Number.isInteger(state.octaDispatches) && state.octaDispatches > 0,
      `${label}: octaDispatches=${state.octaDispatches} not > 0`);
    assert(Number.isInteger(state.octaProbes) &&
      state.octaProbes > 0 && state.octaProbes <= 1000000,
      `${label}: octaProbes=${state.octaProbes} not sane`);
    assert(Number.isInteger(state.octaRays) && state.octaRays >= state.octaProbes,
      `${label}: octaRays=${state.octaRays} < octaProbes=${state.octaProbes}`);
    assert(state.octaCacheBytes === state.octaProbes * CACHE_BYTES_PER_PROBE,
      `${label}: octaCacheBytes=${state.octaCacheBytes} != ` +
      `octaProbes*64*5*4=${state.octaProbes * CACHE_BYTES_PER_PROBE}`);
    assert(Number.isInteger(state.octaWorkgroups) && state.octaWorkgroups > 0,
      `${label}: octaWorkgroups=${state.octaWorkgroups} not > 0`);
  }
}

function assertHooks(label, hooks) {
  for (const [name, type] of Object.entries(hooks))
    assert(type === 'function', `${label}: hook ${name} is ${type}, not function`);
}

// Average a 9x9 block around each projected world point from the
// page's own readback, inside the page (no frame-sized transfer).
const sampleFloor = (page) => page.evaluate(async (pts) => {
  const { px, w, h } = await window.__candelaSample();
  if (!px || px.length !== w * h * 4)
    throw new Error(`__candelaSample shape px=${px?.length} w=${w} h=${h}`);
  const result = {};
  for (const [name, world] of Object.entries(pts)) {
    const [cx, cy] = window.__candelaCornellProject(world);
    if (!Number.isFinite(cx) || !Number.isFinite(cy) ||
        cx < 0 || cy < 0 || cx >= w || cy >= h)
      throw new Error(`project ${name} -> [${cx}, ${cy}] outside ${w}x${h}`);
    const acc = [0, 0, 0];
    let n = 0;
    for (let y = Math.round(cy) - 4; y <= Math.round(cy) + 4; y++)
      for (let x = Math.round(cx) - 4; x <= Math.round(cx) + 4; x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = (y * w + x) * 4;
        acc[0] += px[i]; acc[1] += px[i + 1]; acc[2] += px[i + 2];
        n++;
      }
    if (n === 0) throw new Error(`sample ${name}: no pixels in bounds`);
    result[name] = acc.map((v) => Math.round((v / n) * 100) / 100);
  }
  return { width: w, height: h, points: result };
}, POINTS);

const redTint = (sample) =>
  sample.points.floorNearRed[0] - sample.points.floorNearRed[1];
const greenTint = (sample) =>
  sample.points.floorNearGreen[1] - sample.points.floorNearGreen[0];
const centreTint = (sample) =>
  sample.points.floorCentre[0] - sample.points.floorCentre[1];

function checkDeadline(label) {
  const elapsed = Date.now() - startedAt;
  if (elapsed > totalTimeoutMs)
    throw new Error(`${label}: total runtime ${elapsed}ms exceeds ` +
      `--total-timeout-ms ${totalTimeoutMs}`);
}

let served = null;
let browser = null;
let pageErrors = record.pageErrors;
try {
  served = await serveRepo();
  const pageUrl = (octa, extra = '') =>
    `${served.base}/apps/web/cornell-box-demo.html` +
    `?api=webgpu&sample=1&octa=${octa}&gi=0&shadows=0&w=480&h=360&animate=0&light=0,2.55,0.6${extra}`;
  record.urls = {
    on: pageUrl(1),
    off: pageUrl(0),
    albedoZero: pageUrl(1, '&octaAlbedo=0'),
  };

  browser = await puppeteer.launch(launchOptions(opt('profile', 'webgpu')));
  let page = await browser.newPage();
  pageErrors = collectPageErrors(page);
  record.pageErrors = pageErrors;

  const loadLeg = async (label, url, wantOctaOn) => {
    checkDeadline(label);
    // Fresh page per sampled leg: Dawn/SwiftShader mapAsync is
    // poisoned by presentation after the first sample() on a
    // context, so each leg samples exactly once on its own page.
    await page.close().catch(() => {});
    page = await browser.newPage();
    pageErrors = collectPageErrors(page);
    record.pageErrors = pageErrors;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await waitReady(page, label, wantOctaOn);
    const hooks = await getHooks(page);
    assertHooks(label, hooks);
    let state = await getState(page);
    if (state?.ok === true)
      state = await settle(page, `${label} settle`, settleFrames,
        { octaOn: wantOctaOn });
    assertState(label, state, wantOctaOn);
    const sample = state?.ok === true &&
        hooks.sample === 'function' && hooks.project === 'function'
      ? await sampleFloor(page)
      : null;
    record.legs[label] = { url, state, hooks, sample };
    return record.legs[label];
  };

  // Leg on: dispatch + cache shape asserted in assertState; the
  // tint deltas are computed against the off leg below. Record the
  // perf leg from the same published state (frameMs is the demo's
  // EMA, dispatch counters are frame-published): SwiftShader is
  // correctness evidence only — never a perf claim.
  const on = await loadLeg('on', record.urls.on, true);
  if (on.state?.ok === true) {
    record.perf = {
      lane: 'webgpu', resolution: '480x360',
      hardware: 'SwiftShader (ANGLE, --use-webgpu-adapter=swiftshader)',
      note: 'correctness only — frameMs is a SwiftShader EMA, not hardware perf',
      frameMs: on.state.frameMs,
      octaDispatches: on.state.octaDispatches,
      octaProbes: on.state.octaProbes,
      octaRays: on.state.octaRays,
      octaWorkgroups: on.state.octaWorkgroups,
      octaCacheBytes: on.state.octaCacheBytes,
    };
    assert(Number.isFinite(on.state.frameMs) && on.state.frameMs >= 0 &&
      on.state.frameMs < 10000,
      `perf: frameMs=${on.state.frameMs} not sane`);
  }

  // Toggle off/on through the setter on the same page, then the
  // moving-light leg with octa back on.
  if (on.state?.ok === true && on.hooks.setOcta === 'function' &&
      on.hooks.sample === 'function' && on.hooks.project === 'function' &&
      Number.isInteger(on.state.octaDispatches)) {
    checkDeadline('toggleOff');
    await page.evaluate(() => window.__candelaCornellSetOcta(false));
    const offState = await settle(page, 'toggleOff settle',
      Math.max(4, Math.floor(settleFrames / 2)), { octaOn: false });
    assertState('toggleOff', offState, false);
    record.legs.toggleOff = { state: offState };

    checkDeadline('toggleOn');
    const dispatchesWhileOff = offState.octaDispatches;
    await page.evaluate(() => window.__candelaCornellSetOcta(true));
    const onState = await settle(page, 'toggleOn settle', settleFrames,
      { octaOn: true, minDispatches: dispatchesWhileOff + 1 });
    assertState('toggleOn', onState, true);
    record.legs.toggleOn = { state: onState };

    if (on.hooks.setLight === 'function' && on.sample) {
      // Moving light: fresh page pinned left (sample-once rule),
      // compared against the centred-light on leg.
      checkDeadline('movingLight');
      const movedUrl = record.urls.on.replace(
        'light=0,2.55,0.6', 'light=-1.5,2.4,0.6');
      const after = await loadLeg('movingLight', movedUrl, true);
      if (after.sample) {
        let change = 0;
        for (const name of Object.keys(POINTS))
          for (let c = 0; c < 3; c++)
            change += Math.abs(
              after.sample.points[name][c] - on.sample.points[name][c]);
        change = Math.round(change * 100) / 100;
        record.legs.movingLight.floorChange = change;
        assert(change >= MIN_MOVING_CHANGE,
          `movingLight: floor sample change=${change} < ${MIN_MOVING_CHANGE} ` +
          `(before=${JSON.stringify(on.sample.points)} ` +
          `after=${JSON.stringify(after.sample.points)})`);
        assert(JSON.stringify(after.state?.lightPosition) ===
          JSON.stringify([-1.5, 2.4, 0.6]),
          `movingLight: published lightPosition=${JSON.stringify(after.state?.lightPosition)} != [-1.5, 2.4, 0.6]`);
      }
      // Symmetric teleport to the green wall: fresh page, same
      // change bound vs the centred "on" leg, pin published.
      checkDeadline('teleportRight');
      const rightUrl = record.urls.on.replace(
        'light=0,2.55,0.6', 'light=1.5,2.4,0.6');
      const right = await loadLeg('teleportRight', rightUrl, true);
      if (right.sample && on.sample) {
        let change = 0;
        for (const name of Object.keys(POINTS))
          for (let c = 0; c < 3; c++)
            change += Math.abs(
              right.sample.points[name][c] - on.sample.points[name][c]);
        change = Math.round(change * 100) / 100;
        record.legs.teleportRight.floorChange = change;
        assert(change >= MIN_MOVING_CHANGE,
          `teleportRight: floor sample change=${change} < ${MIN_MOVING_CHANGE} ` +
          `(before=${JSON.stringify(on.sample.points)} ` +
          `after=${JSON.stringify(right.sample.points)})`);
        assert(JSON.stringify(right.state?.lightPosition) ===
          JSON.stringify([1.5, 2.4, 0.6]),
          `teleportRight: published lightPosition=${JSON.stringify(right.state?.lightPosition)} != [1.5, 2.4, 0.6]`);
      }
    }
  }

  // Canonical off baseline: fresh page, octa never dispatched.
  const off = await loadLeg('off', record.urls.off, false);
  if (off.state)
    assert(off.state.octaDispatches === 0,
      `off: octaDispatches=${off.state.octaDispatches} != 0 with ?octa=0`);

  // Albedo-zero: dispatch still runs (assertState), but with no
  // surface albedo to bounce the tint must collapse to the off
  // baseline.
  const albedoZero = await loadLeg('albedoZero', record.urls.albedoZero, true);

  if (on.sample && off.sample && albedoZero.sample) {
    const deltas = {
      redOnVsOff: redTint(on.sample) - redTint(off.sample),
      greenOnVsOff: greenTint(on.sample) - greenTint(off.sample),
      redAlbedoZeroVsOff: redTint(albedoZero.sample) - redTint(off.sample),
      greenAlbedoZeroVsOff: greenTint(albedoZero.sample) - greenTint(off.sample),
      centreOnVsOff: centreTint(on.sample) - centreTint(off.sample),
    };
    for (const k of Object.keys(deltas))
      deltas[k] = Math.round(deltas[k] * 100) / 100;
    record.deltas = deltas;
    // Leak leg: the centre must not pick up a one-sided wall
    // bias when octa dispatch turns on — normalised by the
    // near-wall on-vs-off deltas (<= 0.1 target, #416 leg 4).
    const denom = Math.max(
      Math.abs(deltas.redOnVsOff), Math.abs(deltas.greenOnVsOff), 1);
    record.leakRatio = Math.round((Math.abs(deltas.centreOnVsOff) / denom) * 10000) / 10000;
    assert(record.leakRatio <= 0.1,
      `leak: centre R-G on-vs-off=${deltas.centreOnVsOff} ` +
      `ratio=${record.leakRatio} > 0.1 (denom=${denom})`);
    assert(deltas.redOnVsOff >= MIN_TINT_DELTA,
      `floor near red: R-G delta on vs off=${deltas.redOnVsOff} < ${MIN_TINT_DELTA} ` +
      `(on=${on.sample.points.floorNearRed} off=${off.sample.points.floorNearRed})`);
    assert(deltas.greenOnVsOff >= MIN_TINT_DELTA,
      `floor near green: G-R delta on vs off=${deltas.greenOnVsOff} < ${MIN_TINT_DELTA} ` +
      `(on=${on.sample.points.floorNearGreen} off=${off.sample.points.floorNearGreen})`);
    assert(Math.abs(deltas.redAlbedoZeroVsOff) <= deltas.redOnVsOff / 3,
      `albedoZero: red R-G delta vs off=${deltas.redAlbedoZeroVsOff} ` +
      `did not collapse to <= 1/3 of on delta ${deltas.redOnVsOff} ` +
      `(albedoZero=${albedoZero.sample.points.floorNearRed} ` +
      `off=${off.sample.points.floorNearRed})`);
    assert(Math.abs(deltas.greenAlbedoZeroVsOff) <= deltas.greenOnVsOff / 3,
      `albedoZero: green G-R delta vs off=${deltas.greenAlbedoZeroVsOff} ` +
      `did not collapse to <= 1/3 of on delta ${deltas.greenOnVsOff} ` +
      `(albedoZero=${albedoZero.sample.points.floorNearGreen} ` +
      `off=${off.sample.points.floorNearGreen})`);
  } else {
    fail(`missing floor sample(s): on=${Boolean(on.sample)} ` +
      `off=${Boolean(off.sample)} albedoZero=${Boolean(albedoZero.sample)}`);
  }
} catch (e) {
  fail(String(e?.message ?? e));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (served) await served.close().catch(() => {});
}

if (pageErrors.length) fail(`page errors: ${pageErrors.join('; ')}`);
record.elapsedMs = Date.now() - startedAt;
record.ok = record.failures.length === 0;
writeFileSync(out, JSON.stringify(record, null, 2));
console.log(`octa-dispatch-check: ${record.ok ? 'ok' : 'FAILED'} ` +
  `deltas=${JSON.stringify(record.deltas)} elapsedMs=${record.elapsedMs}`);
if (!record.ok) {
  for (const f of record.failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
