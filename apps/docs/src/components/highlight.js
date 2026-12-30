/**
 * Tiny build/client syntax highlighter for the landing code boxes
 * (#267). One tokenizer shared by the TypeScript listing (rendered
 * at build time) and the editable Python editor (re-highlighted on
 * input behind a transparent textarea), so both examples carry the
 * same pastel token colours. Deliberately small: comments, strings,
 * numbers, keywords, types, function calls, properties, punctuation.
 * Output is escaped HTML with tok-* span classes styled in
 * starlight.css. Not a general-purpose parser — it only has to be
 * right for short example listings, and it must never throw on
 * half-typed code in the editor.
 */

const TS_KEYWORDS = new Set([
  'import', 'from', 'export', 'default', 'const', 'let', 'var',
  'function', 'return', 'await', 'async', 'new', 'class', 'extends',
  'implements', 'interface', 'type', 'enum', 'readonly', 'public',
  'private', 'protected', 'static', 'abstract', 'if', 'else', 'for',
  'while', 'do', 'switch', 'case', 'break', 'continue', 'of', 'in',
  'typeof', 'instanceof', 'void', 'delete', 'yield', 'this', 'super',
  'true', 'false', 'null', 'undefined', 'as', 'keyof', 'infer',
]);

const TS_TYPES = new Set([
  'number', 'string', 'boolean', 'any', 'unknown', 'never', 'object',
  'symbol', 'bigint', 'Promise', 'Array', 'Record', 'Map', 'Set',
]);

const PY_KEYWORDS = new Set([
  'import', 'from', 'as', 'def', 'class', 'return', 'yield', 'lambda',
  'if', 'elif', 'else', 'for', 'while', 'break', 'continue', 'pass',
  'try', 'except', 'finally', 'raise', 'with', 'global', 'nonlocal',
  'assert', 'del', 'in', 'is', 'not', 'and', 'or', 'True', 'False',
  'None', 'async', 'await',
]);

const PY_BUILTINS = new Set([
  'print', 'len', 'range', 'float', 'int', 'str', 'bool', 'list',
  'dict', 'tuple', 'set', 'abs', 'min', 'max', 'sum', 'enumerate',
  'zip', 'self', 'cls',
]);

const escapeHtml = (s) => s
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const span = (cls, text) =>
  `<span class="tok-${cls}">${escapeHtml(text)}</span>`;

/**
 * Highlight `code` as 'ts' or 'python'. Returns HTML for insertion
 * inside a <code> element. A trailing newline is preserved by the
 * caller when needed for editor-overlay alignment.
 */
export function highlightCode(code, lang) {
  const isPy = lang === 'python';
  const keywords = isPy ? PY_KEYWORDS : TS_KEYWORDS;
  let out = '';
  let i = 0;
  const n = code.length;
  // Previous significant token, for property/type context.
  let prev = '';

  while (i < n) {
    const rest = code.slice(i);
    let m;

    // Comments.
    if (isPy && rest[0] === '#') {
      m = /^#[^\n]*/.exec(rest);
      out += span('com', m[0]);
      i += m[0].length;
      continue;
    }
    if (!isPy && rest.startsWith('//')) {
      m = /^\/\/[^\n]*/.exec(rest);
      out += span('com', m[0]);
      i += m[0].length;
      continue;
    }
    if (!isPy && rest.startsWith('/*')) {
      const end = rest.indexOf('*/');
      const text = end === -1 ? rest : rest.slice(0, end + 2);
      out += span('com', text);
      i += text.length;
      continue;
    }

    // Strings (incl. Python triple-quoted and prefixes).
    m = (isPy
      ? /^[rbfuRBFU]{0,2}("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/
      : /^("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)/)
      .exec(rest);
    if (m) {
      out += span('str', m[0]);
      prev = 'str';
      i += m[0].length;
      continue;
    }

    // Decorators (Python) / annotations.
    if (isPy && rest[0] === '@' &&
        (m = /^@[A-Za-z_][\w.]*/.exec(rest))) {
      out += span('type', m[0]);
      prev = 'type';
      i += m[0].length;
      continue;
    }

    // Numbers.
    if ((m = /^\b(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\b/
      .exec(rest))) {
      out += span('num', m[0]);
      prev = 'num';
      i += m[0].length;
      continue;
    }

    // Identifiers / keywords / types / calls / properties.
    if ((m = /^[A-Za-z_$][\w$]*/.exec(rest))) {
      const word = m[0];
      const after = rest.slice(word.length);
      let cls = null;
      if (keywords.has(word)) {
        cls = 'kw';
      } else if (!isPy && TS_TYPES.has(word)) {
        cls = 'type';
      } else if (isPy && PY_BUILTINS.has(word)) {
        cls = 'fn';
      } else if (/^[A-Z]/.test(word)) {
        // Capitalised: class / type / constructor (PhysicsWorld).
        cls = 'type';
      } else if (prev === '.') {
        cls = /^\s*\(/.test(after) ? 'fn' : 'prop';
      } else if (/^\s*\(/.test(after)) {
        cls = 'fn';
      } else if (/^\s*:/.test(after) && prev !== '?') {
        // Object-literal key or annotated name.
        cls = 'prop';
      } else if (prev === ':') {
        cls = 'type';
      }
      out += cls ? span(cls, word) : escapeHtml(word);
      prev = word;
      i += word.length;
      continue;
    }

    // Whitespace verbatim (keeps editor overlay alignment exact).
    if ((m = /^\s+/.exec(rest))) {
      out += m[0];
      i += m[0].length;
      continue;
    }

    // Single punctuation character.
    out += span('punct', rest[0]);
    prev = rest[0];
    i += 1;
  }
  return out;
}
