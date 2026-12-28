import { encryptPayload, decryptPayload, createSamplePayload, normalizePassphrase, evaluatePassphraseEntropy, promptUser, injectIntoTemplate } from '../scripts/encrypt.js';
import { generateDiceware as cliGenerateDiceware } from '../scripts/cli.js';
import { EventEmitter } from 'node:events';
import { webcrypto } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(REPO_ROOT, 'public', 'index.html');

/**
 * Loads public/index.html inline scripts inside an isolated Node vm DOM context.
 * Allows testing actual terminal runtime functions (TOTP, DoH, staleness, rendering).
 */
function createTerminalSandbox(htmlContent, { fetchImpl } = {}) {
  const scriptMatches = [...htmlContent.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptMatches.map(m => m[1]).join('\n');
  const domElements = new Map();
  const windowListeners = new Map();
  const docListeners = new Map();
  const clipboardWrites = [];
  const alerts = [];

  function createMockEl(tag = 'div') {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      value: '',
      type: 'text',
      style: {},
      dataset: {},
      children: [],
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() { return false; }
      },
      appendChild(child) {
        this.children.push(child);
        if (child && child.id) domElements.set(child.id, child);
        return child;
      },
      prepend(child) {
        this.children.unshift(child);
        return child;
      },
      removeChild() {},
      remove() {},
      addEventListener() {},
      querySelector() { return createMockEl(); },
      querySelectorAll(sel) {
        if (sel && /^\.[a-zA-Z0-9_-]+$/.test(sel)) {
          const cls = sel.slice(1);
          return this.children.filter(c => (c.className || '').split(/\s+/).includes(cls));
        }
        return [];
      },
      getAttribute() { return ''; },
      setAttribute() {},
      getContext() { return { clearRect() {}, fillRect() {} }; },
      getBoundingClientRect() { return {}; },
      scrollIntoView() {},
      focus() {},
      click() {},
      select() {}
    };
    let _innerHTML = '';
    Object.defineProperty(el, 'innerHTML', {
      get() { return _innerHTML; },
      set(val) {
        _innerHTML = String(val);
        if (_innerHTML === '') this.children = [];
        const idMatches = [..._innerHTML.matchAll(/id=["']([^"']+)["']/g)];
        for (const m of idMatches) {
          if (!domElements.has(m[1])) domElements.set(m[1], createMockEl('span'));
        }
      }
    });
    return el;
  }

  const sandboxDocument = {
    createElement(tag) { return createMockEl(tag); },
    getElementById(id) {
      if (!domElements.has(id)) domElements.set(id, createMockEl('div'));
      return domElements.get(id);
    },
    querySelector(sel) {
      if (sel === 'meta[name="recovery-dns-domain"]') {
        const meta = createMockEl('meta');
        meta.content = 'recovery.yourdomain.com';
        return meta;
      }
      return createMockEl('meta');
    },
    querySelectorAll() { return []; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    hasFocus() { return true; },
    body: createMockEl('body')
  };

  const sandboxSession = new Map();
  const createdBlobs = [];
  class MockBlob {
    constructor(parts, opts = {}) {
      this.parts = parts;
      this.type = opts.type || '';
      createdBlobs.push(this);
    }
  }
  const sandboxContext = vm.createContext({
    window: {
      crypto: webcrypto,
      location: { search: '', href: 'http://localhost/' },
      scrollTo() {},
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
      URL: { createObjectURL() { return 'blob:mock'; }, revokeObjectURL() {} }
    },
    document: sandboxDocument,
    sessionStorage: {
      getItem(k) { return sandboxSession.get(k) || null; },
      setItem(k, v) { sandboxSession.set(k, String(v)); },
      removeItem(k) { sandboxSession.delete(k); },
      key(i) { return Array.from(sandboxSession.keys())[i] || null; },
      get length() { return sandboxSession.size; }
    },
    navigator: {
      clipboard: {
        writeText: async (text) => { clipboardWrites.push(text); }
      }
    },
    fetch: fetchImpl || (async () => { throw new Error('Unexpected fetch'); }),
    AbortController,
    Blob: MockBlob,
    encodeURIComponent,
    URLSearchParams,
    URL: Object.assign(URL, { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} }),
    TextEncoder,
    TextDecoder,
    CompressionStream,
    DecompressionStream,
    Uint8Array,
    Uint32Array,
    ArrayBuffer,
    DataView,
    Set,
    Map,
    Date,
    Math,
    JSON,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    Error,
    RangeError,
    Promise,
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    confirm: () => true,
    alert: (msg) => { alerts.push(String(msg)); },
    console
  });
  sandboxContext.window.window = sandboxContext.window;
  sandboxContext.window.document = sandboxDocument;

  vm.runInContext(mainScript, sandboxContext);
  return { sandboxContext, sandboxDocument, sandboxSession, windowListeners, docListeners, clipboardWrites, alerts, createdBlobs };
}

async function runTests() {
  console.log('=== RUNNING TEST SUITE ===');

  const passphrase = 'correct horse battery staple zebra guitar';

  // Test 1: Fresh payload encryption & decryption (v2 deflate-raw compression + v1 backward compatibility)
  console.log('\n[Test 1] Encrypt & Decrypt Fresh Payload (v2 Compression + v1 Legacy Compatibility)');
  const freshPayload = createSamplePayload(true);
  const freshB64 = await encryptPayload(freshPayload, passphrase);
  const legacyV1B64 = await encryptPayload(freshPayload, passphrase, { compress: false });
  console.log(`Ciphertext base64 length: ${freshB64.length} (v2 deflated) vs ${legacyV1B64.length} (v1 raw)`);
  if (freshB64.length >= legacyV1B64.length * 0.65) {
    throw new Error(`Test 1 Failed: Expected deflate-raw compression to shrink ciphertext by >35% (v2=${freshB64.length}, v1=${legacyV1B64.length})`);
  }

  const decryptedFresh = await decryptPayload(freshB64, passphrase);
  const decryptedLegacyV1 = await decryptPayload(legacyV1B64, passphrase);
  if (decryptedFresh.metadata.canaryCode === '12345678' &&
      decryptedFresh.onePassword.email === 'user@example.com' &&
      decryptedFresh.googleBackupCodes.length === 10 &&
      decryptedFresh.items.length === 6 &&
      decryptedLegacyV1.metadata.canaryCode === '12345678' &&
      decryptedLegacyV1.items.length === 6) {
    console.log('✓ Test 1 Passed: Both v2 compressed and v1 legacy uncompressed payloads round-tripped cleanly.');
  } else {
    throw new Error('Test 1 Failed: Decrypted payload does not match canonical sample-payload.json.');
  }

  // Verify null payload is rejected (typeof null === 'object' guard)
  let nullPayloadRejected = false;
  try {
    await encryptPayload(null, passphrase);
  } catch (err) {
    if (err.message.includes('non-null')) nullPayloadRejected = true;
  }
  if (!nullPayloadRejected) {
    throw new Error('Test 1 Failed: encryptPayload(null, ...) should be rejected!');
  }

  // Test 2: Incorrect Passphrase rejection (non-tautological)
  console.log('\n[Test 2] Incorrect Passphrase Rejection');
  let wrongPassRejected = false;
  try {
    await decryptPayload(freshB64, 'wrong passphrase phrase phrase phrase phrase');
  } catch (err) {
    if (err.message.includes('Decryption failed')) {
      wrongPassRejected = true;
      console.log('✓ Test 2 Passed: Wrong passphrase correctly rejected:', err.message);
    } else {
      throw err;
    }
  }
  if (!wrongPassRejected) {
    throw new Error('Test 2 Failed: Decryption should have failed with wrong passphrase!');
  }

  // Test 3: Corrupted Ciphertext rejection (non-tautological)
  console.log('\n[Test 3] Corrupted Ciphertext Rejection');
  let corruptedRejected = false;
  try {
    const corruptedB64 = freshB64.substring(0, 20) + 'AAAA' + freshB64.substring(24);
    await decryptPayload(corruptedB64, passphrase);
  } catch (err) {
    if (err.message.includes('Decryption failed') || err.message.includes('malformed')) {
      corruptedRejected = true;
      console.log('✓ Test 3 Passed: Corrupted ciphertext correctly rejected:', err.message);
    } else {
      throw err;
    }
  }
  if (!corruptedRejected) {
    throw new Error('Test 3 Failed: Decryption should have failed with corrupted ciphertext!');
  }

  // Test 4: Staleness Banner Calculation Verification (executing real public/index.html renderStalenessBanner)
  console.log('\n[Test 4] Staleness Banner Calculation Verification (Real Terminal Code)');
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const { sandboxContext: bannerCtx, sandboxDocument: bannerDoc } = createTerminalSandbox(html);

  const now = new Date();
  const fiveDaysAgo = new Date(now.getTime() - 5 * 24 * 3600 * 1000).toISOString();
  const fiveMonthsAgo = new Date(now.getTime() - 155 * 24 * 3600 * 1000).toISOString();
  const sevenMonthsAgo = new Date(now.getTime() - 210 * 24 * 3600 * 1000).toISOString();

  bannerCtx.renderStalenessBanner({ generatedAt: fiveDaysAgo, staleAfterMonths: 6, canaryCode: '12345678' });
  const badgeFresh = bannerDoc.getElementById('banner-badge').textContent;

  bannerCtx.renderStalenessBanner({ generatedAt: fiveMonthsAgo, staleAfterMonths: 6, canaryCode: '12345678' });
  const badgeExpiring = bannerDoc.getElementById('banner-badge').textContent;

  bannerCtx.renderStalenessBanner({ generatedAt: sevenMonthsAgo, staleAfterMonths: 6, canaryCode: '12345678' });
  const badgeStale = bannerDoc.getElementById('banner-badge').textContent;

  // Invalid date must NOT throw RangeError (would lock user out of a validly decrypted vault)
  bannerCtx.renderStalenessBanner({ generatedAt: 'not-a-valid-date', staleAfterMonths: 6, canaryCode: '12345678' });
  const badgeInvalid = bannerDoc.getElementById('banner-badge').textContent;
  const headlineInvalid = bannerDoc.getElementById('banner-headline').textContent;

  if (badgeFresh === 'FRESH' &&
      badgeExpiring === 'EXPIRING SOON' &&
      badgeStale === 'STALE / EXPIRED' &&
      badgeInvalid === 'Unknown Age' &&
      headlineInvalid.includes('Invalid')) {
    console.log('✓ Test 4 Passed: Real renderStalenessBanner handles FRESH, EXPIRING SOON, STALE, and invalid dates safely.');
  } else {
    throw new Error(`Test 4 Failed: Got badges ${badgeFresh}/${badgeExpiring}/${badgeStale}/${badgeInvalid} (${headlineInvalid})`);
  }

  // Test 5: Verify public/index.html contains zero external dependencies
  console.log('\n[Test 5] Zero-Dependency and Security Check in public/index.html');
  if (!fs.existsSync(HTML_PATH)) {
    throw new Error(`Test 5 Failed: index.html not found at ${HTML_PATH}`);
  }

  if (/<script\s+src=/i.test(html)) {
    throw new Error('Test 5 Failed: index.html has external <script src=...>!');
  }
  if (/<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["'](http|\/\/)/i.test(html)) {
    throw new Error('Test 5 Failed: index.html has external stylesheet!');
  }
  if (!html.includes('Content-Security-Policy')) {
    throw new Error('Test 5 Failed: index.html missing Content-Security-Policy!');
  }
  if (/http-equiv="Content-Security-Policy"[^>]*frame-ancestors/i.test(html)) {
    throw new Error('Test 5 Failed: public/index.html <meta> CSP must not include frame-ancestors (HTTP headers only)!');
  }
  if (!html.includes('EMBEDDED_CIPHERTEXT')) {
    throw new Error('Test 5 Failed: index.html missing EMBEDDED_CIPHERTEXT constant!');
  }
  console.log('✓ Test 5 Passed: Strict zero-dependency CSP & self-contained rules verified in public/index.html.');

  // Test 6: Embed CLI workflow, injectIntoTemplate '$'-safety, and --decrypt env var support
  console.log('\n[Test 6] CLI Embed Workflow & Template Injection Safety Test');
  const samplePayload = createSamplePayload(true);
  const b64 = await encryptPayload(samplePayload, passphrase);
  const updatedHtml = injectIntoTemplate(html, b64, { generatedAt: '2026-01-01T00:00:00Z', staleAfterMonths: 6 }, 'sos.$&.example.com');
  if (!updatedHtml.includes(`const EMBEDDED_CIPHERTEXT = "${b64}";`) ||
      !updatedHtml.includes('name="recovery-dns-domain" content="sos.$&amp;.example.com"')) {
    throw new Error('Test 6 Failed: injectIntoTemplate failed or triggered String.replace $& substitution!');
  }
  let missingPlaceholderThrew = false;
  try {
    injectIntoTemplate('<html><body>no placeholder</body></html>', b64);
  } catch (err) {
    if (err.message.includes('EMBEDDED_CIPHERTEXT')) missingPlaceholderThrew = true;
  }
  if (!missingPlaceholderThrew) {
    throw new Error('Test 6 Failed: injectIntoTemplate must throw when EMBEDDED_CIPHERTEXT is missing!');
  }
  // Verify encrypt.js --decrypt honors ENCRYPT_PASSPHRASE env var
  const cliDecryptOut = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'encrypt.js'), '--decrypt', b64], {
    env: { ...process.env, ENCRYPT_PASSPHRASE: passphrase },
    encoding: 'utf8'
  });
  if (!cliDecryptOut.includes('"canaryCode": "12345678"')) {
    throw new Error('Test 6 Failed: encrypt.js --decrypt did not honor ENCRYPT_PASSPHRASE env var!');
  }
  console.log('✓ Test 6 Passed: Shared injectIntoTemplate ($-safe), placeholder guard, and --decrypt env var verified.');

  // Test 7: Staleness evaluator unit tests
  console.log('\n[Test 7] Staleness Evaluator (scripts/check-staleness.js) Test');
  const { evaluateVaultFreshness } = await import('../scripts/check-staleness.js');

  const simulatedFreshHtml = `<meta name="vault-generated-at" content="${new Date().toISOString()}"><meta name="vault-stale-after-months" content="6">`;
  const evalFresh = evaluateVaultFreshness(simulatedFreshHtml);
  if (evalFresh.status !== 'FRESH') {
    throw new Error(`Test 7 Failed: Expected FRESH, got ${evalFresh.status}`);
  }

  const simulatedExpiringHtml = `<meta name="vault-generated-at" content="${new Date(Date.now() - 160 * 24 * 3600 * 1000).toISOString()}"><meta name="vault-stale-after-months" content="6">`;
  const evalExpiring = evaluateVaultFreshness(simulatedExpiringHtml);
  if (evalExpiring.status !== 'EXPIRING_SOON') {
    throw new Error(`Test 7 Failed: Expected EXPIRING_SOON, got ${evalExpiring.status}`);
  }

  const simulatedStaleHtml = `<meta name="vault-generated-at" content="${new Date(Date.now() - 210 * 24 * 3600 * 1000).toISOString()}"><meta name="vault-stale-after-months" content="6">`;
  const evalStale = evaluateVaultFreshness(simulatedStaleHtml);
  if (evalStale.status !== 'STALE') {
    throw new Error(`Test 7 Failed: Expected STALE, got ${evalStale.status}`);
  }

  const simulatedInvalidHtml = `<meta name="vault-generated-at" content="not-a-valid-date"><meta name="vault-stale-after-months" content="6">`;
  const evalInvalid = evaluateVaultFreshness(simulatedInvalidHtml);
  if (evalInvalid.status !== 'UNKNOWN' || !evalInvalid.message.includes('Invalid generation timestamp')) {
    throw new Error(`Test 7 Failed: Expected UNKNOWN for invalid date, got ${evalInvalid.status} (${evalInvalid.message})`);
  }
  console.log('✓ Test 7 Passed: evaluateVaultFreshness verified across FRESH, EXPIRING_SOON, STALE, and invalid timestamps.');

  // Test 8: DNS-over-HTTPS (DoH) real fetchPayloadFromDns() multi-chunk & failover verification
  console.log('\n[Test 8] DNS-over-HTTPS (DoH) Multi-Chunk & Failover Test (Real Terminal Code)');
  const longSampleB64 = freshB64;
  const cfQuotedChunks = (longSampleB64.match(/.{1,255}/g) || []).map(c => `"${c}"`).join(' ');

  // 8a: Cloudflare quoted 255-byte multi-chunk TXT response
  const { sandboxContext: dohCfCtx, sandboxDocument: dohCfDoc } = createTerminalSandbox(html, {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ Answer: [{ type: 16, data: cfQuotedChunks }] })
    })
  });
  await dohCfCtx.fetchPayloadFromDns();
  if (dohCfDoc.getElementById('ciphertext-input').value !== longSampleB64) {
    throw new Error('Test 8 Failed: Real fetchPayloadFromDns failed to reassemble Cloudflare 255-byte quoted TXT chunks!');
  }

  // 8b: Failover from Cloudflare failure to Google DoH unquoted response + AbortSignal presence + minimal vault (<100 chars)
  let dohAttempts = 0;
  let sawAbortSignal = false;
  const minimalCiphertext = await encryptPayload('{"metadata":{},"items":[]}', passphrase);
  if (minimalCiphertext.length >= 100) {
    throw new Error(`Test 8 Setup Error: Expected minimal ciphertext < 100 chars, got ${minimalCiphertext.length}`);
  }
  const { sandboxContext: dohFailoverCtx, sandboxDocument: dohFailoverDoc } = createTerminalSandbox(html, {
    fetchImpl: async (url, opts) => {
      dohAttempts++;
      if (opts && opts.signal) sawAbortSignal = true;
      if (url.includes('cloudflare-dns.com')) throw new Error('Simulated CF timeout/outage');
      return {
        ok: true,
        json: async () => ({ Answer: [{ type: 16, data: minimalCiphertext }] })
      };
    }
  });
  await dohFailoverCtx.fetchPayloadFromDns();
  if (dohAttempts !== 2 || !sawAbortSignal || dohFailoverDoc.getElementById('ciphertext-input').value !== minimalCiphertext) {
    throw new Error(`Test 8 Failed: Expected AbortSignal + failover to Google DoH for minimal (${minimalCiphertext.length}-char) vault (attempts=${dohAttempts}, signal=${sawAbortSignal})!`);
  }
  // 8c: Editable #dns-domain-input overrides RECOVERY_DNS_DOMAIN
  let customFetchedUrl = '';
  const { sandboxContext: dohCustomCtx, sandboxDocument: dohCustomDoc } = createTerminalSandbox(html, {
    fetchImpl: async (url) => {
      customFetchedUrl = url;
      return { ok: true, json: async () => ({ Answer: [{ type: 16, data: minimalCiphertext }] }) };
    }
  });
  dohCustomDoc.getElementById('dns-domain-input').value = 'vault.custom-domain.example';
  await dohCustomCtx.fetchPayloadFromDns();
  if (!customFetchedUrl.includes('name=vault.custom-domain.example')) {
    throw new Error(`Test 8 Failed: #dns-domain-input did not override RECOVERY_DNS_DOMAIN! URL: ${customFetchedUrl}`);
  }
  console.log('✓ Test 8 Passed: Real fetchPayloadFromDns handles 255-byte chunks, AbortSignal timeout failover, custom DNS domain input, and minimal <100-char vaults.');

  // Test 9: Configurable Recovery DNS Domain check
  console.log('\n[Test 9] Configurable Recovery DNS Domain Verification');
  if (!html.includes('name="recovery-dns-domain"')) {
    throw new Error('Test 9 Failed: index.html missing recovery-dns-domain meta tag!');
  }
  if (!html.includes('RECOVERY_DNS_DOMAIN')) {
    throw new Error('Test 9 Failed: index.html missing RECOVERY_DNS_DOMAIN constant!');
  }
  console.log('✓ Test 9 Passed: Recovery DNS domain meta tag and RECOVERY_DNS_DOMAIN variable verified.');

  // Test 10: Diceware Passphrase Entropy Validation
  console.log('\n[Test 10] Diceware Passphrase Entropy Validation');
  const validEntropy = evaluatePassphraseEntropy('correct horse battery staple zebra guitar');
  if (!validEntropy.valid || validEntropy.wordCount !== 6 || validEntropy.strength !== 'strong') {
    throw new Error("Test 10 Failed: Valid 6-word Diceware phrase was rejected or did not have strength 'strong'!");
  }

  const strongEntropy = evaluatePassphraseEntropy('correct horse battery staple zebra guitar beacon alpine');
  if (!strongEntropy.valid || strongEntropy.wordCount !== 8 || strongEntropy.strength !== 'strong') {
    throw new Error("Test 10 Failed: 8-word Diceware phrase was rejected or did not have strength 'strong'!");
  }

  const shortWords = evaluatePassphraseEntropy('correct horse battery');
  if (shortWords.valid) {
    throw new Error('Test 10 Failed: Passphrase with only 3 words should have been rejected!');
  }

  const repeatedWords = evaluatePassphraseEntropy('zebra zebra zebra zebra zebra zebra');
  if (repeatedWords.valid) {
    throw new Error('Test 10 Failed: Passphrase with repeated words should have been rejected!');
  }

  const shortLength = evaluatePassphraseEntropy('a bb cc dd ee ff');
  if (shortLength.valid) {
    throw new Error('Test 10 Failed: Passphrase under 20 characters should have been rejected!');
  }

  // Verify encryptPayload rejects low entropy unless explicitly allowed
  try {
    await encryptPayload(samplePayload, 'low entropy words phrase');
    throw new Error('Test 10 Failed: encryptPayload should reject low entropy passphrase!');
  } catch (err) {
    if (!err.message.includes('Passphrase validation failed')) {
      throw err;
    }
  }

  const allowedCiphertext = await encryptPayload(samplePayload, 'short low entropy words phrase test', { allowLowEntropy: true });
  if (!allowedCiphertext) {
    throw new Error('Test 10 Failed: encryptPayload failed with allowLowEntropy: true');
  }

  // Verify unbiased CLI Diceware generator and masked TTY prompt (no plaintext echo + raw mode restored)
  const generatedPhrase = cliGenerateDiceware();
  const generatedEval = evaluatePassphraseEntropy(generatedPhrase);
  if (!generatedEval.valid || generatedEval.wordCount !== 6) {
    throw new Error(`Test 10 Failed: cli.js generateDiceware() produced invalid phrase: ${generatedPhrase}`);
  }
  const cliSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cli.js'), 'utf8');
  if (!cliSource.includes('randomInt') || cliSource.includes('% DICEWARE_WORDS.length') || !cliSource.includes('Confirm 6-word Diceware passphrase')) {
    throw new Error('Test 10 Failed: scripts/cli.js must use unbiased crypto.randomInt and confirm custom passphrases!');
  }
  const encryptSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'encrypt.js'), 'utf8');
  const sharedRuntimeSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'shared-runtime.js'), 'utf8');
  if (!encryptSource.includes('./shared-runtime.js') || !sharedRuntimeSource.includes('passphraseBytes.fill(0)')) {
    throw new Error('Test 10 Failed: scripts/encrypt.js must use scripts/shared-runtime.js with passphraseBytes.fill(0) zeroing!');
  }

  // Test promptUser masked TTY handling: no plaintext echo, backspace works, raw mode restored
  const mockStdin = new EventEmitter();
  mockStdin.isTTY = true;
  mockStdin.isRaw = false;
  const rawModeCalls = [];
  mockStdin.setRawMode = (v) => { mockStdin.isRaw = v; rawModeCalls.push(v); };
  mockStdin.resume = () => {};
  mockStdin.pause = () => {};
  let stdoutCaptured = '';
  const mockStdout = { write: (chunk) => { stdoutCaptured += chunk; } };
  const promptPromise = promptUser('Secret: ', true, { input: mockStdin, output: mockStdout });
  mockStdin.emit('data', Buffer.from('mysecrx\x7fet\r', 'utf8'));
  const promptedSecret = await promptPromise;
  if (promptedSecret !== 'mysecret' || stdoutCaptured.includes('mysecret') || rawModeCalls.join(',') !== 'true,false') {
    throw new Error(`Test 10 Failed: promptUser masked TTY check failed (got=${promptedSecret}, out=${JSON.stringify(stdoutCaptured)}, raw=${rawModeCalls})`);
  }
  console.log('✓ Test 10 Passed: Diceware entropy, unbiased CLI generation, buffer zeroing, and masked TTY prompt verified.');

  // Test 11: Whitespace and Unicode Normalization Parity
  console.log('\n[Test 11] Whitespace and Unicode Normalization Parity');
  const basePhrase = 'correct horse battery staple zebra guitar';
  const messyPhrase = '   correct   horse \t battery \n staple   zebra   guitar  ';

  if (normalizePassphrase(messyPhrase) !== basePhrase) {
    throw new Error(`Test 11 Failed: normalizePassphrase did not normalize whitespace correctly. Got: '${normalizePassphrase(messyPhrase)}'`);
  }

  const encryptedBase = await encryptPayload(samplePayload, basePhrase);
  const decryptedWithMessy = await decryptPayload(encryptedBase, messyPhrase);
  if (decryptedWithMessy.metadata.canaryCode !== samplePayload.metadata.canaryCode) {
    throw new Error('Test 11 Failed: Decryption with messy whitespace failed to match original payload!');
  }
  console.log('✓ Test 11 Passed: Normalization parity verified across whitespace and formatting variations.');

  // Test 12: Untrusted Terminal Clipboard Auto-Scrubbing Code Integrity
  console.log('\n[Test 12] Clipboard Auto-Scrubbing Code Integrity in public/index.html');
  if (!html.includes('CLIPBOARD_SCRUB_TIMEOUT_MS = 45000')) {
    throw new Error('Test 12 Failed: index.html missing CLIPBOARD_SCRUB_TIMEOUT_MS constant (45000ms)!');
  }
  if (!html.includes('scrubClipboard')) {
    throw new Error('Test 12 Failed: index.html missing scrubClipboard function!');
  }
  if (!html.includes('showClipboardNotice')) {
    throw new Error('Test 12 Failed: index.html missing showClipboardNotice function!');
  }
  if (!html.includes('focus_catchup')) {
    throw new Error('Test 12 Failed: index.html missing focus_catchup event handler!');
  }
  if (!/scrubClipboard\(['"]lock_purge['"]\)/.test(html)) {
    throw new Error('Test 12 Failed: lockVault in index.html missing scrubClipboard call!');
  }
  if (!html.includes('scrub-clipboard-btn')) {
    throw new Error('Test 12 Failed: index.html missing scrub-clipboard-btn button!');
  }
  if (!html.includes('passphraseBytes.fill(0)')) {
    throw new Error('Test 12 Failed: index.html missing passphraseBytes.fill(0) zeroing!');
  }

  // Runtime VM verification of pagehide active-timer scrub, lockVault full purge, and locked triple-Escape guard
  const {
    sandboxContext: secCtx,
    sandboxDocument: secDoc,
    sandboxSession: secSession,
    windowListeners: secWinListeners,
    docListeners: secDocListeners,
    clipboardWrites: secClipWrites
  } = createTerminalSandbox(html);

  // 12a: Copying a secret twice preserves original button label (no double-click corruption) and pagehide scrubs clipboard
  const copyBtnMock = secDoc.createElement('button');
  copyBtnMock.textContent = 'Copy';
  await secCtx.copyValue(copyBtnMock, 'TOP-SECRET-KEY');
  await secCtx.copyValue(copyBtnMock, 'TOP-SECRET-KEY');
  if (copyBtnMock.dataset.originalLabel !== 'Copy') {
    throw new Error(`Test 12 Failed: Double-clicking Copy corrupted originalLabel to '${copyBtnMock.dataset.originalLabel}'!`);
  }
  for (const fn of (secWinListeners.get('pagehide') || [])) fn();
  await new Promise(r => setTimeout(r, 0));
  if (secClipWrites[0] !== 'TOP-SECRET-KEY' || secClipWrites[secClipWrites.length - 1] !== ' ') {
    throw new Error(`Test 12 Failed: pagehide during active 45s timer did not scrub clipboard: ${JSON.stringify(secClipWrites)}`);
  }

  // 12b: lockVault must clear BOTH default 'recovery_used_codes' (no canary) and 'recovery_used_codes_*', and reset inputs
  secSession.set('recovery_used_codes', '[0]');
  secSession.set('recovery_used_codes_12345678_card1', '[1]');
  secDoc.getElementById('passphrase-input').type = 'text';
  secDoc.getElementById('passphrase-input').value = 'sensitive words';
  secDoc.getElementById('toggle-passphrase-btn').textContent = 'Hide';
  secDoc.getElementById('ciphertext-input').value = 'CUSTOM-CIPHERTEXT';
  secDoc.getElementById('dns-status-msg').textContent = 'Loaded from DNS';
  secCtx.lockVault();
  if (secSession.size !== 0 ||
      secDoc.getElementById('passphrase-input').type !== 'password' ||
      secDoc.getElementById('toggle-passphrase-btn').textContent !== 'Show' ||
      secDoc.getElementById('ciphertext-input').value !== '' ||
      secDoc.getElementById('dns-status-msg').textContent !== '') {
    throw new Error('Test 12 Failed: lockVault did not wipe default session key or reset sensitive inputs!');
  }

  // 12c: Triple-Escape panic keybind must NOT trigger while vault is already locked
  const writesBeforeLockedEsc = secClipWrites.length;
  for (let i = 0; i < 3; i++) {
    for (const fn of (secDocListeners.get('keydown') || [])) fn({ key: 'Escape' });
  }
  await new Promise(r => setTimeout(r, 0));
  if (secClipWrites.length !== writesBeforeLockedEsc) {
    throw new Error('Test 12 Failed: Triple-Escape fired lockVault even while vault was already locked!');
  }
  console.log('✓ Test 12 Passed: Clipboard pagehide scrub, lockVault full purge, buffer zeroing, and locked Escape guard verified.');

  // Test 13: Automated Cloudflare DNS Dead-Drop Sync Verification
  console.log('\n[Test 13] Automated Cloudflare DNS Dead-Drop Sync Verification');
  const envExamplePath = path.join(REPO_ROOT, '.env.example');
  const deployScriptPath = path.join(REPO_ROOT, 'scripts', 'deploy.sh');

  if (!fs.existsSync(envExamplePath)) {
    throw new Error('Test 13 Failed: .env.example missing!');
  }
  const envExample = fs.readFileSync(envExamplePath, 'utf8');
  if (!envExample.includes('CLOUDFLARE_API_TOKEN') || !envExample.includes('CLOUDFLARE_ZONE_ID')) {
    throw new Error('Test 13 Failed: .env.example missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ZONE_ID!');
  }

  if (!fs.existsSync(deployScriptPath)) {
    throw new Error('Test 13 Failed: scripts/deploy.sh missing!');
  }
  const deployScript = fs.readFileSync(deployScriptPath, 'utf8');
  if (!deployScript.includes('api.cloudflare.com/client/v4/zones') ||
      !deployScript.includes('CLOUDFLARE_API_TOKEN') ||
      !deployScript.includes('ttl: 120') ||
      !deployScript.includes('.{1,255}')) {
    throw new Error('Test 13 Failed: scripts/deploy.sh missing Cloudflare DNS API sync logic, 120s TTL, or 255-byte TXT chunking!');
  }
  if (deployScript.includes('${DEPLOY_PROVIDER^^}')) {
    throw new Error('Test 13 Failed: scripts/deploy.sh uses Bash 4+ ${DEPLOY_PROVIDER^^} syntax (breaks macOS Bash 3.2)!');
  }
  if (/grep\s+-E\s+['"]\^\\s/.test(deployScript)) {
    throw new Error('Test 13 Failed: scripts/deploy.sh uses GNU-only \\s in grep -E (breaks BSD grep on macOS)!');
  }
  if (!deployScript.includes("ENCRYPT_PASSPHRASE=\"$PASSPHRASE\"") || !deployScript.includes('decryptPayload')) {
    throw new Error('Test 13 Failed: scripts/deploy.sh missing env-based passphrase check or round-trip artifact verification!');
  }
  if (/node\s+-e\s+"[^"]*"\s+"\$PASSPHRASE"/.test(deployScript) || /(?:--passphrase|-p)\s+"\$PASSPHRASE"/.test(deployScript)) {
    throw new Error('Test 13 Failed: scripts/deploy.sh passes $PASSPHRASE via argv (process list exposure)!');
  }

  // Syntax check deploy.sh
  execFileSync('bash', ['-n', deployScriptPath], { stdio: 'pipe' });

  // Verify invalid provider fails fast before encrypting or shredding
  let invalidProviderFailed = false;
  try {
    execFileSync('bash', [deployScriptPath, '--provider', 'invalid-provider'], { stdio: 'pipe' });
  } catch (err) {
    if (err.status !== 0 && String(err.stderr || '').includes('Unsupported provider')) {
      invalidProviderFailed = true;
    }
  }
  if (!invalidProviderFailed) {
    throw new Error('Test 13 Failed: scripts/deploy.sh did not fail fast on invalid --provider!');
  }

  // Verify portable read_env_var handles CRLF, quotes, inline comments, and duplicate keys
  const tmpEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idrec-env-test-'));
  try {
    const tmpEnvFile = path.join(tmpEnvDir, '.env');
    fs.writeFileSync(
      tmpEnvFile,
      [
        '# DEPLOY_PROVIDER=ignored',
        'DEPLOY_PROVIDER=netlify # inline comment\r',
        'CLOUDFLARE_PAGES_PROJECT="my-vault-old"\r',
        '  CLOUDFLARE_PAGES_PROJECT="my-vault-new" # comment\r',
        "RECOVERY_DOMAIN='sos.example.com'\r",
      ].join('\n'),
      'utf8'
    );
    const envTestScript = `
      set -eo pipefail
      eval "$(awk '/^read_env_var\\(\\)/,/^}/' "${deployScriptPath}")"
      printf '%s|%s|%s' "$(read_env_var DEPLOY_PROVIDER "${tmpEnvFile}")" "$(read_env_var CLOUDFLARE_PAGES_PROJECT "${tmpEnvFile}")" "$(read_env_var RECOVERY_DOMAIN "${tmpEnvFile}")"
    `;
    const parsedEnv = execFileSync('bash', ['-c', envTestScript], { encoding: 'utf8' });
    if (parsedEnv !== 'netlify|my-vault-new|sos.example.com') {
      throw new Error(`Test 13 Failed: read_env_var returned unexpected result: ${JSON.stringify(parsedEnv)}`);
    }
  } finally {
    fs.rmSync(tmpEnvDir, { recursive: true, force: true });
  }

  console.log('✓ Test 13 Passed: Cloudflare DNS 255-byte chunking, Bash 3.2/BSD portability, provider validation, and .env parser verified.');

  // Test 14: Emergency Paper Printout Styles & Layout Integrity
  console.log('\n[Test 14] Emergency Paper Printout Styles & Layout Integrity');
  if (!html.includes('@media print')) {
    throw new Error('Test 14 Failed: index.html missing @media print stylesheet!');
  }
  if (!html.includes('print-sheet-btn')) {
    throw new Error('Test 14 Failed: index.html missing print-sheet-btn button!');
  }
  if (!html.includes('print-only-header')) {
    throw new Error('Test 14 Failed: index.html missing print-only-header element!');
  }
  if (!html.includes('page-break-inside: avoid')) {
    throw new Error('Test 14 Failed: index.html missing page-break-inside avoid rules!');
  }
  console.log('✓ Test 14 Passed: Clean high-contrast paper printout styles and print action button verified.');

  // Test 15: Multi-Channel Staleness Webhook Alerting
  console.log('\n[Test 15] Multi-Channel Staleness Webhook Alerting');
  const { sendWebhookNotification } = await import('../scripts/check-staleness.js');

  // Verify missing webhook URL returns error gracefully
  const missingUrlRes = await sendWebhookNotification({ status: 'STALE' }, '');
  if (missingUrlRes.sent !== false) {
    throw new Error('Test 15 Failed: sendWebhookNotification should fail when URL is empty!');
  }

  // Verify FRESH status is ignored (only alert on EXPIRING_SOON or STALE)
  const freshRes = await sendWebhookNotification({ status: 'FRESH' }, 'https://ntfy.sh/test');
  if (freshRes.sent !== false || !freshRes.error.includes('FRESH')) {
    throw new Error('Test 15 Failed: sendWebhookNotification should not alert on FRESH vaults!');
  }

  // Verify ntfy.sh, Discord, Slack, and generic webhook headers pass Node's strict Undici ByteString validation
  const originalFetch = globalThis.fetch;
  const dispatchedRequests = [];
  globalThis.fetch = async (url, init) => {
    // Constructing a real Request exercises Node/Undici's ISO-8859-1 ByteString header validation
    const req = new Request(url, init);
    dispatchedRequests.push({ url, headers: Object.fromEntries(req.headers.entries()), body: init.body });
    return { ok: true, status: 200, text: async () => 'ok' };
  };
  try {
    const stalePayload = {
      status: 'STALE',
      daysUntilStale: -12,
      diffDays: 195,
      staleAfterMonths: 6,
      generatedAt: '2026-01-01T00:00:00.000Z',
      expireDate: '2026-07-01',
      message: 'CRITICAL: Vault is stale!'
    };
    const expiringPayload = { ...stalePayload, status: 'EXPIRING_SOON', daysUntilStale: 10, message: 'WARNING: Expiring soon!' };

    const ntfyStale = await sendWebhookNotification(stalePayload, 'https://ntfy.sh/test-topic-12345678');
    const ntfyExp = await sendWebhookNotification(expiringPayload, 'https://ntfy.sh/test-topic-12345678');
    const discordRes = await sendWebhookNotification(stalePayload, 'https://discord.com/api/webhooks/123/abc');
    const slackRes = await sendWebhookNotification(stalePayload, 'https://hooks.slack.com/services/T00/B00/XXX');

    if (!ntfyStale.sent || !ntfyExp.sent || !discordRes.sent || !slackRes.sent) {
      throw new Error(`Test 15 Failed: Expected all webhook channels to succeed, got ${JSON.stringify({ ntfyStale, ntfyExp, discordRes, slackRes })}`);
    }
    if (dispatchedRequests[0].headers.priority !== '5' || !dispatchedRequests[0].headers.tags.includes('rotating_light')) {
      throw new Error('Test 15 Failed: ntfy.sh STALE headers missing expected Priority/Tags!');
    }
    if (dispatchedRequests[1].headers.priority !== '4') {
      throw new Error('Test 15 Failed: ntfy.sh EXPIRING_SOON header missing Priority 4!');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Verify STALENESS_WEBHOOK_URL exists in .env.example
  if (!envExample.includes('STALENESS_WEBHOOK_URL')) {
    throw new Error('Test 15 Failed: .env.example missing STALENESS_WEBHOOK_URL!');
  }

  // Verify workflow passes STALENESS_WEBHOOK_URL and --notify-webhook
  const workflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'staleness-check.yml');
  const workflowContent = fs.readFileSync(workflowPath, 'utf8');
  if (!workflowContent.includes('STALENESS_WEBHOOK_URL') || !workflowContent.includes('--notify-webhook')) {
    throw new Error('Test 15 Failed: staleness-check.yml missing STALENESS_WEBHOOK_URL or --notify-webhook!');
  }
  console.log('✓ Test 15 Passed: Multi-channel webhook dispatch (incl. ntfy.sh ByteString header validation) and CI workflow verified.');


  // Test 16: Live TOTP Generation Validation (executing real public/index.html generateTOTP & base32ToBuffer)
  console.log('\n[Test 16] Live TOTP Generation Validation (Real Terminal Code)');
  const { sandboxContext: totpCtx } = createTerminalSandbox(html);
  const testSecret = 'JBSWY3DPEHPK3PXP';
  const formattedSecret = 'JBSW-Y3DP EHPK 3PXP';
  const testEpoch = 1700000000000;
  const expectedCode = '324550';
  const rawBuf = totpCtx.base32ToBuffer(formattedSecret);
  if (rawBuf.length !== 10) {
    throw new Error(`Test 16 Failed: base32ToBuffer over-allocated trailing bytes on spaced/hyphenated secret (got ${rawBuf.length}, expected 10)`);
  }
  const generatedCode = await totpCtx.generateTOTP(testSecret, testEpoch);
  const generatedFormatted = await totpCtx.generateTOTP(formattedSecret, testEpoch);
  if (generatedCode !== expectedCode || generatedFormatted !== expectedCode) {
    throw new Error(`Test 16 Failed: Expected TOTP ${expectedCode}, got ${generatedCode} / ${generatedFormatted}`);
  }
  let emptyBase32Threw = false;
  try {
    totpCtx.base32ToBuffer('   ---   ');
  } catch (err) {
    emptyBase32Threw = true;
  }
  if (!emptyBase32Threw) {
    throw new Error('Test 16 Failed: base32ToBuffer must throw on empty/invalid Base32 secret!');
  }
  console.log('✓ Test 16 Passed: Real public/index.html base32ToBuffer & generateTOTP handle clean, spaced/hyphenated, and invalid secrets.');

  // Test 17: Offline Vault Builder (tools/builder.html) verification
  console.log('\n[Test 17] Offline Vault Builder (tools/builder.html) Security & Parity Check');
  const BUILDER_PATH = path.join(REPO_ROOT, 'tools', 'builder.html');
  if (!fs.existsSync(BUILDER_PATH)) {
    throw new Error(`Test 17 Failed: tools/builder.html not found at ${BUILDER_PATH}`);
  }
  const builderHtml = fs.readFileSync(BUILDER_PATH, 'utf8');

  if (/<script\s+src=/i.test(builderHtml)) {
    throw new Error('Test 17 Failed: builder.html contains external <script src=...>!');
  }
  if (/<link\s+[^>]*rel=["']stylesheet["'][^>]*href=["'](http|\/\/)/i.test(builderHtml)) {
    throw new Error('Test 17 Failed: builder.html contains external stylesheet!');
  }
  if (!builderHtml.includes("default-src 'none'") || !builderHtml.includes("object-src 'none'")) {
    throw new Error("Test 17 Failed: builder.html missing strict Content-Security-Policy (default-src 'none' / object-src 'none')!");
  }
  if (!builderHtml.includes('600000')) {
    throw new Error('Test 17 Failed: builder.html does not specify 600,000 PBKDF2 iterations!');
  }
  if (!builderHtml.includes('AES-GCM') || !builderHtml.includes('PBKDF2') || !builderHtml.includes('passphraseBytes.fill(0)')) {
    throw new Error('Test 17 Failed: builder.html missing WebCrypto AES-GCM, PBKDF2, or passphraseBytes zeroing!');
  }
  if (!builderHtml.includes('DEFAULT_INDEX_TEMPLATE_B64')) {
    throw new Error('Test 17 Failed: builder.html missing embedded default index.html template!');
  }

  // Execute Builder's script helpers inside a VM sandbox to verify syntax, crypto/template parity, backup code parsing, and import preservation
  const { sandboxContext: builderCtx, sandboxDocument: builderDoc, alerts: builderAlerts, createdBlobs: builderBlobs } = createTerminalSandbox(builderHtml);
  if (!fs.existsSync(path.join(REPO_ROOT, 'templates', 'builder.template.html'))) {
    throw new Error('Test 17 Failed: templates/builder.template.html missing!');
  }
  if (builderCtx.normalizePassphrase('  correct   horse  battery staple  zebra  guitar ') !== 'correct horse battery staple zebra guitar') {
    throw new Error('Test 17 Failed: builder.html normalizePassphrase corrupted passphrase (template literal escaping bug)!');
  }
  if (builderCtx.evaluatePassphraseEntropy('correct horse battery staple zebra guitar').strength !== 'strong') {
    throw new Error("Test 17 Failed: builder.html evaluatePassphraseEntropy must rate 6-word Diceware phrase as 'strong'!");
  }
  // Verify rejection-sampling secureRandomInt & unbiased generateDiceware
  for (let i = 0; i < 100; i++) {
    const r = builderCtx.secureRandomInt(7776);
    if (!Number.isInteger(r) || r < 0 || r >= 7776) {
      throw new Error(`Test 17 Failed: builder.html secureRandomInt out of range: ${r}`);
    }
  }
  // Verify startup loadSampleData(true) does NOT prefill public sample passphrase or hardcoded 12345678 canary
  builderDoc.getElementById('passphrase').value = '';
  builderDoc.getElementById('canary-code').value = '';
  builderCtx.loadSampleData(true);
  if (builderDoc.getElementById('passphrase').value !== '') {
    throw new Error('Test 17 Failed: builder.html loadSampleData(true) must not prefill the public sample passphrase!');
  }
  if (!/^\d{8}$/.test(builderDoc.getElementById('canary-code').value)) {
    throw new Error(`Test 17 Failed: builder.html loadSampleData(true) should generate an 8-digit random canary, got '${builderDoc.getElementById('canary-code').value}'`);
  }
  // Verify stale-months clamping (negative -> 6, >60 -> 60)
  builderDoc.getElementById('stale-months').value = '-5';
  if (builderCtx.buildVaultPayload([]).metadata.staleAfterMonths !== 6) {
    throw new Error('Test 17 Failed: buildVaultPayload did not reject/clamp negative staleAfterMonths!');
  }
  builderDoc.getElementById('stale-months').value = '120';
  if (builderCtx.buildVaultPayload([]).metadata.staleAfterMonths !== 60) {
    throw new Error('Test 17 Failed: buildVaultPayload did not cap staleAfterMonths at 60!');
  }
  builderDoc.getElementById('stale-months').value = '6';
  // Verify triggerDownload uses application/json MIME for .json files
  builderBlobs.length = 0;
  builderCtx.triggerDownload('payload.json', '{"ok":true}');
  if (!builderBlobs[0] || builderBlobs[0].type !== 'application/json') {
    throw new Error(`Test 17 Failed: triggerDownload('payload.json') used wrong MIME type: ${builderBlobs[0]?.type}`);
  }
  // Verify handleBuildVault blocks encrypting with the public example passphrase via inline error banner
  builderDoc.getElementById('passphrase').value = 'correct horse battery staple zebra guitar';
  builderCtx.clearStudioError();
  await builderCtx.handleBuildVault();
  if (builderDoc.getElementById('studio-error-banner').style.display !== 'flex' ||
      !builderDoc.getElementById('studio-error-text').textContent.includes('public example passphrase')) {
    throw new Error(`Test 17 Failed: handleBuildVault did not block the public example passphrase via #studio-error-banner! Text: ${builderDoc.getElementById('studio-error-text').textContent}`);
  }
  // Verify handleBuildVault rejects invalid recovery-domain via inline error banner
  builderDoc.getElementById('passphrase').value = 'abacus abdomen abdominal abide abiding ability';
  builderDoc.getElementById('recovery-domain').value = 'https://bad.example.com/';
  builderCtx.clearStudioError();
  await builderCtx.handleBuildVault();
  if (builderDoc.getElementById('studio-error-banner').style.display !== 'flex' ||
      !builderDoc.getElementById('studio-error-text').textContent.includes('Invalid Recovery DNS Subdomain')) {
    throw new Error(`Test 17 Failed: handleBuildVault did not reject invalid recovery domain via #studio-error-banner! Text: ${builderDoc.getElementById('studio-error-text').textContent}`);
  }
  builderCtx.clearStudioError();
  builderDoc.getElementById('recovery-domain').value = 'recovery.yourdomain.com';
  // Verify live TOTP preview helper matches RFC 6238 vector and word pills render when passphrase visible
  const previewTotp = await builderCtx.generatePreviewTOTP('JBSWY3DPEHPK3PXP', 1700000000000);
  if (previewTotp !== '324550') {
    throw new Error(`Test 17 Failed: builder.html generatePreviewTOTP expected '324550', got '${previewTotp}'`);
  }
  builderDoc.getElementById('passphrase').value = 'abacus abdomen abdominal abide abiding ability';
  builderDoc.getElementById('passphrase').type = 'text';
  builderCtx.updatePassphraseUI();
  if (builderDoc.getElementById('passphrase-word-pills').style.display !== 'grid' ||
      !builderDoc.getElementById('passphrase-word-pills').innerHTML.includes('ability')) {
    throw new Error('Test 17 Failed: builder.html updatePassphraseUI did not render numbered word pills!');
  }
  const builderCiphertext = await builderCtx.encryptPayload(samplePayload, passphrase);
  const crossDecrypted = await decryptPayload(builderCiphertext, passphrase);
  if (crossDecrypted.metadata.canaryCode !== samplePayload.metadata.canaryCode) {
    throw new Error('Test 17 Failed: builder.html encryptPayload is not cross-compatible with decryptPayload!');
  }
  const injectedBuilderHtml = builderCtx.injectIntoTemplate(html, builderCiphertext, samplePayload.metadata, 'sos.$&.example.com');
  if (!injectedBuilderHtml.includes(`const EMBEDDED_CIPHERTEXT = "${builderCiphertext}";`) ||
      !injectedBuilderHtml.includes('name="recovery-dns-domain" content="sos.$&amp;.example.com"')) {
    throw new Error('Test 17 Failed: builder.html injectIntoTemplate failed or triggered $& substitution!');
  }
  // Verify Open Encrypted Vault (index.html) RAM-only extraction & decryption round-trip + v1 legacy support
  const injectedForOpen = builderCtx.injectIntoTemplate(html, builderCiphertext, samplePayload.metadata, 'sos.open-test.example');
  const extractedVault = builderCtx.extractVaultFromHtml(injectedForOpen);
  if (!extractedVault || extractedVault.ciphertext !== builderCiphertext || extractedVault.domain !== 'sos.open-test.example') {
    throw new Error(`Test 17 Failed: extractVaultFromHtml failed to extract ciphertext/domain: ${JSON.stringify(extractedVault)}`);
  }
  const unlockedInStudio = await builderCtx.unlockAndLoadVaultHtml(extractedVault.ciphertext, passphrase, extractedVault.domain);
  if (!unlockedInStudio || unlockedInStudio.metadata.canaryCode !== samplePayload.metadata.canaryCode ||
      builderDoc.getElementById('recovery-domain').value !== 'sos.open-test.example') {
    throw new Error('Test 17 Failed: unlockAndLoadVaultHtml did not decrypt and populate Studio settings/cards!');
  }
  const studioDecryptedV1 = await builderCtx.verifyDecryption(legacyV1B64, passphrase);
  if (studioDecryptedV1.metadata.canaryCode !== '12345678') {
    throw new Error('Test 17 Failed: builder.html verifyDecryption failed on v1 legacy uncompressed payload!');
  }
  const googleSpaced = builderCtx.parseBackupCodes('1. 2345 6789\n2. 3456 7890\n3. 4567 8901   4. 5678 9012');
  if (googleSpaced.join(',') !== '23456789,34567890,45678901,56789012') {
    throw new Error(`Test 17 Failed: parseBackupCodes broke Google 4+4 format: ${JSON.stringify(googleSpaced)}`);
  }
  const appleKey = builderCtx.parseBackupCodes('ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23');
  if (appleKey.length !== 1 || appleKey[0] !== 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23') {
    throw new Error(`Test 17 Failed: parseBackupCodes dropped 28-char Apple recovery key: ${JSON.stringify(appleKey)}`);
  }
  const mixedCodes = builderCtx.parseBackupCodes('a1b2c-3d4e5, f6g7h-8i9j0\n23456789 34567890');
  if (mixedCodes.join(',') !== 'a1b2c-3d4e5,f6g7h-8i9j0,23456789,34567890') {
    throw new Error(`Test 17 Failed: parseBackupCodes broke comma/space-separated codes: ${JSON.stringify(mixedCodes)}`);
  }
  const customSvcHtml = builderCtx.buildServiceOptions(['1Password', 'Bitwarden'], 'Proton Mail', { Other: 'Other / Custom' });
  if (!customSvcHtml.includes('value="Proton Mail" selected')) {
    throw new Error(`Test 17 Failed: buildServiceOptions clobbered custom service name: ${customSvcHtml}`);
  }
  // Verify addCard() normalizes legacy 'totp' -> 'totp_group', preserves unknown types as 'key_value', keeps custom service names, and deduplicates IDs
  const totpCardEl = builderCtx.addCard('totp', { id: 'legacy-totp', title: 'Legacy TOTP', service: 'GitHub', seed: 'JBSWY3DPEHPK3PXP' });
  const totpCardDup = builderCtx.addCard('totp', { id: 'legacy-totp', title: 'Duplicate TOTP', service: 'GitHub', seed: 'JBSWY3DPEHPK3PXP' });
  if (totpCardEl.dataset.type !== 'totp_group' || totpCardDup.dataset.id !== 'legacy-totp-2') {
    throw new Error(`Test 17 Failed: addCard('totp') normalization or duplicate ID deduplication failed (type=${totpCardEl.dataset.type}, dupId=${totpCardDup.dataset.id})`);
  }
  const unknownCardEl = builderCtx.addCard('custom_future_type', { id: 'future-1', title: 'Future Card', apiKey: 'secret-123' });
  if (unknownCardEl.dataset.type !== 'key_value') {
    throw new Error(`Test 17 Failed: addCard(unknown) expected fallback dataset.type 'key_value', got '${unknownCardEl.dataset.type}'`);
  }
  const customPmCardEl = builderCtx.addCard('password_manager', { id: 'pm-custom', service: 'Proton Mail', email: 'a@b.com' });
  if (!customPmCardEl.innerHTML.includes('value="Proton Mail" selected')) {
    throw new Error("Test 17 Failed: addCard('password_manager') did not preserve custom service 'Proton Mail' in <select>!");
  }
  if (!builderHtml.includes("e.target.value = ''")) {
    throw new Error('Test 17 Failed: builder.html file inputs must reset e.target.value to allow re-importing same filename!');
  }
  console.log('✓ Test 17 Passed: Offline Vault Builder VM execution, crypto/template parity, backup code parser, and import preservation verified.');

  // Test 18: Multi-Provider Edge Security Parity (Cloudflare, Vercel, Netlify)
  console.log('\n[Test 18] Multi-Provider Edge Security Parity Verification');
  const VERCEL_CONFIG_PATH = path.join(REPO_ROOT, 'vercel.json');
  const NETLIFY_CONFIG_PATH = path.join(REPO_ROOT, 'netlify.toml');

  if (!fs.existsSync(VERCEL_CONFIG_PATH)) {
    throw new Error('Test 18 Failed: vercel.json not found!');
  }
  const vercelJson = JSON.parse(fs.readFileSync(VERCEL_CONFIG_PATH, 'utf8'));
  const vercelHeaders = vercelJson.headers?.[0]?.headers || [];
  const vercelHeaderMap = Object.fromEntries(vercelHeaders.map(h => [h.key, h.value]));

  if (!vercelHeaderMap['Content-Security-Policy']?.includes("default-src 'none'")) {
    throw new Error("Test 18 Failed: vercel.json missing strict CSP default-src 'none'!");
  }
  if (!vercelHeaderMap['Cache-Control']?.includes('no-store')) {
    throw new Error('Test 18 Failed: vercel.json missing Cache-Control: no-store!');
  }
  if (vercelHeaderMap['X-Frame-Options'] !== 'DENY') {
    throw new Error('Test 18 Failed: vercel.json missing X-Frame-Options: DENY!');
  }

  if (!fs.existsSync(NETLIFY_CONFIG_PATH)) {
    throw new Error('Test 18 Failed: netlify.toml not found!');
  }
  const netlifyToml = fs.readFileSync(NETLIFY_CONFIG_PATH, 'utf8');
  if (!netlifyToml.includes("default-src 'none'")) {
    throw new Error("Test 18 Failed: netlify.toml missing strict CSP default-src 'none'!");
  }
  if (!netlifyToml.includes('no-store')) {
    throw new Error('Test 18 Failed: netlify.toml missing Cache-Control: no-store!');
  }
  if (!netlifyToml.includes('X-Frame-Options = "DENY"')) {
    throw new Error("Test 18 Failed: netlify.toml missing X-Frame-Options = \"DENY\"!");
  }

  // Verify Modular Provider Registry & Dynamic Command Generation (env-only tokens + POSIX shell quoting)
  const { providers, listProviders, getProvider, shellQuote } = await import('../scripts/providers/index.js');
  const providerList = listProviders();
  const providerIds = providerList.map(p => p.id);
  for (const expected of ['cloudflare', 'netlify', 'vercel', 'github-pages']) {
    if (!providerIds.includes(expected)) {
      throw new Error(`Test 18 Failed: Modular registry missing provider '${expected}'!`);
    }
  }

  const cfCmd = getProvider('cloudflare').getDeployCommand('site', { project: 'test-proj', branch: 'main' });
  if (!cfCmd.includes('wrangler') || !cfCmd.includes("'test-proj'")) {
    throw new Error(`Test 18 Failed: Cloudflare deploy command generator failed: ${cfCmd}`);
  }

  const netlifyCmd = getProvider('netlify').getDeployCommand('site', { site: 'test-site', auth: 'secret-token-should-not-appear' });
  if (!netlifyCmd.includes('netlify-cli') || !netlifyCmd.includes("'test-site'") || netlifyCmd.includes('--auth') || netlifyCmd.includes('secret-token-should-not-appear')) {
    throw new Error(`Test 18 Failed: Netlify deploy command exposed auth token or failed quoting: ${netlifyCmd}`);
  }

  const vercelCmd = getProvider('vercel').getDeployCommand('site', { token: 'secret-token-should-not-appear' });
  if (!vercelCmd.includes('vercel') || vercelCmd.includes('--token') || vercelCmd.includes('secret-token-should-not-appear')) {
    throw new Error(`Test 18 Failed: Vercel deploy command exposed token in CLI argv: ${vercelCmd}`);
  }

  // Verify shellQuote neutralizes command substitution and embedded quotes
  const hostile = "foo'$(id)`uname`\"bar";
  const quotedHostile = shellQuote(hostile);
  if (quotedHostile !== `'foo'\\''$(id)\`uname\`"bar'`) {
    throw new Error(`Test 18 Failed: shellQuote did not safely quote hostile input: ${quotedHostile}`);
  }

  // Verify generated landing configs include PWA Service Worker & manifest CSP directives
  const { generateAllConfigs } = await import('../scripts/providers/index.js');
  const tmpProviderDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idrec-providers-test-'));
  try {
    generateAllConfigs(tmpProviderDir, { isVault: false, hasApp: true, domain: 'idrecoverykit.com' });
    for (const cfgFile of ['_headers', 'netlify.toml', 'vercel.json']) {
      const content = fs.readFileSync(path.join(tmpProviderDir, cfgFile), 'utf8');
      if (!content.includes("connect-src 'self'") ||
          !content.includes("manifest-src 'self'") ||
          !content.includes("worker-src 'self'")) {
        throw new Error(`Test 18 Failed: Generated ${cfgFile} missing PWA CSP directives (connect-src 'self', manifest-src 'self', worker-src 'self')!`);
      }
    }
  } finally {
    fs.rmSync(tmpProviderDir, { recursive: true, force: true });
  }

  console.log('✓ Test 18 Passed: Multi-provider security headers and modular provider registry verified.');

  // Test 19: Modular Credential Card Architecture & Normalization Parity
  console.log('\n[Test 19] Modular Credential Card Architecture & Normalization Parity');
  const modularPayload = {
    metadata: {
      generatedAt: new Date().toISOString(),
      staleAfterMonths: 6,
      canaryCode: '99887766'
    },
    items: [
      {
        id: 'card-pm',
        type: 'password_manager',
        title: 'Root of Trust: Bitwarden',
        service: 'Bitwarden',
        email: 'alice@example.com',
        secretKey: 'BW-MASTER-TOKEN-998822',
        hint: 'Hardware token backup'
      },
      {
        id: 'card-gh-codes',
        type: 'backup_codes',
        title: 'GitHub 2SV Backup Codes',
        service: 'GitHub',
        codes: ['a1b2c3d4e5', 'f6g7h8i9j0', 'k1l2m3n4o5']
      },
      {
        id: 'card-seed',
        type: 'seed_phrase',
        title: 'Ledger Cold Wallet Recovery',
        service: 'Ledger',
        phrase: 'witch collapse practice feed shame open despair creek road again ice least'
      },
      {
        id: 'card-totp',
        type: 'totp_group',
        title: 'Live Authenticator',
        seeds: {
          'AWS': 'JBSWY3DPEHPK3PXP',
          'GitLab': 'KVKFKRCPI5UHIZKS'
        }
      },
      {
        id: 'card-custom',
        type: 'key_value',
        title: 'Server SSH & Disk Passphrase',
        entries: [
          { label: 'Server SSH Key', value: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5...' },
          { label: 'LUKS Passphrase', value: 'stellar-horizon-nebula-99' }
        ]
      },
      {
        id: 'card-notes',
        type: 'notes',
        title: 'Emergency Notes',
        content: 'Call Bob at +1-555-0144 for secondary physical safe key.'
      }
    ]
  };

  const modularCiphertext = await encryptPayload(modularPayload, passphrase);
  const decryptedModular = await decryptPayload(modularCiphertext, passphrase);

  if (decryptedModular.metadata.canaryCode !== '99887766' ||
      !Array.isArray(decryptedModular.items) ||
      decryptedModular.items.length !== 6) {
    throw new Error('Test 19 Failed: Modular payload items failed round-trip encryption/decryption!');
  }

  const pmCard = decryptedModular.items.find(it => it.type === 'password_manager');
  const seedCard = decryptedModular.items.find(it => it.type === 'seed_phrase');
  const kvCard = decryptedModular.items.find(it => it.type === 'key_value');

  if (!pmCard || pmCard.email !== 'alice@example.com' || pmCard.service !== 'Bitwarden') {
    throw new Error('Test 19 Failed: Password manager card corrupted in transit!');
  }
  if (!seedCard || seedCard.phrase.split(' ').length !== 12) {
    throw new Error('Test 19 Failed: Seed phrase card corrupted in transit!');
  }
  if (!kvCard || kvCard.entries.length !== 2 || kvCard.entries[1].value !== 'stellar-horizon-nebula-99') {
    throw new Error('Test 19 Failed: Key-value card corrupted in transit!');
  }

  // Verify public/index.html and tools/builder.html contain card architecture components
  const publicIndexHtml = fs.readFileSync(HTML_PATH, 'utf8');
  if (!publicIndexHtml.includes('vault-cards-container') ||
      !publicIndexHtml.includes('normalizeVaultPayload') ||
      !publicIndexHtml.includes('renderSeedPhraseCard') ||
      !publicIndexHtml.includes('renderKeyValueCard')) {
    throw new Error('Test 19 Failed: public/index.html missing modular card container or renderers!');
  }

  const builderHtmlContent = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'builder.html'), 'utf8');
  if (!builderHtmlContent.includes('cards-container') ||
      !builderHtmlContent.includes('btn-add-pm') ||
      !builderHtmlContent.includes('btn-add-seed') ||
      !builderHtmlContent.includes('btn-add-kv')) {
    throw new Error('Test 19 Failed: tools/builder.html missing modular card builder controls!');
  }

  // Execute public/index.html normalizeVaultPayload() and renderVault() in a sandboxed VM across all 6 card types
  if (publicIndexHtml.includes('function renderOnePassword') || publicIndexHtml.includes('usedCodeIndices')) {
    throw new Error('Test 19 Failed: public/index.html still contains dead legacy stubs!');
  }
  const { sandboxContext, sandboxDocument, sandboxSession } = createTerminalSandbox(publicIndexHtml);

  const legacySample = {
    metadata: { canaryCode: '11223344' },
    onePassword: { email: 'test@example.com', secretKey: 'KEY-123' },
    googleBackupCodes: ['12345678', '87654321'],
    totpSeeds: { 'Google': 'SECRET' },
    notes: 'Legacy test notes'
  };

  const normalizedLegacy = sandboxContext.normalizeVaultPayload(legacySample);
  if (normalizedLegacy.items.length !== 4 ||
      normalizedLegacy.items[0].type !== 'password_manager' ||
      normalizedLegacy.items[1].codes.length !== 2) {
    throw new Error('Test 19 Failed: Real normalizeVaultPayload legacy normalization failed!');
  }

  sandboxContext.renderVault(decryptedModular);
  const renderedCards = sandboxDocument.getElementById('vault-cards-container').children;
  if (renderedCards.length !== 6) {
    throw new Error(`Test 19 Failed: Expected 6 rendered cards in DOM, got ${renderedCards.length}`);
  }
  // Test interactive backup code toggle and counter update
  sandboxContext.toggleCodeUsedForCard('card-gh-codes', 0, ['a1b2c3d4e5', 'f6g7h8i9j0', 'k1l2m3n4o5']);
  if (String(sandboxDocument.getElementById('rem-count-card-gh-codes').textContent) !== '2') {
    throw new Error(`Test 19 Failed: Expected backup code remaining counter to update to 2, got ${sandboxDocument.getElementById('rem-count-card-gh-codes').textContent}`);
  }
  // Test rendering a vault with malformed generatedAt does not throw or drop cards
  sandboxContext.renderVault({ ...decryptedModular, metadata: { generatedAt: 'invalid-date', canaryCode: '99887766' } });
  if (sandboxDocument.getElementById('vault-cards-container').children.length !== 6) {
    throw new Error('Test 19 Failed: renderVault failed to render cards when metadata.generatedAt was invalid!');
  }
  // Test duplicate cardId deduplication + out-of-bounds sessionStorage index clamping + numeric backup code coercion
  sandboxSession.set('recovery_used_codes_77777777_dup-codes', JSON.stringify([0, 99, -1, 'bad']));
  sandboxContext.renderVault({
    metadata: { generatedAt: new Date().toISOString(), canaryCode: '77777777' },
    items: [
      { id: 'dup-codes', type: 'backup_codes', title: 'Codes 1', codes: [12345678, '87654321'] },
      { id: 'dup-codes', type: 'backup_codes', title: 'Codes 2', codes: ['11112222'] }
    ]
  });
  const dupChildren = sandboxDocument.getElementById('vault-cards-container').children;
  if (dupChildren.length !== 2 || dupChildren[0].id !== 'card-dup-codes' || dupChildren[1].id !== 'card-dup-codes-2') {
    throw new Error(`Test 19 Failed: Duplicate card IDs were not deduplicated: ${dupChildren.map(c => c.id).join(', ')}`);
  }
  sandboxContext.updateCardTrackerCounts('dup-codes', ['12345678', '87654321']);
  if (String(sandboxDocument.getElementById('rem-count-dup-codes').textContent) !== '1') {
    throw new Error(`Test 19 Failed: Out-of-bounds sessionStorage indices were not clamped (rem-count=${sandboxDocument.getElementById('rem-count-dup-codes').textContent})`);
  }
  // Test live clipboard auto-scrub countdown notice on copyValue
  await sandboxContext.copyValue(sandboxDocument.createElement('button'), 'DEMO-SECRET-VALUE');
  const clipNotice = sandboxDocument.getElementById('clipboard-notice');
  if (!clipNotice.children[0]?.textContent?.includes('auto-clears from clipboard in') ||
      clipNotice.children[1]?.textContent !== 'Clear Now') {
    throw new Error(`Test 19 Failed: copyValue did not render live clipboard scrub countdown + Clear Now button!`);
  }
  // Test legacy payload rendering and lockVault resets inputs
  sandboxDocument.getElementById('dns-domain-input').value = 'custom.example.com';
  sandboxContext.renderVault(legacySample);
  sandboxContext.lockVault();
  if (sandboxDocument.getElementById('dns-domain-input').value !== 'recovery.yourdomain.com' ||
      sandboxDocument.getElementById('passphrase-input').type !== 'password') {
    throw new Error('Test 19 Failed: lockVault did not reset #dns-domain-input and #passphrase-input!');
  }

  console.log('✓ Test 19 Passed: Modular Credential Card Architecture, DOM Rendering & Normalization Parity verified.');

  // Test 20: Decoupled Domain Architecture & Core Protocol Integrity Verification
  console.log('\n[Test 20] Decoupled Domain Architecture & Core Protocol Integrity Verification');

  // 1. Domain Separation: Ensure site/ is decoupled from core protocol repository
  const SITE_DIR_PATH = path.join(REPO_ROOT, 'site');
  if (fs.existsSync(SITE_DIR_PATH)) {
    throw new Error('Test 20 Failed: site/ directory still exists in core repository! Domains must remain decoupled.');
  }

  // 2. Core Protocol Trust & Security Assets
  if (!fs.existsSync(path.join(REPO_ROOT, 'LICENSE')) || !fs.existsSync(path.join(REPO_ROOT, 'SECURITY.md'))) {
    throw new Error('Test 20 Failed: Missing LICENSE or SECURITY.md in repo root!');
  }
  if (!fs.existsSync(path.join(REPO_ROOT, 'docs', 'DEPLOYMENT.md'))) {
    throw new Error('Test 20 Failed: Missing docs/DEPLOYMENT.md in repo root!');
  }

  // 3. Edge Recovery Terminal Configuration Parity
  const WRANGLER_CONFIG_PATH = path.join(REPO_ROOT, 'wrangler.toml');
  if (!fs.existsSync(WRANGLER_CONFIG_PATH)) {
    throw new Error('Test 20 Failed: wrangler.toml missing!');
  }
  const wranglerConfig = fs.readFileSync(WRANGLER_CONFIG_PATH, 'utf8');
  if (!wranglerConfig.includes('identity-recovery') || !wranglerConfig.includes('./public')) {
    throw new Error('Test 20 Failed: wrangler.toml must configure identity-recovery pointing to ./public!');
  }

  const PUBLIC_HEADERS_PATH = path.join(REPO_ROOT, 'public', '_headers');
  if (!fs.existsSync(PUBLIC_HEADERS_PATH)) {
    throw new Error('Test 20 Failed: public/_headers not found!');
  }
  const publicHeaders = fs.readFileSync(PUBLIC_HEADERS_PATH, 'utf8');
  if (!publicHeaders.includes("default-src 'none'") || !publicHeaders.includes('no-store')) {
    throw new Error("Test 20 Failed: public/_headers missing CSP default-src 'none' or no-store rules!");
  }

  // 4. Standalone Recovery Builder Integrity
  const TEST20_BUILDER_PATH = path.join(REPO_ROOT, 'tools', 'builder.html');
  if (!fs.existsSync(TEST20_BUILDER_PATH)) {
    throw new Error('Test 20 Failed: tools/builder.html not found! Run npm run build.');
  }
  const test20BuilderHtml = fs.readFileSync(TEST20_BUILDER_PATH, 'utf8');
  if (!test20BuilderHtml.includes('window.crypto.subtle') || !test20BuilderHtml.includes('PBKDF2')) {
    throw new Error('Test 20 Failed: tools/builder.html missing client-side cryptographic functions!');
  }

  // 5. Decoupled Standalone Website Verification (if present in sibling directory)
  const SIBLING_SITE_REPO = path.resolve(REPO_ROOT, '..', 'idrecoverykit-site');
  if (fs.existsSync(SIBLING_SITE_REPO)) {
    const siteIndex = path.join(SIBLING_SITE_REPO, 'index.html');
    const siteApp = path.join(SIBLING_SITE_REPO, 'app', 'index.html');
    const siteSync = path.join(SIBLING_SITE_REPO, 'scripts', 'sync-core.js');
    const siteHeaders = path.join(SIBLING_SITE_REPO, '_headers');
    const sitePkg = path.join(SIBLING_SITE_REPO, 'package.json');

    if (!fs.existsSync(siteIndex) || !fs.existsSync(siteSync) || !fs.existsSync(siteHeaders) || !fs.existsSync(sitePkg)) {
      throw new Error('Test 20 Failed: Sibling idrecoverykit-site repository is missing key root files or scripts/sync-core.js!');
    }
    const siteIndexContent = fs.readFileSync(siteIndex, 'utf8');
    if (!siteIndexContent.includes('Content-Security-Policy') || !siteIndexContent.includes("default-src 'none'")) {
      throw new Error('Test 20 Failed: idrecoverykit-site index.html missing strict CSP!');
    }
    if (fs.existsSync(siteApp)) {
      const siteAppContent = fs.readFileSync(siteApp, 'utf8');
      if (siteAppContent !== test20BuilderHtml) {
        throw new Error('Test 20 Failed: idrecoverykit-site/app/index.html is out of sync with tools/builder.html (run `npm run sync` in idrecoverykit-site)!');
      }
    }
    const coreProvidersDir = path.join(REPO_ROOT, 'scripts', 'providers');
    const siteProvidersDir = path.join(SIBLING_SITE_REPO, 'scripts', 'providers');
    for (const file of fs.readdirSync(coreProvidersDir).filter(f => f.endsWith('.js'))) {
      const coreContent = fs.readFileSync(path.join(coreProvidersDir, file), 'utf8');
      const siteContent = fs.readFileSync(path.join(siteProvidersDir, file), 'utf8');
      if (coreContent !== siteContent) {
        throw new Error(`Test 20 Failed: idrecoverykit-site/scripts/providers/${file} is out of sync with core!`);
      }
    }
  }

  // 6. CI/CD hardening gate verification (SHA-pinned actions, build-freshness, macOS portability, E2E, cache, Dependabot)
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const staleYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'staleness-check.yml'), 'utf8');
  if (!ciYml.includes('git diff --exit-code public/index.html tools/builder.html') ||
      !ciYml.includes('ci-security-check.js') ||
      !ciYml.includes('shellcheck') ||
      !ciYml.includes('macos-15-intel') ||
      !ciYml.includes('e2e-browser.mjs') ||
      !ciYml.includes('actions/cache@') ||
      !ciYml.includes('persist-credentials: false') ||
      !ciYml.includes('timeout-minutes:')) {
    throw new Error('Test 20 Failed: .github/workflows/ci.yml missing required CI hardening steps!');
  }
  for (const [wfName, wfBody] of [['ci.yml', ciYml], ['staleness-check.yml', staleYml]]) {
    if (/uses:\s+[^@\n]+@v\d+/i.test(wfBody)) {
      throw new Error(`Test 20 Failed: .github/workflows/${wfName} contains unpinned @vN GitHub Action tag!`);
    }
  }
  if (!fs.existsSync(path.join(REPO_ROOT, '.github', 'dependabot.yml'))) {
    throw new Error('Test 20 Failed: .github/dependabot.yml missing!');
  }

  console.log('✓ Test 20 Passed: Decoupled domain architecture, edge security configuration, and standalone builder verified.');
}

runTests().catch(err => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
