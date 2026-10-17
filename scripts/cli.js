#!/usr/bin/env node
/**
 * Cold-Start Identity Recovery Protocol — Interactive CLI Wizard
 *
 * Automates:
 *   Pillar 1: Building & deploying the zero-dependency Web Terminal
 *   Pillar 2: Generating and synchronizing the DNS TXT Dead-Drop
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { subtle, getRandomValues } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  encryptPayload,
  evaluatePassphraseEntropy,
  normalizePassphrase,
  escapeHtmlAttr
} from './encrypt.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

import { DICEWARE_WORDS } from './diceware-words.js';

function generateDiceware() {
  const arr = new Uint32Array(6);
  getRandomValues(arr);
  return Array.from(arr).map(n => DICEWARE_WORDS[n % DICEWARE_WORDS.length]).join(' ');
}

function promptText(question, isMasked = false) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (!isMasked) {
      rl.question(question, ans => {
        rl.close();
        resolve(ans.trim());
      });
      return;
    }

    // Masked input
    process.stdout.write(question);
    let input = '';
    const stdin = process.stdin;
    const isRaw = stdin.isRaw;
    if (stdin.setRawMode) stdin.setRawMode(true);
    stdin.resume();

    const onData = (data) => {
      const str = data.toString();
      for (let i = 0; i < str.length; i++) {
        const char = str[i];
        if (char === '\n' || char === '\r' || char === '\u0004') {
          stdin.removeListener('data', onData);
          if (stdin.setRawMode) stdin.setRawMode(isRaw);
          rl.close();
          process.stdout.write('\n');
          resolve(input.trim());
          return;
        } else if (char === '\u0003') {
          process.exit();
        } else if (char === '\u007f' || char === '\b') {
          if (input.length > 0) {
            input = input.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          input += char;
          process.stdout.write('*');
        }
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const args = process.argv.slice(2);

  // If user passed existing payload or script arguments directly, forward to deploy.sh if available
  if (args.length > 0 && fs.existsSync(path.join(REPO_ROOT, 'scripts', 'deploy.sh')) && process.platform !== 'win32') {
    const child = spawn(path.join(REPO_ROOT, 'scripts', 'deploy.sh'), args, { stdio: 'inherit' });
    child.on('exit', code => process.exit(code || 0));
    return;
  }

  console.log('\n=============================================================');
  console.log('  🛡️  Cold-Start Identity Recovery Protocol — Setup Wizard');
  console.log('=============================================================');
  console.log('This wizard configures your disaster-recovery credential kit:');
  console.log('  • Pillar 1: Single-file encrypted Web Recovery Terminal');
  console.log('  • Pillar 2: Secondary DNS TXT Dead-Drop (queryable via DoH)\n');

  // Step 1: Payload source
  let payloadPath = 'payload.json';
  if (!fs.existsSync(payloadPath)) {
    const defaultTemplate = path.join(REPO_ROOT, 'templates', 'sample-payload.json');
    if (fs.existsSync(defaultTemplate)) {
      console.log(`Notice: 'payload.json' not found in current directory.`);
      const answer = await promptText(`Create a starter 'payload.json' from template? [Y/n]: `);
      if (answer.toLowerCase() === 'n') {
        console.log('Aborting. Please create a payload.json file first.');
        process.exit(0);
      }
      fs.copyFileSync(defaultTemplate, 'payload.json');
      console.log(`✓ Created 'payload.json' template.`);
      console.log(`⚠️  Please populate 'payload.json' with your emergency credentials, then re-run.`);
      const editNow = await promptText(`Would you like to proceed with the sample template for testing? [y/N]: `);
      if (editNow.toLowerCase() !== 'y') {
        process.exit(0);
      }
    } else {
      console.error(`Error: payload.json not found.`);
      process.exit(1);
    }
  }

  const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
  payload.metadata = payload.metadata || {};
  payload.metadata.generatedAt = new Date().toISOString();
  if (payload.metadata.staleAfterMonths === undefined) {
    payload.metadata.staleAfterMonths = 6;
  }

  // Step 2: Passphrase
  console.log('\n--- Step 2: Diceware Passphrase ---');
  console.log('[1] Enter my own 6-word Diceware passphrase');
  console.log('[2] Generate a cryptographically secure 6-word Diceware passphrase (~77.5 bits)');
  const passChoice = await promptText('Select [1 or 2, default 2]: ');

  let passphrase = '';
  if (passChoice === '1') {
    while (true) {
      passphrase = await promptText('Enter 6-word Diceware passphrase: ', true);
      const evalRes = evaluatePassphraseEntropy(passphrase);
      if (!evalRes.valid) {
        console.log(`❌ ${evalRes.reason}. Please try again.\n`);
        continue;
      }
      console.log(`✓ Strong passphrase accepted (${evalRes.wordCount} words, ~77.5 bits entropy).\n`);
      break;
    }
  } else {
    passphrase = generateDiceware();
    console.log('\n🔑 Generated Passphrase:');
    console.log(`\x1b[32m\x1b[1m  ${passphrase}  \x1b[0m\n`);
    console.log('⚠️  WRITE THIS DOWN ON PHYSICAL PAPER OR MEMORIZE IT.');
    console.log('This 6-word phrase (~77.5 bits entropy) is the ONLY key to decrypt your recovery terminal.\n');
    await promptText('Press Enter once you have securely written it down...');
  }

  // Step 3: Recovery Domain
  console.log('\n--- Step 3: Recovery DNS Domain ---');
  const recoveryDomain = await promptText('Enter your recovery domain (e.g. sos.yourdomain.com): ') || 'sos.yourdomain.com';

  // Step 4: Encrypt
  console.log('\n--- Step 4: Encrypting Payload ---');
  console.log('Deriving key with PBKDF2 (600,000 iterations SHA-256) and AES-GCM-256...');
  const ciphertextB64 = await encryptPayload(payload, passphrase);
  console.log(`✓ Ciphertext generated (${ciphertextB64.length} Base64 characters)`);

  // Step 5: Pillar 1 - HTML Web Terminal
  const templatePath = path.join(REPO_ROOT, 'public', 'index.html');
  if (fs.existsSync(templatePath)) {
    let html = fs.readFileSync(templatePath, 'utf8');
    html = html.replace(
      /const EMBEDDED_CIPHERTEXT = "[^"]*";/,
      `const EMBEDDED_CIPHERTEXT = "${ciphertextB64}";`
    );
    html = html.replace(
      /<meta name="vault-generated-at" content="[^"]*">/,
      `<meta name="vault-generated-at" content="${escapeHtmlAttr(payload.metadata.generatedAt)}">`
    );
    html = html.replace(
      /<meta name="vault-stale-after-months" content="[^"]*">/,
      `<meta name="vault-stale-after-months" content="${escapeHtmlAttr(String(payload.metadata.staleAfterMonths))}">`
    );
    html = html.replace(
      /<meta name="recovery-dns-domain" content="[^"]*">/,
      `<meta name="recovery-dns-domain" content="${escapeHtmlAttr(recoveryDomain)}">`
    );
    fs.writeFileSync('recovery-vault.html', html, 'utf8');
    console.log(`✓ Pillar 1: Generated standalone 'recovery-vault.html' (Ready to host on Cloudflare / Netlify / Vercel)`);
  }

  // Step 6: Pillar 2 - DNS TXT Dead-Drop
  console.log('\n=============================================================');
  console.log('  📡 Pillar 2: Publish Your DNS TXT Dead-Drop');
  console.log('=============================================================');
  console.log(`Add the following TXT record to your DNS provider (Cloudflare, Route 53, Namecheap, etc.):\n`);
  console.log(`  Record Type:  TXT`);
  console.log(`  Record Name:  ${recoveryDomain} (or '${recoveryDomain.split('.')[0]}' depending on your DNS provider)`);
  console.log(`  TTL:          120 seconds (or Auto)`);
  console.log(`  Value:`);
  console.log(`-------------------------------------------------------------`);
  console.log(ciphertextB64);
  console.log(`-------------------------------------------------------------\n`);
  console.log(`Why this matters:`);
  console.log(`If your web host is ever unreachable, censored, or expired, you can unlock`);
  console.log(`your credentials on any machine by entering '${recoveryDomain}' — the app`);
  console.log(`will pull this TXT record automatically via Cloudflare and Google DoH!\n`);

  console.log('=============================================================');
  console.log('  ✅ Setup Complete');
  console.log('=============================================================');
  console.log('1. Host recovery-vault.html on Cloudflare Pages or Netlify Drop.');
  console.log('2. Add the TXT record above in your DNS dashboard.');
  console.log('3. Shred plaintext: rm -P payload.json (or shred -u payload.json)\n');
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
