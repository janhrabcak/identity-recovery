#!/usr/bin/env node
/**
 * Builder Compiler for Cold-Start Identity Recovery Protocol
 * 1. Syncs scripts/shared-runtime.js into public/index.html (single source of truth).
 * 2. Safely strips comments/indentation from an in-memory copy of public/index.html
 *    before Base64 embedding (keeping source public/index.html readable).
 * 3. Compiles templates/builder.template.html + compact EFF Diceware wordlist +
 *    shared runtime + embedded template into standalone tools/builder.html.
 * 4. Syntax-verifies all compiled inline scripts with node:vm before writing.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DICEWARE_WORDS } from './diceware-words.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const sharedRuntimePath = path.join(REPO_ROOT, 'scripts', 'shared-runtime.js');
const indexTemplatePath = path.join(REPO_ROOT, 'public', 'index.html');
const builderTemplatePath = path.join(REPO_ROOT, 'templates', 'builder.template.html');

for (const [label, filePath] of [
  ['scripts/shared-runtime.js', sharedRuntimePath],
  ['public/index.html', indexTemplatePath],
  ['templates/builder.template.html', builderTemplatePath]
]) {
  if (!fs.existsSync(filePath)) {
    console.error(`Error: ${label} not found at ${filePath}`);
    process.exit(1);
  }
}

/**
 * Strips ESM `export ` keywords from scripts/shared-runtime.js for inline browser execution.
 */
function buildInlineSharedRuntime(source) {
  return source
    .replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b)/gm, '')
    .trim();
}

/**
 * Lexer-aware comment & indentation stripper for JavaScript blocks.
 * Preserves string literals, template literals, and regex literals verbatim while
 * removing // line comments, /* block comments *\/, blank lines, and leading spaces.
 */
function compactJs(code) {
  let out = '';
  let i = 0;
  const len = code.length;
  let state = 'code'; // code | sq | dq | tpl | line | block | regex
  let regexClass = false;
  let lastNonWs = '';

  const canStartRegex = (ch) =>
    ch === '' || '(=,:[!&|?{};\n+-*~%^<>'.includes(ch);

  while (i < len) {
    const ch = code[i];
    const next = i + 1 < len ? code[i + 1] : '';

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = 'sq';
        out += ch;
        lastNonWs = ch;
        i++;
        continue;
      }
      if (ch === '"') {
        state = 'dq';
        out += ch;
        lastNonWs = ch;
        i++;
        continue;
      }
      if (ch === '`') {
        state = 'tpl';
        out += ch;
        lastNonWs = ch;
        i++;
        continue;
      }
      if (ch === '/' && canStartRegex(lastNonWs)) {
        state = 'regex';
        regexClass = false;
        out += ch;
        lastNonWs = ch;
        i++;
        continue;
      }
      out += ch;
      if (!/\s/.test(ch)) lastNonWs = ch;
      i++;
    } else if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i++;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += ' ';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i++;
      }
    } else if (state === 'sq') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += code[i + 1];
        i += 2;
      } else {
        if (ch === "'") state = 'code';
        i++;
      }
    } else if (state === 'dq') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += code[i + 1];
        i += 2;
      } else {
        if (ch === '"') state = 'code';
        i++;
      }
    } else if (state === 'tpl') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += code[i + 1];
        i += 2;
      } else {
        if (ch === '`') state = 'code';
        i++;
      }
    } else if (state === 'regex') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += code[i + 1];
        i += 2;
      } else {
        if (ch === '[') regexClass = true;
        else if (ch === ']') regexClass = false;
        else if (ch === '/' && !regexClass) state = 'code';
        i++;
      }
    }
  }

  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Safely compacts CSS blocks (strips /* comments *\/ and extra whitespace).
 */
function compactCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/**
 * Compacts an HTML document (style, script, and markup comments/indentation) for smaller
 * Base64 embedding while keeping all placeholders and script semantics identical.
 */
function compactEmbeddedHtml(html) {
  let result = html.replace(/<style>([\s\S]*?)<\/style>/gi, (_, css) => `<style>${compactCss(css)}</style>`);
  result = result.replace(/<script>([\s\S]*?)<\/script>/gi, (_, js) => {
    const minJs = compactJs(js);
    // Verify compacted JS parses cleanly before embedding
    new vm.Script(minJs);
    return `<script>${minJs}</script>`;
  });
  result = result
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s+/gm, '')
    .replace(/\n{2,}/g, '\n');
  return result;
}

// 1. Sync shared runtime into public/index.html
const sharedRuntimeRaw = fs.readFileSync(sharedRuntimePath, 'utf8');
const inlineSharedRuntime = buildInlineSharedRuntime(sharedRuntimeRaw);
const indentedRuntime = inlineSharedRuntime
  .split('\n')
  .map((line) => (line.length > 0 ? '    ' + line : ''))
  .join('\n');

const currentIndexHtml = fs.readFileSync(indexTemplatePath, 'utf8');
const syncRegex = /(\/\/\s*__SHARED_RUNTIME_START__\r?\n)[\s\S]*?(\r?\n[ \t]*\/\/\s*__SHARED_RUNTIME_END__)/;
if (!syncRegex.test(currentIndexHtml)) {
  console.error('Error: public/index.html is missing __SHARED_RUNTIME_START__ / __SHARED_RUNTIME_END__ markers.');
  process.exit(1);
}
const syncedIndexHtml = currentIndexHtml.replace(
  syncRegex,
  (_, startMarker, endMarker) => `${startMarker}${indentedRuntime}${endMarker}`
);
if (syncedIndexHtml !== currentIndexHtml) {
  fs.writeFileSync(indexTemplatePath, syncedIndexHtml, 'utf8');
}

// Verify all inline scripts in synced public/index.html parse cleanly
for (const m of syncedIndexHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)) {
  new vm.Script(m[1]);
}

// 2. Compact embedded copy of public/index.html for Base64 inclusion in tools/builder.html
const compactedIndexHtml = compactEmbeddedHtml(syncedIndexHtml);
if (!/const\s+EMBEDDED_CIPHERTEXT\s*=\s*["']["'];/.test(compactedIndexHtml)) {
  console.error('Error: Compacted embedded template lost empty EMBEDDED_CIPHERTEXT placeholder.');
  process.exit(1);
}
const indexB64 = Buffer.from(compactedIndexHtml, 'utf8').toString('base64');

// 3. Compile templates/builder.template.html -> tools/builder.html
const builderTemplate = fs.readFileSync(builderTemplatePath, 'utf8');
if (!builderTemplate.includes('__DEFAULT_INDEX_TEMPLATE_B64__') ||
    !builderTemplate.includes('__DICEWARE_WORDS__') ||
    !builderTemplate.includes('// __SHARED_RUNTIME__')) {
  console.error('Error: templates/builder.template.html is missing required build placeholders.');
  process.exit(1);
}

// Compact Diceware list representation: single space-separated string split at runtime (~16 KB smaller)
const compactDicewareExpr = `${JSON.stringify(DICEWARE_WORDS.join(' '))}.split(' ')`;

// Use callback replacers so '$' sequences in embedded payloads cannot trigger pattern substitution
const compiledHtml = builderTemplate
  .replace('__DEFAULT_INDEX_TEMPLATE_B64__', () => indexB64)
  .replace('__DICEWARE_WORDS__', () => compactDicewareExpr)
  .replace('// __SHARED_RUNTIME__', () => inlineSharedRuntime);

// Verify all inline scripts in compiled tools/builder.html parse cleanly
for (const m of compiledHtml.matchAll(/<script>([\s\S]*?)<\/script>/gi)) {
  new vm.Script(m[1]);
}

const toolsDir = path.join(REPO_ROOT, 'tools');
fs.mkdirSync(toolsDir, { recursive: true });

const outputPath = path.join(toolsDir, 'builder.html');
fs.writeFileSync(outputPath, compiledHtml, 'utf8');
const rawIdxKb = (Buffer.byteLength(syncedIndexHtml, 'utf8') / 1024).toFixed(1);
const minIdxKb = (Buffer.byteLength(compactedIndexHtml, 'utf8') / 1024).toFixed(1);
console.log(`✓ Synced shared runtime -> public/index.html (${rawIdxKb} KB raw, ${minIdxKb} KB embedded)`);
console.log(`✓ Generated tools/builder.html (${(fs.statSync(outputPath).size / 1024).toFixed(1)} KB)`);
