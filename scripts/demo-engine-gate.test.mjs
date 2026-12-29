import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDemo, discoverDemos, EXEMPT, RAW_LANE } from './demo-engine-gate.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CLEAN = `import { createEngineRenderer } from './engine.js';\n`;
const WITH_BACKEND = `${CLEAN}const _CandelaPhysics = createPhysicsBackend();\n`;

test('discovery finds every apps/web/*.html, sorted, no manual list', () => {
  const found = discoverDemos();
  assert.ok(found.length >= 13, `expected >=13 html files, got ${found.length}`);
  assert.deepEqual(found, [...found].sort());
  assert.ok(found.includes('apps/web/warmup.html'));
  assert.ok(found.includes('apps/web/cornell-box-demo.html'));
  assert.ok(found.includes('apps/web/tumbling-box-demo.html'));
});

test('EXEMPT is explicit and minimal — only warmup.html', () => {
  assert.deepEqual(EXEMPT, ['apps/web/warmup.html']);
});

test('clean engine import passes', () => {
  assert.deepEqual(checkDemo('apps/web/x.html', CLEAN), []);
});

test('missing engine.js import fails', () => {
  assert.match(
    checkDemo('apps/web/x.html', `import { x } from './shared.js';`)[0],
    /does not import \.\/engine\.js/);
});

test('comment mentioning ./engine.js is not an import', () => {
  // A comment-only mention must not satisfy the gate.
  assert.match(
    checkDemo('apps/web/x.html', `// demos ./engine.js\n`)[0],
    /does not import/);
});

test('raw lane: navigator.gpu and navigator[\'gpu\'] both caught', () => {
  assert.ok(checkDemo('apps/web/x.html', `${CLEAN}navigator.gpu`)[0].includes('navigator.gpu'));
  assert.ok(checkDemo('apps/web/x.html', `${CLEAN}navigator['gpu']`)[0].includes("navigator['gpu']"));
});

test('raw lane: getContext(webgl2/webgpu) and shared.js twin caught', () => {
  assert.ok(checkDemo('apps/web/x.html', `${CLEAN}canvas.getContext('webgpu')`)[0].includes('raw lane'));
  assert.ok(checkDemo('apps/web/x.html', `${CLEAN}import { y } from './shared.js';`)[0].includes('shared.js'));
});

test('RAW_LANE patterns are exported and non-empty', () => {
  assert.ok(RAW_LANE.length >= 4);
  for (const [pattern, label] of RAW_LANE) {
    assert.ok(pattern instanceof RegExp && typeof label === 'string');
  }
});

test('Python prelude without Rapier backend fails (#217)', () => {
  const bad = checkDemo('apps/web/x.html', `${CLEAN}const _CandelaPhysics = {};`);
  assert.match(bad[0], /Rapier backend/);
  assert.deepEqual(checkDemo('apps/web/x.html', WITH_BACKEND), []);
});

test('every non-exempt discovered demo passes on the real tree', () => {
  for (const rel of discoverDemos()) {
    if (EXEMPT.includes(rel)) continue;
    assert.deepEqual(
      checkDemo(rel, readFileSync(join(root, rel), 'utf8')),
      [], `${rel} should be clean`);
  }
});
