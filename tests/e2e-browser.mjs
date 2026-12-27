#!/usr/bin/env node
/**
 * Real-Browser End-to-End Verification (Playwright / Chromium)
 * Tests the full user journey under strict CSP headers:
 *   1. Open tools/builder.html over localhost with strict CSP
 *   2. Verify empty initial passphrase (no prefilled public sample passphrase)
 *   3. Generate 6-word Diceware passphrase & test Google 4+4 backup code parsing
 *   4. Encrypt & download compiled index.html
 *   5. Serve compiled index.html with public/_headers CSP & unlock in real browser
 *   6. Verify live TOTP generation, backup code toggle, QR canvas rendering, Lock & Purge, and zero CSP/console errors
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_DIR) {
    const req = createRequire(path.join(process.env.PLAYWRIGHT_DIR, 'package.json'));
    return req('playwright');
  }
  try {
    return await import('playwright');
  } catch (err) {
    console.error('Playwright is not installed. Install into an isolated dir and set PLAYWRIGHT_DIR=/tmp/pw-e2e');
    throw err;
  }
}

function parseHeadersFile(filePath) {
  const headers = {};
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s+([A-Za-z0-9-]+):\s*(.+)$/);
    if (m) headers[m[1]] = m[2].trim();
  }
  return headers;
}

function startStaticServer(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const route = routes[urlPath];
      if (!route) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...(route.headers || {}) });
      res.end(route.body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function runE2E() {
  const { chromium } = await loadPlaywright();
  const builderHtml = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'builder.html'), 'utf8');
  const terminalHeaders = parseHeadersFile(path.join(REPO_ROOT, 'public', '_headers'));

  const routes = {
    '/builder.html': {
      body: builderHtml,
      headers: {
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';"
      }
    }
  };

  const { server, baseUrl } = await startStaticServer(routes);
  const browser = await chromium.launch({ headless: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idrec-e2e-'));

  try {
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();

    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });

    console.log('[E2E 1/5] Loading Vault Studio under strict CSP...');
    await page.goto(`${baseUrl}/builder.html`, { waitUntil: 'domcontentloaded' });

    const initialPass = await page.locator('#passphrase').inputValue();
    if (initialPass !== '') {
      throw new Error(`Expected empty initial passphrase on startup, got: '${initialPass}'`);
    }

    console.log('[E2E 2/5] Generating unbiased 6-word Diceware passphrase & verifying Google 4+4 backup codes...');
    await page.locator('#btn-generate-diceware').click();
    const passphrase = await page.locator('#passphrase').inputValue();
    if (passphrase.trim().split(/\s+/).length !== 6) {
      throw new Error(`Expected 6-word passphrase, got: '${passphrase}'`);
    }

    // Select the Google Backup Codes card in sidebar and enter native Google 4+4 spaced format
    await page.locator('.sidebar-card-row', { hasText: 'Google 2SV Backup Codes' }).locator('.sidebar-card-info').click();
    const codesTextarea = page.locator('.card-item:visible .codes-textarea');
    await codesTextarea.fill('1. 2345 6789\n2. 3456 7890\n3. 4567 8901');
    const badgeText = await page.locator('.card-item:visible .codes-badge').textContent();
    if (!badgeText || !badgeText.includes('3 codes parsed')) {
      throw new Error(`Expected '3 codes parsed' for Google 4+4 format, got: '${badgeText}'`);
    }

    console.log('[E2E 3/5] Encrypting vault & downloading compiled index.html...');
    await page.locator('#btn-build-vault').click();
    await page.locator('#view-deploy').waitFor({ state: 'visible', timeout: 20000 });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#btn-download-html').click()
    ]);
    const downloadedPath = path.join(tmpDir, 'index.html');
    await download.saveAs(downloadedPath);
    const compiledHtml = fs.readFileSync(downloadedPath, 'utf8');
    if (!compiledHtml.includes('const EMBEDDED_CIPHERTEXT = "') || compiledHtml.includes('const EMBEDDED_CIPHERTEXT = "";')) {
      throw new Error('Downloaded index.html does not contain embedded ciphertext!');
    }

    // Mount compiled recovery terminal under exact production public/_headers
    routes['/index.html'] = { body: compiledHtml, headers: terminalHeaders };

    console.log('[E2E 4/5] Unlocking compiled recovery terminal in fresh browser page...');
    const termPage = await context.newPage();
    termPage.on('pageerror', (err) => errors.push(`terminal pageerror: ${err.message}`));
    termPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`terminal console.error: ${msg.text()}`);
    });

    await termPage.goto(`${baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
    await termPage.locator('#passphrase-input').fill(passphrase);
    await termPage.locator('#decrypt-btn').click();
    await termPage.locator('#vault-screen').waitFor({ state: 'visible', timeout: 20000 });

    // Verify cards, TOTP live 6-digit code, backup code strikethrough, and QR canvas
    const totpText = await termPage.locator('[id^="totp-code-"]').first().textContent();
    if (!totpText || !/^\d{3}\s\d{3}$/.test(totpText.trim())) {
      throw new Error(`Expected live 6-digit TOTP code, got: '${totpText}'`);
    }

    const firstCodeCard = termPage.locator('.code-card').first();
    await firstCodeCard.click();
    const isUsed = await firstCodeCard.evaluate((el) => el.classList.contains('used'));
    if (!isUsed) {
      throw new Error('Clicking backup code card did not mark it as used!');
    }

    await termPage.locator('button', { hasText: 'QR' }).first().click();
    await termPage.locator('#qr-modal').waitFor({ state: 'visible' });
    const qrWidth = await termPage.locator('#qr-canvas').evaluate((c) => c.width);
    if (qrWidth <= 0) {
      throw new Error('QR canvas failed to render!');
    }
    await termPage.locator('#qr-modal button', { hasText: 'Close' }).click();

    console.log('[E2E 5/5] Testing Lock & Purge cleanup and verifying zero console/CSP errors...');
    await termPage.locator('button', { hasText: 'Lock & Purge' }).click();
    await termPage.locator('#lock-screen').waitFor({ state: 'visible' });
    const passAfterLock = await termPage.locator('#passphrase-input').inputValue();
    const typeAfterLock = await termPage.locator('#passphrase-input').getAttribute('type');
    if (passAfterLock !== '' || typeAfterLock !== 'password') {
      throw new Error(`Lock & Purge failed to reset passphrase input (val='${passAfterLock}', type='${typeAfterLock}')`);
    }

    if (errors.length > 0) {
      throw new Error(`Browser reported runtime/CSP errors:\n${errors.join('\n')}`);
    }

    console.log('✓ Full real-browser E2E journey passed with zero console/CSP errors!');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runE2E().catch((err) => {
  console.error('E2E test failed:', err);
  process.exit(1);
});
