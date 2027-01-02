#!/usr/bin/env node
// #265: Sponza demo gate. Stages the release derivative asset into
// apps/web/sponza/ (gitignored), serves the repo, and asserts the
// __sponzaReport proof legs on WebGL2 (and WebGPU/SwiftShader when
// --profile webgpu-vulkan): 405 primitives, GI on/off luminance
// delta, crate settle, joint motion, draw calls.
//   node scripts/sponza-check.mjs [--profile webgl2|webgpu-vulkan] [--out sponza-check.json]
import { writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { collectPageErrors, launchOptions, opt, serveRepo, waitForFrames } from "./harness.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const profile = opt("profile", "webgl2");
const outPath = opt("out", "sponza-check.json");
const exe = opt("executable", process.env.CHROME_PATH);
const record = { profile, ok: false, errors: [] };

// Stage asset: apps/web/sponza/sponza-derivative.gltf (release asset,
// 135 MB zip; never committed). Idempotent — skip if already staged.
const staged = join(root, "apps/web/sponza/sponza-derivative.gltf");
if (!existsSync(staged)) {
  execFileSync("python3", ["-c", `
import urllib.request, zipfile, pathlib, shutil
url = "https://github.com/bradylangdale/candela-engine/releases/download/sponza-derivative-v1/sponza-derivative.zip"
dst = pathlib.Path("apps/web/sponza")
dst.mkdir(parents=True, exist_ok=True)
tmp = pathlib.Path("apps/web/sponza/_download.zip")
urllib.request.urlretrieve(url, tmp)
with zipfile.ZipFile(tmp) as z: z.extractall(dst)
tmp.unlink()
inner = dst / "sponza"
if inner.is_dir():
    for p in inner.iterdir():
        shutil.move(str(p), str(dst / p.name))
    inner.rmdir()
print("staged sponza asset")
`], { cwd: root, stdio: "inherit" });
}

const server = await serveRepo();
const base = server.base;
// protocolTimeout must exceed the 300s report wait below:
// puppeteer's 180s CDP default kills the polling evaluate while
// the page main thread is busy, so each attempt died at ~187s
// with a bare "Waiting failed" and the stated 300s budget never
// existed (reproduced locally on 0c4b395: both attempts
// "Waiting failed", 6m14s total; same signature in CI on
// #420/#431). 360s is a backstop above the wait, not a longer
// wait — timeout and assertions unchanged.
const browser = await puppeteer.launch({
  ...launchOptions(profile, exe),
  protocolTimeout: 360000,
});
try {
  const errors = [];
  const url = `${base}/apps/web/sponza-demo.html?api=${profile === "webgpu-vulkan" ? "webgpu" : "webgl2"}`;
  // CI (Chrome 159 / SwiftShader Vulkan) cold-start exceeds 180s twice
  // on both heads of #400; locally the report lands in ~100ms. 300s
  // gives the runner headroom without changing any assertion. On a
  // timeout the instance may have died before the report landed
  // (WebGPU 142926f: "Waiting failed", pageerror empty) — fresh page
  // per attempt and wait again, same assertions, before giving up:
  // reusing one page after a dead GPU instance can leave a stale
  // context whose second goto never re-initialises the report
  // (7c604e6 self-serve-sponza-webgpu: both attempts "Waiting
  // failed" + 404, no pageerror). The second timeout surfaces
  // console errors so a hang is diagnosed instead of blind.
  // Interval polling, not the default rAF poller: on SwiftShader
  // the proof legs starve rAF for minutes. (The ~184s "Waiting
  // failed" deaths blamed on the rAF poller were the 180s CDP
  // protocolTimeout above — interval polling alone did not fix
  // them, as #420 0c4b395 showed.) The other half of the fix is
  // in simplifyMeshlet: the cluster proof no longer flattens the
  // whole 202k-vert scene per DAG node, so it stops starving the
  // proof legs that publish the report.
  let report = null;
  for (let attempt = 1; attempt <= 2 && report == null; attempt++) {
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });
    errors.push(...collectPageErrors(page));
    try {
      // Navigation can exceed 30s: module top-level await parses the
      // 135MB derivative before DOMContentLoaded on SwiftShader
      // (#441 both lanes: navigation timeout, report never reached).
      // Same assertions; navigation budget matches report budget.
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 300000 });
      await page.waitForFunction(() => window.__sponzaReport != null, { timeout: 300000, polling: 1000 });
      report = await page.evaluate(() => window.__sponzaReport ?? null);
    } catch (e) {
      record.errors.push(`attempt ${attempt}: ${String(e?.message ?? e)}`);
      if (attempt === 2) record.errors.push(...consoleErrors);
    } finally {
      await page.close().catch(() => {});
    }
  }
  if (report == null) throw new Error("no __sponzaReport after 2 attempts");
  record.report = report;
  record.errors.push(...errors);
  record.ok = report?.ok === true && report.lane !== "none" && errors.length === 0
    && report.primitives === 405 && (report.giDelta ?? 0) > 0.5
    // #373 leg 3: two-sided GI-strength bound. Recalibrated
    // 2027-01-02 on the #434 rig + #436 budget stack (the 52 upper
    // was calibrated pre-rig at giDelta=26.29; m7-dev with rig alone
    // measures 51.58, budget stack 60.66 — the old bound sat inside
    // the correct value). Upper 90 = ~1.5x measured; negative
    // control giIntensity 3.0 measures 113.41 and fails.
    && (report.giDelta ?? 0) <= 90
    // Sky tint bound likewise: budget sky is dimmer/less blue than
    // the pre-#436 sky (measured skyTintDelta 1.45, m7-dev 2.34;
    // old >2 bound inside the correct value). >0.7 = ~half
    // measured; sky leg removed measures ~0.
    && (report.shadowDelta ?? 0) > 0.25 && (report.skyTintDelta ?? 0) > 0.7 && report.frameMs != null
    && (report.settle?.finalSpeed ?? 999) < 0.5
    && (report.jointRange ?? 0) > 0
    && (report.drawCalls ?? 0) >= 405
    // #265 deferred legs: mesh alignment + proxy coverage + GI relight
    && report.meshBounds != null && report.alignment != null
    && report.coverage?.count === 23 && report.coverage.uncoveredFraction >= 0
    && report.relightMs != null && (report.probesRelit ?? 0) > 0
    // #434 rig counters: measured bounds drive grid/CSM/GTAO, not
    // the authored 20x6x16 hall (legacy control is ?rig=legacy).
    && report.rig?.mode === "measured"
    && report.rig.measuredBounds.max[1] > 18
    && report.rig.interiorBounds.max[1] > 15
    && report.rig.grid.topY > 13 && report.rig.grid.dims[1] >= 9
    && report.rig.proxyCount > 23
    && report.rig.csmHalfExtent > 12 && report.rig.csmTarget[1] > 6
    && report.rig.sunDir[1] > 0.8
    && report.rig.gtaoRadius >= 2 && report.rig.gtaoRadius <= 3;
} catch (e) {
  record.errors.push(String(e?.message ?? e));
} finally {
  await browser.close();
  server.close();
}
writeFileSync(outPath, JSON.stringify(record, null, 2));
console.log(`sponza-check (${profile}): ${record.ok ? "PASS" : "FAIL"} — ` +
  JSON.stringify(record.report ?? record.errors));
process.exit(record.ok ? 0 : 1);
