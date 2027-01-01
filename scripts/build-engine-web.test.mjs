import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findResidualImports, findUnlistedImports } from './build-engine-web-lib.mjs';

const BUNDLED = ['math', 'probes', 'ssao', 'submission'];

test('residual import: double-quoted sibling import is caught', () => {
  assert.deepEqual(
    findResidualImports('import { x } from "./math";\nconst y = 1;'),
    ['import { x } from "./math"']);
});

test('residual import: single-quoted sibling import is caught', () => {
  assert.equal(findResidualImports("import { x } from './math';").length, 1);
});

test('residual import: export ... from and bare side-effect import are caught', () => {
  assert.equal(findResidualImports('export { x } from "./math";').length, 1);
  assert.equal(findResidualImports('import "./math";').length, 1);
});

test('residual import: clean generated text passes', () => {
  assert.deepEqual(findResidualImports('const x = 1;\nexport function f() {}\nimport { y } from "node:fs";'), []);
});

test('unlisted import: bundled sibling passes, unbundled fails', () => {
  const src = 'import { a } from "./math";\nimport { b } from "./camera";\nimport type { C } from "./bounds";';
  assert.deepEqual(findUnlistedImports(src, BUNDLED), ['bounds', 'camera']);
});

test('residual import: parent-relative ../ import is caught', () => {
  assert.equal(findResidualImports('import { x } from "../camera";').length, 1);
  assert.equal(findResidualImports("import '../camera';").length, 1);
});

test('unlisted import: ../ from-import and bare side-effect import are caught', () => {
  const src = 'import { a } from "../camera";\nimport "../fixtures";\nimport { b } from "./math";';
  assert.deepEqual(findUnlistedImports(src, BUNDLED), ['camera', 'fixtures']);
});

test('unlisted import: .js extension and non-relative imports ignored', () => {
  const src = 'import { a } from "./math.js";\nimport { b } from "three";';
  assert.deepEqual(findUnlistedImports(src, BUNDLED), []);
});
