// #365 item 6: pure checks for scripts/build-engine-web.mjs.
// The generator strips `import`/`export ... from "./<sibling>"` for the
// bundled SOURCES, but the old --check only compared the generated
// engine.js byte-for-byte: a single-quoted or unlisted-sibling import
// survived the strip (regex was double-quote-only) and --check still
// passed, leaving a broken import-free artifact. These helpers catch
// that before write/compare.
const FROM_RE = /\b(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s*['"](\.\.?\/[^'"]+)['"]/gm;
const BARE_RE = /^[ \t]*import\s+['"](\.\.?\/[^'"]+)['"]\s*;?[ \t]*$/gm;

function basename(rel) {
  return rel.split('/').pop().replace(/\.(?:ts|js|mjs)$/, '');
}

// Import statements left in the generated single-file output. Any
// match means the strip missed a sibling (quote style or unlisted).
export function findResidualImports(text) {
  const found = [];
  for (const re of [FROM_RE, BARE_RE]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) found.push(m[0].trim());
  }
  return found;
}

// Relative `from "./x"` targets in a source file that are not in the
// bundled set. `bundled` is a list of source basenames (no extension).
export function findUnlistedImports(sourceText, bundled) {
  const set = new Set(bundled.map(basename));
  const unlisted = new Set();
  FROM_RE.lastIndex = 0;
  for (const m of sourceText.matchAll(FROM_RE)) {
    const base = basename(m[1]);
    if (!set.has(base)) unlisted.add(base);
  }
  // Bare side-effect imports have no `from` clause — same unlisted gate.
  BARE_RE.lastIndex = 0;
  for (const m of sourceText.matchAll(BARE_RE)) {
    const base = basename(m[1]);
    if (!set.has(base)) unlisted.add(base);
  }
  return [...unlisted].sort();
}
