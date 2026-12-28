#!/usr/bin/env node
/**
 * Zero-dependency CI Security & Clean-Template Hygiene Check
 * Verifies:
 *   1. public/index.html contains an empty EMBEDDED_CIPHERTEXT placeholder (no leaked personal vault)
 *   2. Sensitive local files (.env, payload.json, ciphertext.b64) are not tracked by Git
 *   3. No high-confidence plaintext secrets or private keys exist in Git-tracked files
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

console.log('=== RUNNING CI SECURITY & CLEAN-TEMPLATE CHECKS ===');

// 1. Verify public/index.html has an empty EMBEDDED_CIPHERTEXT placeholder
const publicHtmlPath = path.join(REPO_ROOT, 'public', 'index.html');
const publicHtml = fs.readFileSync(publicHtmlPath, 'utf8');
const embedMatch = publicHtml.match(/const\s+EMBEDDED_CIPHERTEXT\s*=\s*["']([^"']*)["'];/);
if (!embedMatch) {
  throw new Error('public/index.html is missing EMBEDDED_CIPHERTEXT declaration!');
}
if (embedMatch[1].length > 0) {
  throw new Error(`public/index.html has a non-empty EMBEDDED_CIPHERTEXT (${embedMatch[1].length} chars). Keep the public template clean!`);
}
console.log('✓ public/index.html EMBEDDED_CIPHERTEXT is empty (clean template verified).');

// 2. Verify forbidden sensitive files are not tracked in Git
const trackedFiles = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
  .split(/\r?\n/)
  .filter(Boolean);

const forbiddenExact = new Set(['.env', 'payload.json', 'my-payload.json', 'ciphertext.b64', 'recovery-vault.html']);
for (const rel of trackedFiles) {
  const base = path.basename(rel);
  if (forbiddenExact.has(base) || (base.startsWith('.env.') && base !== '.env.example')) {
    throw new Error(`Forbidden sensitive file is tracked in Git: ${rel}`);
  }
}
console.log(`✓ Checked ${trackedFiles.length} Git-tracked files: zero forbidden secret/payload files tracked.`);

// 3. Scan tracked text files for high-confidence leaked secrets
const secretPatterns = [
  { name: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'GitHub Personal Access Token', regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/ },
  { name: 'GitHub Fine-Grained Token', regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack Real Webhook', regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/ },
  { name: 'Discord Real Webhook', regex: /https:\/\/discord\.com\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{60,}/ }
];

const skipScanFiles = new Set(['tests/ci-security-check.js']);

for (const rel of trackedFiles) {
  if (skipScanFiles.has(rel)) continue;
  const abs = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
  const content = fs.readFileSync(abs, 'utf8');
  for (const { name, regex } of secretPatterns) {
    if (regex.test(content)) {
      throw new Error(`Potential leaked secret (${name}) detected in tracked file: ${rel}`);
    }
  }
}
console.log('✓ Secret scan passed across all Git-tracked files.');

// 4. Zero-dependency readability & formatting standard check (LF, no tabs, no trailing whitespace, EOF newline)
const styleCheckedExts = new Set(['.js', '.mjs', '.sh', '.html', '.json', '.yml', '.yaml']);
const styleExcluded = new Set(['tools/builder.html']);
const styleErrors = [];
for (const rel of trackedFiles) {
  if (styleExcluded.has(rel)) continue;
  const ext = path.extname(rel).toLowerCase();
  if (!styleCheckedExts.has(ext)) continue;
  const abs = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
  const content = fs.readFileSync(abs, 'utf8');
  if (content.includes('\r\n')) {
    styleErrors.push(`${rel}: contains CRLF line endings (expected LF)`);
  }
  if (content.length > 0 && !content.endsWith('\n')) {
    styleErrors.push(`${rel}: missing trailing newline at EOF`);
  }
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (/^\t/.test(lines[i])) {
      styleErrors.push(`${rel}:${i + 1}: leading tab indentation (expected 2 spaces)`);
      break;
    }
    if (/[ \t]+$/.test(lines[i])) {
      styleErrors.push(`${rel}:${i + 1}: trailing whitespace`);
      break;
    }
  }
}
if (styleErrors.length > 0) {
  throw new Error(`Readability/style check failed:\n  - ${styleErrors.join('\n  - ')}`);
}
console.log('✓ Formatting standard passed (LF, 2-space indent, no trailing whitespace, EOF newline).');
