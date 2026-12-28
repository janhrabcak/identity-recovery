/**
 * Shared Zero-Dependency Runtime for Cold-Start Identity Recovery Protocol.
 * Single source of truth used by Node CLI (scripts/encrypt.js) and inlined into
 * Recovery Terminal (public/index.html) and Vault Studio (tools/builder.html)
 * by scripts/build-builder.js (`npm run build`).
 *
 * Wire format:
 *   Base64([salt (16B)][iv (12B)][AES-GCM-256 ciphertext + 16B tag])
 *   Plaintext v1: raw UTF-8 JSON
 *   Plaintext v2: [0x02, 0x7A] + raw DEFLATE (CompressionStream('deflate-raw')) UTF-8 JSON
 */

export const PBKDF2_ITERATIONS = 600000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
const COMPRESSED_MAGIC_0 = 0x02;
const COMPRESSED_MAGIC_1 = 0x7a; // 'z'

function getWebCrypto() {
  if (typeof window !== 'undefined' && window.crypto && window.crypto.subtle) {
    return window.crypto;
  }
  if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
    return globalThis.crypto;
  }
  throw new Error('WebCrypto API (crypto.subtle) is unavailable in this environment.');
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function escapeHtmlAttr(str) {
  return escapeHtml(str);
}

export function normalizePassphrase(passphrase) {
  if (!passphrase || typeof passphrase !== 'string') return '';
  return passphrase.trim().normalize('NFKC').replace(/\s+/g, ' ');
}

export function evaluatePassphraseEntropy(passphrase) {
  const res = { valid: false, reason: '', wordCount: 0, charCount: 0, uniqueCount: 0, normalized: '', strength: 'weak' };
  if (!passphrase || typeof passphrase !== 'string' || passphrase.trim().length === 0) {
    res.reason = 'Passphrase must be a non-empty string.';
    return res;
  }
  const normalized = normalizePassphrase(passphrase);
  const words = normalized.split(' ').filter(function(w) { return w.length > 0; });
  const unique = new Set(words.map(function(w) { return w.toLowerCase(); }));

  res.wordCount = words.length;
  res.charCount = normalized.length;
  res.uniqueCount = unique.size;
  res.normalized = normalized;

  if (words.length < 6) {
    res.reason = 'Insufficient words (' + words.length + '/6). A minimum 6-word Diceware phrase (~77.5 bits entropy) is required.';
    return res;
  }
  if (normalized.length < 20) {
    res.reason = 'Passphrase too short (' + normalized.length + ' chars). Minimum 20 characters required.';
    return res;
  }
  if (unique.size < 4) {
    res.reason = 'Too many repeated words. Use distinct Diceware words to maintain entropy.';
    return res;
  }
  if (words.some(function(w) { return w.length < 2; })) {
    res.reason = 'Passphrase contains single-letter words. Diceware words should each be at least 2 characters.';
    return res;
  }

  res.valid = true;
  res.strength = words.length >= 6 ? 'strong' : 'valid';
  return res;
}

export function uint8ArrayToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    for (let j = 0; j < sub.length; j++) {
      binary += String.fromCharCode(sub[j]);
    }
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64String) {
  const clean = String(base64String || '').trim().replace(/[\r\n\s]/g, '');
  const binary = atob(clean);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function pipeUint8ThroughStream(bytes, stream) {
  const writer = stream.writable.getWriter();
  const writeDone = writer.write(bytes).then(function() { return writer.close(); });
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    chunks.push(step.value);
    total += step.value.byteLength;
  }
  await writeDone;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

export async function encodeVaultPlaintext(jsonString) {
  const enc = new TextEncoder();
  const rawBytes = enc.encode(jsonString);
  if (typeof CompressionStream === 'function') {
    try {
      const compressed = await pipeUint8ThroughStream(rawBytes, new CompressionStream('deflate-raw'));
      if (compressed.byteLength + 2 < rawBytes.byteLength) {
        const framed = new Uint8Array(compressed.byteLength + 2);
        framed[0] = COMPRESSED_MAGIC_0;
        framed[1] = COMPRESSED_MAGIC_1;
        framed.set(compressed, 2);
        rawBytes.fill(0);
        compressed.fill(0);
        return framed;
      }
      compressed.fill(0);
    } catch (e) {
      // Fall back to uncompressed v1 UTF-8 if deflate-raw is unsupported
    }
  }
  return rawBytes;
}

export async function decodeVaultPlaintext(decryptedBytes) {
  const bytes = decryptedBytes instanceof Uint8Array ? decryptedBytes : new Uint8Array(decryptedBytes);
  if (bytes.byteLength >= 3 && bytes[0] === COMPRESSED_MAGIC_0 && bytes[1] === COMPRESSED_MAGIC_1) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('This vault uses deflate-raw compression, which requires a modern browser (Chrome 80+, Firefox 113+, Safari 16.4+).');
    }
    const inflated = await pipeUint8ThroughStream(bytes.subarray(2), new DecompressionStream('deflate-raw'));
    try {
      return new TextDecoder().decode(inflated);
    } finally {
      inflated.fill(0);
    }
  }
  return new TextDecoder().decode(bytes);
}

export async function deriveVaultKey(passphrase, salt, usages) {
  const webCrypto = getWebCrypto();
  const enc = new TextEncoder();
  const normalized = normalizePassphrase(passphrase);
  const passphraseBytes = enc.encode(normalized);
  try {
    const keyMaterial = await webCrypto.subtle.importKey(
      'raw',
      passphraseBytes,
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    return await webCrypto.subtle.deriveKey(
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

export async function encryptPayloadData(payload, passphrase, options) {
  const opts = options || {};
  const allowLowEntropy = opts.allowLowEntropy === true;
  const entropy = evaluatePassphraseEntropy(passphrase);
  if (!entropy.valid && !allowLowEntropy) {
    throw new Error('Passphrase validation failed: ' + entropy.reason);
  }

  let jsonString;
  if (payload !== null && typeof payload === 'object') {
    jsonString = JSON.stringify(payload);
  } else if (typeof payload === 'string') {
    const parsed = JSON.parse(payload);
    if (parsed === null || typeof parsed !== 'object') {
      throw new Error('Payload JSON must represent an object.');
    }
    jsonString = payload;
  } else {
    throw new Error('Payload must be a non-null JSON string or object.');
  }

  const webCrypto = getWebCrypto();
  const salt = webCrypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = webCrypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveVaultKey(passphrase, salt, ['encrypt']);

  const plaintextBytes = opts.compress === false
    ? new TextEncoder().encode(jsonString)
    : await encodeVaultPlaintext(jsonString);

  let ciphertextBuffer;
  try {
    ciphertextBuffer = await webCrypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      plaintextBytes
    );
  } finally {
    plaintextBytes.fill(0);
  }

  const ciphertextBytes = new Uint8Array(ciphertextBuffer);
  const combined = new Uint8Array(SALT_BYTES + IV_BYTES + ciphertextBytes.byteLength);
  combined.set(salt, 0);
  combined.set(iv, SALT_BYTES);
  combined.set(ciphertextBytes, SALT_BYTES + IV_BYTES);

  return uint8ArrayToBase64(combined);
}

export async function decryptPayloadData(base64Ciphertext, passphrase) {
  if (!passphrase || typeof passphrase !== 'string' || passphrase.trim().length === 0) {
    throw new Error('Passphrase must be a non-empty string.');
  }

  const combined = base64ToUint8Array(base64Ciphertext);
  if (combined.byteLength < SALT_BYTES + IV_BYTES + 16) {
    throw new Error('Ciphertext payload is too short or malformed.');
  }

  const salt = combined.subarray(0, SALT_BYTES);
  const iv = combined.subarray(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const ciphertext = combined.subarray(SALT_BYTES + IV_BYTES);

  const webCrypto = getWebCrypto();
  const key = await deriveVaultKey(passphrase, salt, ['decrypt']);

  try {
    const decryptedBuffer = await webCrypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      ciphertext
    );
    const decryptedBytes = new Uint8Array(decryptedBuffer);
    try {
      const jsonText = await decodeVaultPlaintext(decryptedBytes);
      return JSON.parse(jsonText);
    } finally {
      decryptedBytes.fill(0);
    }
  } catch (err) {
    throw new Error('Decryption failed. Incorrect passphrase or corrupted payload.');
  }
}

export function base32ToBuffer(base32) {
  if (!base32 || typeof base32 !== 'string') {
    throw new Error('Invalid Base32 TOTP secret.');
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleanStr = base32.toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (cleanStr.length === 0) {
    throw new Error('Empty or invalid Base32 TOTP secret.');
  }
  let bits = 0;
  let value = 0;
  let index = 0;
  const output = new Uint8Array((cleanStr.length * 5) / 8 | 0);
  for (let i = 0; i < cleanStr.length; i++) {
    const val = alphabet.indexOf(cleanStr[i]);
    value = (value << 5) | val;
    bits += 5;
    if (bits >= 8) {
      output[index++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  if (index === 0) {
    throw new Error('Base32 TOTP secret is too short.');
  }
  return output.subarray(0, index);
}

export async function generateTOTP(base32Secret, epochMs) {
  const keyBuffer = base32ToBuffer(base32Secret);
  const webCrypto = getWebCrypto();
  const key = await webCrypto.subtle.importKey(
    'raw', keyBuffer, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
  );
  const timeStep = Math.floor((epochMs === undefined ? Date.now() : epochMs) / 30000);
  const timeBuffer = new ArrayBuffer(8);
  const timeView = new DataView(timeBuffer);
  timeView.setUint32(4, timeStep, false);
  const signature = await webCrypto.subtle.sign('HMAC', key, timeBuffer);
  const sigView = new Uint8Array(signature);
  const offset = sigView[sigView.length - 1] & 0x0f;
  const code = (
    ((sigView[offset] & 0x7f) << 24) |
    ((sigView[offset + 1] & 0xff) << 16) |
    ((sigView[offset + 2] & 0xff) << 8) |
    (sigView[offset + 3] & 0xff)
  ) % 1000000;
  return code.toString().padStart(6, '0');
}
