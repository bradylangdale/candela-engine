#!/usr/bin/env node
// #204 gate: demos must demo the engine. A migrated demo imports the
// engine artifact (apps/web/engine.js, generated from packages/engine)
// and contains no raw lane submission of its own — no navigator.gpu,
// no getContext('webgl2'|'webgpu'), no shared.js JS-twin import.
//
// S1 (#244): discovery replaces the hand-maintained MIGRATED list —
// every apps/web/*.html is discovered and gated, with an explicit
// EXEMPT list (a demo not listed fails by absence, not by omission).
// A new demo that forgets ./engine.js now reds CI instead of passing
// silently. The checks live in exported functions so
// scripts/demo-engine-gate.test.mjs unit-tests the gate logic itself.
//   node scripts/demo-engine-gate.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Explicit exemptions, with the reason each demo is not gated.
// warmup.html is a WebGPU warm-up page for m2-ibl-check (raw
// requestAdapter/requestDevice probe), not a demo.
export const EXEMPT = ['apps/web/warmup.html'];

// Discover every apps/web/*.html (sorted, repo-relative, POSIX
// separators) — no manual demo list to rot.
export function discoverDemos(webDir = join(root, 'apps', 'web')) {
  return readdirSync(webDir)
    .filter((name) => name.endsWith('.html'))
    .sort()
    .map((name) => `apps/web/${name}`);
}

export const RAW_LANE = [
  [/navigator\s*\.\s*gpu/, 'navigator.gpu'],
  [/navigator\s*\[\s*['"]gpu['"]\s*\]/, "navigator['gpu']"],
  [/getContext\(\s*['"](?:webgl2|webgpu)['"]/, "getContext('webgl2'|'webgpu')"],
  [/from\s+['"]\.\/shared\.js['"]/, 'shared.js JS-twin import'],
];

// The #217 rule: a demo embedding the Python prelude must wire the
// real Rapier backend (physics.js) — no fake Python physics twin.
// A comment mentioning ./engine.js does not count as an import: the
// import must be an actual `from './engine.js'` clause.
export function checkDemo(rel, text) {
  const failures = [];
  if (!/from\s+['"]\.\/engine\.js['"]/.test(text)) {
    failures.push(`${rel} does not import ./engine.js`);
  }
  if (text.includes('_CandelaPhysics') &&
      !text.includes('createPhysicsBackend')) {
    failures.push(`${rel} embeds Python prelude without Rapier backend (#217)`);
  }
  for (const [pattern, label] of RAW_LANE) {
    if (pattern.test(text)) failures.push(`${rel} contains raw lane code: ${label}`);
  }
  return failures;
}

export function runGate() {
  const failures = [];
  let gated = 0;
  for (const rel of discoverDemos()) {
    if (EXEMPT.includes(rel)) continue;
    gated++;
    failures.push(...checkDemo(rel, readFileSync(join(root, rel), 'utf8')));
  }
  for (const failure of failures) console.error(`demo-engine-gate: ${failure}`);
  if (failures.length) process.exit(1);
  console.log(
    `demo-engine-gate: ${gated} discovered demo(s) clean, ` +
    `${EXEMPT.length} exempt (explicit)`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) runGate();
