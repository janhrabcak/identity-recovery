#!/usr/bin/env node
/**
 * Builder Compiler for Cold-Start Identity Recovery Protocol
 * Compiles templates/builder.template.html + public/index.html + EFF Diceware wordlist
 * into standalone zero-dependency tools/builder.html.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DICEWARE_WORDS } from './diceware-words.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const indexTemplatePath = path.join(REPO_ROOT, 'public', 'index.html');
const builderTemplatePath = path.join(REPO_ROOT, 'templates', 'builder.template.html');

if (!fs.existsSync(indexTemplatePath)) {
  console.error(`Error: public/index.html not found at ${indexTemplatePath}`);
  process.exit(1);
}
if (!fs.existsSync(builderTemplatePath)) {
  console.error(`Error: templates/builder.template.html not found at ${builderTemplatePath}`);
  process.exit(1);
}

const indexRaw = fs.readFileSync(indexTemplatePath, 'utf8');
const indexB64 = Buffer.from(indexRaw, 'utf8').toString('base64');
const builderTemplate = fs.readFileSync(builderTemplatePath, 'utf8');

if (!builderTemplate.includes('__DEFAULT_INDEX_TEMPLATE_B64__') ||
    !builderTemplate.includes('__DICEWARE_WORDS__')) {
  console.error('Error: templates/builder.template.html is missing required build placeholders.');
  process.exit(1);
}

// Use callback replacers so '$' sequences in embedded payloads cannot trigger pattern substitution
const compiledHtml = builderTemplate
  .replace('__DEFAULT_INDEX_TEMPLATE_B64__', () => indexB64)
  .replace('__DICEWARE_WORDS__', () => JSON.stringify(DICEWARE_WORDS));

const toolsDir = path.join(REPO_ROOT, 'tools');
fs.mkdirSync(toolsDir, { recursive: true });

const outputPath = path.join(toolsDir, 'builder.html');
fs.writeFileSync(outputPath, compiledHtml, 'utf8');
console.log(`✓ Generated tools/builder.html (${(fs.statSync(outputPath).size / 1024).toFixed(1)} KB)`);
