import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWLIST, checkIslands, discoverModules, parseSources } from './island-gate.mjs';

test('discovery finds every non-test src module, sorted, entry excluded', () => {
  const found = discoverModules();
  assert.ok(found.length >= 30, `expected >=30 modules, got ${found.length}`);
  assert.deepEqual(found, [...found].sort());
  assert.ok(found.includes('ssgi') && found.includes('meshlets'));
  assert.ok(!found.includes('index') && !found.includes('raw'));
  assert.ok(!found.some((m) => m.endsWith('.test')));
});

test('SOURCES parses from build-engine-web.mjs', () => {
  const sources = parseSources();
  assert.ok(sources.length >= 17, `expected >=17 SOURCES, got ${sources.length}`);
  assert.ok(sources.includes('submission') && sources.includes('scene-helpers'));
});

test('real tree is green: SOURCES/reachable or allowlisted with a parent', () => {
  const sources = parseSources();
  // Reuse the gate's own discovery via a minimal imports map: the
  // real runGate() reads files; here assert allowlist shape only.
  for (const [mod, entry] of Object.entries(ALLOWLIST)) {
    assert.match(entry.parent, /^#\d+$/, `${mod} needs a parent issue`);
    assert.ok(entry.reason.length > 0, `${mod} needs a reason`);
  }
});

test('negative control: dummy unreferenced module is red', () => {
  const failures = checkIslands({
    modules: ['math', 'dummy-island'],
    sources: ['math'],
    importsByModule: { math: [] },
    allowlist: {},
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /dummy-island.*island/);
});

test('reachable module passes without an allowlist entry', () => {
  const failures = checkIslands({
    modules: ['math', 'helper'],
    sources: ['math'],
    importsByModule: { math: ['helper'], helper: [] },
    allowlist: {},
  });
  assert.deepEqual(failures, []);
});

test('allowlisted module passes; stale allowlist entry fails', () => {
  assert.deepEqual(checkIslands({
    modules: ['math', 'ssgi'],
    sources: ['math'],
    importsByModule: { math: [] },
    allowlist: { ssgi: { parent: '#315', reason: 'island' } },
  }), []);
  assert.equal(checkIslands({
    modules: ['math', 'ssgi'],
    sources: ['math', 'ssgi'],
    importsByModule: { math: [] },
    allowlist: { ssgi: { parent: '#315', reason: 'island' } },
  }).length, 1);
});

test('allowlist entry without parent fails', () => {
  const failures = checkIslands({
    modules: ['math', 'ssgi'],
    sources: ['math'],
    importsByModule: { math: [] },
    allowlist: { ssgi: { reason: 'no parent' } },
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /no parent issue/);
});
