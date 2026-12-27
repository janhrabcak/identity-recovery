#!/usr/bin/env node
/**
 * Cold-Start Identity Recovery Protocol - Offline Encryption Utility
 * Specification: SPEC.md
 *
 * Cryptography:
 *   - Cipher: AES-GCM-256 (12-byte IV)
 *   - KDF: PBKDF2 with SHA-256, 600,000 iterations, 16-byte random salt
 *   - Output format: Base64([16-byte salt][12-byte IV][ciphertext+tag])
 *   - Strict zero-dependency: uses built-in Node 18+ WebCrypto (crypto.subtle)
 */

import { subtle, getRandomValues } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SAMPLE_TEMPLATE_PATH = path.resolve(__dirname, '..', 'templates', 'sample-payload.json');

const PBKDF2_ITERATIONS = 600000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

/**
 * Escapes HTML attributes to prevent template injection.
 * @param {string} str
 * @returns {string}
 */
export function escapeHtmlAttr(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Validates standard FQDN hostname syntax (RFC 1123).
 * @param {string} d
 * @returns {boolean}
 */
export function isValidDomain(d) {
  if (!d || typeof d !== 'string' || d.length > 253) return false;
  return /^(?!:\/\/)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/.test(d.trim());
}

/**
 * Injects ciphertext, metadata, and optional recovery DNS domain into a recovery terminal HTML template.
 * Uses callback replacers to avoid String.prototype.replace '$' pattern corruption.
 * @param {string} templateHtml
 * @param {string} ciphertextB64
 * @param {object} [metadata]
 * @param {string|null} [domain]
 * @returns {string}
 */
export function injectIntoTemplate(templateHtml, ciphertextB64, metadata = {}, domain = null) {
  let html = templateHtml;
  const placeholderRegex = /const\s+EMBEDDED_CIPHERTEXT\s*=\s*["'][^"']*["'];/;
  if (!placeholderRegex.test(html)) {
    throw new Error('Template is missing "const EMBEDDED_CIPHERTEXT = ...;" placeholder.');
  }
  html = html.replace(placeholderRegex, () => `const EMBEDDED_CIPHERTEXT = "${ciphertextB64}";`);

  if (metadata && metadata.generatedAt) {
    const genMetaRegex = /<meta\s+name=["']vault-generated-at["']\s+content=["'][^"']*["']\s*\/?>/i;
    if (genMetaRegex.test(html)) {
      html = html.replace(
        genMetaRegex,
        () => `<meta name="vault-generated-at" content="${escapeHtmlAttr(metadata.generatedAt)}">`
      );
    }
  }

  if (metadata && metadata.staleAfterMonths !== undefined) {
    const staleMetaRegex = /<meta\s+name=["']vault-stale-after-months["']\s+content=["'][^"']*["']\s*\/?>/i;
    if (staleMetaRegex.test(html)) {
      html = html.replace(
        staleMetaRegex,
        () => `<meta name="vault-stale-after-months" content="${escapeHtmlAttr(metadata.staleAfterMonths)}">`
      );
    }
  }

  if (domain && typeof domain === 'string' && domain.trim().length > 0) {
    const domainMetaRegex = /<meta\s+name=["']recovery-dns-domain["']\s+content=["'][^"']*["']\s*\/?>/i;
    if (domainMetaRegex.test(html)) {
      html = html.replace(
        domainMetaRegex,
        () => `<meta name="recovery-dns-domain" content="${escapeHtmlAttr(domain.trim())}">`
      );
    }
  }

  return html;
}

/**
 * Normalizes a passphrase: trims whitespace, normalizes Unicode to NFKC, and collapses multiple spaces into a single space.
 * @param {string} passphrase 
 * @returns {string}
 */
export function normalizePassphrase(passphrase) {
  if (!passphrase || typeof passphrase !== 'string') return '';
  return passphrase.trim().normalize('NFKC').replace(/\s+/g, ' ');
}

/**
 * Evaluates the entropy and complexity of a Diceware passphrase.
 * Enforces >= 6 words (~77.5 bits entropy with 7,776-word EFF list),
 * >= 20 characters, >= 4 unique words, and min 2 chars per token.
 * @param {string} passphrase 
 * @returns {{ valid: boolean, reason?: string, wordCount: number, normalized?: string, strength?: 'valid'|'strong' }}
 */
export function evaluatePassphraseEntropy(passphrase) {
  if (!passphrase || typeof passphrase !== 'string' || passphrase.trim().length === 0) {
    return { valid: false, reason: 'Passphrase must be a non-empty string.', wordCount: 0 };
  }
  const normalized = normalizePassphrase(passphrase);
  const words = normalized.split(' ').filter(w => w.length > 0);

  if (words.length < 6) {
    return {
      valid: false,
      reason: `Insufficient words (${words.length}/6). A minimum 6-word Diceware phrase (~77.5 bits entropy) is required.`,
      wordCount: words.length
    };
  }

  if (normalized.length < 20) {
    return {
      valid: false,
      reason: `Passphrase too short (${normalized.length} chars). Minimum 20 characters required.`,
      wordCount: words.length
    };
  }

  const unique = new Set(words.map(w => w.toLowerCase()));
  if (unique.size < 4) {
    return {
      valid: false,
      reason: 'Too many repeated words. Use distinct Diceware words to maintain entropy.',
      wordCount: words.length
    };
  }

  if (words.some(w => w.length < 2)) {
    return {
      valid: false,
      reason: 'Passphrase contains single-letter words. Diceware words should each be at least 2 characters.',
      wordCount: words.length
    };
  }

  return {
    valid: true,
    normalized,
    wordCount: words.length,
    strength: words.length >= 6 ? 'strong' : 'valid'
  };
}

/**
 * Derives an AES-GCM-256 key from a passphrase and salt using PBKDF2-SHA-256.
 * Automatically normalizes passphrase whitespace and Unicode before derivation.
 * @param {string} passphrase 
 * @param {Uint8Array} salt 
 * @param {string[]} usages - e.g. ['encrypt'] or ['decrypt']
 * @returns {Promise<CryptoKey>}
 */
async function deriveKey(passphrase, salt, usages) {
  const enc = new TextEncoder();
  const normalized = normalizePassphrase(passphrase);
  const passphraseBytes = enc.encode(normalized);

  try {
    const keyMaterial = await subtle.importKey(
      'raw',
      passphraseBytes,
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );

    return await subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: salt,
        iterations: PBKDF2_ITERATIONS,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      usages
    );
  } finally {
    passphraseBytes.fill(0);
  }
}

/**
 * Encrypts a payload string/object with a passphrase.
 * @param {string|object} payload - JSON string or object matching SPEC schema
 * @param {string} passphrase - Diceware passphrase
 * @param {object} [options] - Optional settings
 * @param {boolean} [options.allowLowEntropy=false] - Bypass entropy validation
 * @returns {Promise<string>} Base64 encoded [salt (16b)][iv (12b)][ciphertext+tag]
 */
export async function encryptPayload(payload, passphrase, options = {}) {
  const allowLowEntropy = options.allowLowEntropy === true;
  const entropy = evaluatePassphraseEntropy(passphrase);
  if (!entropy.valid && !allowLowEntropy) {
    throw new Error(`Passphrase validation failed: ${entropy.reason}`);
  }

  let jsonString;
  if (payload !== null && typeof payload === 'object') {
    jsonString = JSON.stringify(payload, null, 2);
  } else if (typeof payload === 'string') {
    // Validate JSON format
    const parsed = JSON.parse(payload);
    if (parsed === null || typeof parsed !== 'object') {
      throw new Error('Payload JSON must represent an object.');
    }
    jsonString = payload;
  } else {
    throw new Error('Payload must be a non-null JSON string or object.');
  }

  const salt = getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt, ['encrypt']);

  const enc = new TextEncoder();
  const plaintextBytes = enc.encode(jsonString);

  const ciphertextBuffer = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintextBytes
  );

  // Zero-fill plaintext buffer from memory
  plaintextBytes.fill(0);

  const ciphertextBytes = new Uint8Array(ciphertextBuffer);
  const combined = new Uint8Array(SALT_BYTES + IV_BYTES + ciphertextBytes.byteLength);
  combined.set(salt, 0);
  combined.set(iv, SALT_BYTES);
  combined.set(ciphertextBytes, SALT_BYTES + IV_BYTES);

  return Buffer.from(combined).toString('base64');
}

/**
 * Decrypts a base64 ciphertext using the passphrase.
 * @param {string} base64Ciphertext 
 * @param {string} passphrase 
 * @returns {Promise<object>} Parsed payload object
 */
export async function decryptPayload(base64Ciphertext, passphrase) {
  if (!passphrase || typeof passphrase !== 'string' || passphrase.trim().length === 0) {
    throw new Error('Passphrase must be a non-empty string.');
  }

  const cleanB64 = base64Ciphertext.trim();
  const combined = Buffer.from(cleanB64, 'base64');

  if (combined.byteLength < SALT_BYTES + IV_BYTES + 16) {
    throw new Error('Ciphertext payload is too short or malformed.');
  }

  const salt = combined.subarray(0, SALT_BYTES);
  const iv = combined.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const ciphertext = combined.subarray(SALT_BYTES + IV_BYTES);

  const key = await deriveKey(passphrase, salt, ['decrypt']);

  try {
    const decryptedBuffer = await subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ciphertext
    );
    const dec = new TextDecoder();
    return JSON.parse(dec.decode(decryptedBuffer));
  } catch (err) {
    throw new Error('Decryption failed. Incorrect passphrase or corrupted payload.');
  }
}

/**
 * Creates a sample payload object matching SPEC.md using templates/sample-payload.json as single source of truth.
 */
export function createSamplePayload(isFresh = true) {
  const now = new Date();
  const offsetDays = isFresh ? 5 : 210;
  const generatedAt = new Date(now.getTime() - offsetDays * 24 * 60 * 60 * 1000).toISOString();

  const template = JSON.parse(fs.readFileSync(SAMPLE_TEMPLATE_PATH, 'utf8'));
  template.metadata = template.metadata || {};
  template.metadata.generatedAt = generatedAt;
  if (template.metadata.staleAfterMonths === undefined) {
    template.metadata.staleAfterMonths = 6;
  }
  return template;
}

/**
 * Prompts user on CLI with safe masked TTY handling (no plaintext echo, restores raw mode).
 */
export function promptUser(query, hideInput = false, streams = {}) {
  const stdin = streams.input || process.stdin;
  const stdout = streams.output || process.stdout;
  return new Promise((resolve) => {
    if (!hideInput || !stdin.isTTY) {
      const rl = readline.createInterface({
        input: stdin,
        output: stdout,
        terminal: !hideInput && Boolean(stdin.isTTY)
      });
      rl.question(hideInput ? '' : query, (ans) => {
        rl.close();
        resolve(ans);
      });
      return;
    }

    // Masked TTY input without attaching readline to stdout (prevents plaintext echo)
    stdout.write(query);
    let input = '';
    const wasRaw = Boolean(stdin.isRaw);

    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(wasRaw);
      }
      if (typeof stdin.pause === 'function') {
        stdin.pause();
      }
    };

    const onData = (data) => {
      const str = data.toString('utf8');
      for (const char of str) {
        if (char === '\n' || char === '\r' || char === '\u0004') {
          cleanup();
          stdout.write('\n');
          resolve(input);
          return;
        } else if (char === '\u0003') {
          cleanup();
          stdout.write('\n');
          process.exit(130);
        } else if (char === '\u007f' || char === '\b') {
          if (input.length > 0) {
            input = Array.from(input).slice(0, -1).join('');
            stdout.write('\b \b');
          }
        } else if (char >= ' ' || char === '\t') {
          input += char;
          stdout.write('*');
        }
      }
    };

    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

function printUsage() {
  console.log(`
Cold-Start Identity Recovery Protocol - Encryption CLI

Usage:
  node encrypt.js [options]

Options:
  -i, --input <file>         Path to JSON payload file to encrypt
  -p, --passphrase <phrase>  Diceware passphrase (prompted securely if omitted)
                             Prefer ENCRYPT_PASSPHRASE env var to avoid process list exposure
  -o, --output <file>        Output file for base64 ciphertext (prints to stdout if omitted)
  -d, --domain <domain>      Recovery DNS domain name (embeds into recovery-dns-domain meta tag)
  --allow-low-entropy        Allow passphrases that do not meet 6-word Diceware entropy rules
  --embed-html <file>        Inject encrypted base64 payload into specified index.html
  --sample [fresh|stale]     Generate a sample payload.json in current directory
  --decrypt <base64>         Decrypt and display a ciphertext payload
  -h, --help                 Show this help screen

Examples:
  node encrypt.js --sample fresh
  node encrypt.js -i sample-payload.json -p "correct horse battery staple zebra guitar"
  node encrypt.js -i sample-payload.json --embed-html index.html
`);
}

function getFlagValue(args, flags, { optional = false } = {}) {
  const idx = args.findIndex(a => flags.includes(a));
  if (idx === -1) return { present: false, value: null };
  const next = args[idx + 1];
  if (next === undefined || next.startsWith('-')) {
    if (optional) return { present: true, value: null };
    throw new Error(`Missing required value for ${args[idx]}`);
  }
  return { present: true, value: next };
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('-h') || args.includes('--help')) {
    printUsage();
    return;
  }

  const allowLowEntropy = args.includes('--allow-low-entropy');

  // Handle sample generation
  const sampleFlag = getFlagValue(args, ['--sample'], { optional: true });
  if (sampleFlag.present) {
    const type = sampleFlag.value === 'stale' ? 'stale' : 'fresh';
    const sample = createSamplePayload(type === 'fresh');
    const targetDir = fs.existsSync(path.resolve(process.cwd(), 'templates'))
      ? path.resolve(process.cwd(), 'templates')
      : process.cwd();
    const outPath = path.resolve(targetDir, 'sample-payload.json');
    fs.writeFileSync(outPath, JSON.stringify(sample, null, 2), 'utf8');
    console.log(`✓ Sample payload (${type}) written to: ${outPath}`);
    return;
  }

  // Handle Decryption check
  const decryptFlag = getFlagValue(args, ['--decrypt']);
  if (decryptFlag.present) {
    const b64 = decryptFlag.value;
    const passFlag = getFlagValue(args, ['-p', '--passphrase']);
    let pass = process.env.ENCRYPT_PASSPHRASE || passFlag.value;
    if (passFlag.present && !process.env.ENCRYPT_PASSPHRASE) {
      console.warn('Warning: Passphrase passed via CLI argument is visible in process list. Consider using ENCRYPT_PASSPHRASE env var.');
    }
    if (!pass) {
      pass = await promptUser('Enter passphrase: ', true);
    }
    try {
      const decrypted = await decryptPayload(b64, pass);
      console.log('\n✓ Decryption successful:\n', JSON.stringify(decrypted, null, 2));
    } catch (err) {
      console.error(`\n✗ ${err.message}`);
      process.exit(1);
    }
    return;
  }

  // Handle Encryption
  const inputFlag = getFlagValue(args, ['-i', '--input']);
  let inputPath = inputFlag.value;

  let payloadContent = null;
  if (inputPath) {
    if (!fs.existsSync(inputPath)) {
      console.error(`Error: File not found: ${inputPath}`);
      process.exit(1);
    }
    payloadContent = fs.readFileSync(inputPath, 'utf8');
  } else if (!process.stdin.isTTY) {
    // Read from pipe / stdin
    payloadContent = fs.readFileSync(0, 'utf-8');
  } else {
    // If no input file specified, check if payload.json or templates/sample-payload.json exists
    if (fs.existsSync(path.resolve(process.cwd(), 'payload.json'))) {
      inputPath = path.resolve(process.cwd(), 'payload.json');
      payloadContent = fs.readFileSync(inputPath, 'utf8');
      console.log(`Using existing payload file: ${inputPath}`);
    } else if (fs.existsSync(path.resolve(process.cwd(), 'templates/sample-payload.json'))) {
      inputPath = path.resolve(process.cwd(), 'templates/sample-payload.json');
      payloadContent = fs.readFileSync(inputPath, 'utf8');
      console.log(`Using existing template file: ${inputPath}`);
    } else {
      console.log('No input file provided. Creating fresh sample payload...');
      payloadContent = JSON.stringify(createSamplePayload(true), null, 2);
    }
  }

  // Validate JSON schema
  let parsedPayload;
  try {
    parsedPayload = JSON.parse(payloadContent);
  } catch (e) {
    console.error('Error: Payload is not valid JSON:', e.message);
    process.exit(1);
  }

  if (parsedPayload === null || typeof parsedPayload !== 'object') {
    console.error('Error: Payload JSON must be an object.');
    process.exit(1);
  }

  // Validate recommended fields
  if (!parsedPayload.items && (!parsedPayload.onePassword || !parsedPayload.googleBackupCodes)) {
    console.warn('Warning: Payload missing recommended fields (items or legacy onePassword/googleBackupCodes).');
  }

  // Passphrase: prefer env var (avoids exposure in process list), then -p flag, then interactive prompt
  const passFlag = getFlagValue(args, ['-p', '--passphrase']);
  let pass = process.env.ENCRYPT_PASSPHRASE || passFlag.value;
  if (pass && passFlag.present && !process.env.ENCRYPT_PASSPHRASE) {
    console.warn('Warning: Passphrase passed via CLI argument is visible in process list. Consider using ENCRYPT_PASSPHRASE env var.');
  }
  if (!pass) {
    while (true) {
      pass = await promptUser('Enter 6-word Diceware passphrase: ', true);
      if (!pass || pass.trim().length === 0) {
        console.error('Error: Passphrase cannot be empty.');
        continue;
      }
      const entropy = evaluatePassphraseEntropy(pass);
      if (!entropy.valid && !allowLowEntropy) {
        console.error(`\n✗ Entropy warning: ${entropy.reason}`);
        console.error('Please enter a valid 6-word Diceware passphrase (~77.5 bits entropy).\n');
        continue;
      }
      break;
    }
  } else {
    const entropy = evaluatePassphraseEntropy(pass);
    if (!entropy.valid && !allowLowEntropy) {
      console.error(`\n✗ Error: ${entropy.reason}`);
      console.error('To override entropy validation, pass --allow-low-entropy.');
      process.exit(1);
    }
  }

  console.log(`Deriving key (PBKDF2 SHA-256, ${PBKDF2_ITERATIONS.toLocaleString()} iterations) and encrypting AES-GCM-256...`);
  const t0 = Date.now();
  const ciphertextB64 = await encryptPayload(parsedPayload, pass, { allowLowEntropy });
  const duration = Date.now() - t0;
  console.log(`✓ Encryption complete in ${duration}ms (${ciphertextB64.length} base64 chars).`);

  // Handle Embed into HTML
  const embedFlag = getFlagValue(args, ['--embed-html'], { optional: true });
  if (embedFlag.present) {
    let targetHtml = embedFlag.value;
    if (!targetHtml) {
      targetHtml = fs.existsSync(path.resolve(process.cwd(), 'public/index.html'))
        ? 'public/index.html'
        : 'index.html';
    }
    const htmlPath = path.resolve(process.cwd(), targetHtml);
    if (!fs.existsSync(htmlPath)) {
      console.error(`Error: Target HTML file not found: ${htmlPath}`);
      process.exit(1);
    }
    const domainFlag = getFlagValue(args, ['-d', '--domain']);
    const targetDomain = domainFlag.value || process.env.RECOVERY_DOMAIN || null;
    const htmlContent = fs.readFileSync(htmlPath, 'utf8');
    const updatedHtml = injectIntoTemplate(htmlContent, ciphertextB64, parsedPayload.metadata, targetDomain);
    fs.writeFileSync(htmlPath, updatedHtml, 'utf8');
    console.log(`✓ Injected encrypted payload and metadata into ${htmlPath}`);
  }

  // Handle file output
  const outFlag = getFlagValue(args, ['-o', '--output']);
  if (outFlag.present) {
    const outPath = path.resolve(process.cwd(), outFlag.value);
    fs.writeFileSync(outPath, ciphertextB64, 'utf8');
    console.log(`✓ Base64 ciphertext written to: ${outPath}`);
  } else if (!embedFlag.present) {
    console.log('\n--- BASE64 ENCRYPTED PAYLOAD ---');
    console.log(ciphertextB64);
    console.log('--------------------------------\n');
  }
}

function isDirectRun(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

// Only run CLI when invoked directly
if (isDirectRun(import.meta.url)) {
  main().catch((err) => {
    console.error('Fatal error:', err.message || err);
    process.exit(1);
  });
}
