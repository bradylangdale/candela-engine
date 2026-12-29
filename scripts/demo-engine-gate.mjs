#!/usr/bin/env node
// #204 gate: demos must demo the engine. A migrated demo imports the
// engine artifact (apps/web/engine.js, generated from packages/engine)
// and contains no raw lane submission of its own — no navigator.gpu,
// no getContext('webgl2'|'webgpu'), no shared.js JS-twin import.
// M0 spikes are labelled raw capability probes and are exempt by
// design; unmigrated demos are listed explicitly so the remaining
// migration debt is visible, and this gate fails if a migrated demo
// regresses. Move a demo from UNMIGRATED to MIGRATED in the PR that
// migrates it.
//   node scripts/demo-engine-gate.mjs
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const MIGRATED = [
  'apps/web/m2-probes-demo.html',
  'apps/web/m2-bake-demo.html',
  'apps/web/physics-demo.html',
  'apps/web/python-bridge.html',
  'apps/web/m2-ibl-demo.html',
  'apps/web/m4-demo.html',
  'apps/web/m5-demo.html',
  'apps/web/m2-ssao-demo.html',
  'apps/web/m2-demo.html',
  'apps/web/demo.html',
  'apps/web/tumbling-box-demo.html',
  'apps/web/cornell-box-demo.html',
];

// Remaining #204 migration debt: none — all demos migrated.
export const UNMIGRATED = [];

const RAW_LANE = [
  [/navigator\.gpu/, 'navigator.gpu'],
  [/getContext\(\s*['"](?:webgl2|webgpu)['"]/, "getContext('webgl2'|'webgpu')"],
  [/from\s+['"]\.\/shared\.js['"]/, "shared.js JS-twin import"],
];

let failures = 0;
for (const rel of MIGRATED) {
  const text = readFileSync(join(root, rel), 'utf8');
  if (!/from\s+['"]\.\/engine\.js['"]/.test(text)) {
    console.error(`demo-engine-gate: ${rel} does not import ./engine.js`);
    failures++;
  }
  // #217: a demo embedding the Python prelude must wire the real
  // Rapier backend (physics.js) — no fake Python physics twin.
  if (text.includes('_LumenPhysics') &&
      !text.includes('createPhysicsBackend')) {
    console.error(`demo-engine-gate: ${rel} embeds Python prelude without Rapier backend (#217)`);
    failures++;
  }
  for (const [pattern, label] of RAW_LANE) {
    if (pattern.test(text)) {
      console.error(`demo-engine-gate: ${rel} contains raw lane code: ${label}`);
      failures++;
    }
  }
}
if (failures) process.exit(1);
console.log(
  `demo-engine-gate: ${MIGRATED.length} migrated demo(s) clean, ` +
  `${UNMIGRATED.length} awaiting migration (#204)`);
