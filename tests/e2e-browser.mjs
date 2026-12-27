#!/usr/bin/env node
/**
 * Real-Browser End-to-End & Cross-Device Layout Verification (Playwright: Chromium + WebKit)
 * Tests the full user journey under strict CSP headers and audits responsive geometry across
 * a 5-viewport device matrix (320px iPhone SE -> 1440px Desktop) on both Chromium and WebKit:
 *   1. Open tools/builder.html over localhost with strict CSP
 *   2. Verify empty initial passphrase (no prefilled public sample passphrase)
 *   3. Generate 6-word Diceware passphrase & test Google 4+4 backup code parsing
 *   4. Encrypt & download compiled index.html
 *   5. Serve compiled index.html with public/_headers CSP & unlock in real browser
 *   6. Verify live TOTP generation, backup code toggle, QR canvas rendering, Lock & Purge
 *   7. Audit multi-viewport layout geometry (overflow, clipping, header overlap, iOS 16px inputs)
 *      across Chromium & WebKit and optionally save full-page screenshots to SCREENSHOT_DIR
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

const VIEWPORTS = [
  { name: 'iphone-se-320', width: 320, height: 568, mobile: true },
  { name: 'iphone-390', width: 390, height: 844, mobile: true, screenshot: true },
  { name: 'iphone-landscape-844', width: 844, height: 390, mobile: true },
  { name: 'ipad-768', width: 768, height: 1024, mobile: false, screenshot: true },
  { name: 'desktop-1440', width: 1440, height: 900, mobile: false, screenshot: true }
];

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

async function assertViewportLayout(page, label, viewport, screenshotDir, engineName) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.waitForTimeout(100);

  const report = await page.evaluate(({ checkMobileInputs }) => {
    const issues = [];
    const innerWidth = window.innerWidth;
    const scrollWidth = document.documentElement.scrollWidth;
    if (scrollWidth > innerWidth + 1) {
      issues.push(`Horizontal overflow: scrollWidth=${scrollWidth} > innerWidth=${innerWidth}`);
    }

    const isInsideScrollX = (el) => {
      let cur = el.parentElement;
      while (cur && cur !== document.body) {
        const ox = getComputedStyle(cur).overflowX;
        if (ox === 'auto' || ox === 'scroll') return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const checkedSelectors = 'header, .card, .btn, button, a.btn, input, textarea, select, .vault-action-bar';
    for (const el of document.querySelectorAll(checkedSelectors)) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (!isInsideScrollX(el) && (rect.left < -1 || rect.right > innerWidth + 1)) {
        const idHint = el.id ? `#${el.id}` : (el.className ? `.${String(el.className).trim().split(/\s+/)[0]}` : el.tagName.toLowerCase());
        issues.push(`Element ${idHint} clipped/off-screen: left=${rect.left.toFixed(1)}, right=${rect.right.toFixed(1)} (viewport=${innerWidth})`);
        if (issues.length >= 10) break;
      }
      if (checkMobileInputs && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (!['hidden', 'checkbox', 'radio', 'file'].includes(type)) {
          const fsPx = parseFloat(style.fontSize);
          if (fsPx < 15.9) {
            const idHint = el.id ? `#${el.id}` : el.tagName.toLowerCase();
            issues.push(`Mobile input ${idHint} font-size=${fsPx.toFixed(1)}px < 16px (triggers iOS Safari auto-zoom)`);
          }
        }
      }
    }

    // Check direct header children for unintended overlap
    for (const rowSel of ['.studio-header', '.brand-wrap', '.header-actions']) {
      const row = document.querySelector(rowSel);
      if (!row) continue;
      const kids = Array.from(row.children).filter((c) => {
        const s = getComputedStyle(c);
        const r = c.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      });
      for (let i = 0; i < kids.length; i++) {
        for (let j = i + 1; j < kids.length; j++) {
          const a = kids[i].getBoundingClientRect();
          const b = kids[j].getBoundingClientRect();
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 2 && overlapY > 2) {
            issues.push(`Header overlap inside ${rowSel} (${overlapX.toFixed(1)}x${overlapY.toFixed(1)}px)`);
          }
        }
      }
    }

    return issues;
  }, { checkMobileInputs: viewport.width <= 640 });

  if (screenshotDir && viewport.screenshot) {
    fs.mkdirSync(screenshotDir, { recursive: true });
    const filePath = path.join(screenshotDir, `${engineName}-${label}-${viewport.name}.png`);
    await page.screenshot({ path: filePath, fullPage: true });
  }

  if (report.length > 0) {
    throw new Error(`[${engineName} ${label} @ ${viewport.name}] Layout check failed:\n  - ${report.join('\n  - ')}`);
  }
}

async function runE2E() {
  const pw = await loadPlaywright();
  const builderHtml = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'builder.html'), 'utf8');
  const terminalHeaders = parseHeadersFile(path.join(REPO_ROOT, 'public', '_headers'));
  const screenshotDir = process.env.SCREENSHOT_DIR || '';

  const routes = {
    '/builder.html': {
      body: builderHtml,
      headers: {
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';"
      }
    }
  };

  const { server, baseUrl } = await startStaticServer(routes);
  const browser = await pw.chromium.launch({ headless: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idrec-e2e-'));
  let compiledPassphrase = '';

  try {
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();

    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });

    console.log('[E2E 1/6] Loading Vault Studio under strict CSP (Chromium)...');
    await page.goto(`${baseUrl}/builder.html`, { waitUntil: 'domcontentloaded' });

    const initialPass = await page.locator('#passphrase').inputValue();
    if (initialPass !== '') {
      throw new Error(`Expected empty initial passphrase on startup, got: '${initialPass}'`);
    }

    console.log('[E2E 2/6] Generating unbiased 6-word Diceware passphrase & verifying Google 4+4 backup codes...');
    await page.locator('#btn-generate-diceware').click();
    compiledPassphrase = await page.locator('#passphrase').inputValue();
    if (compiledPassphrase.trim().split(/\s+/).length !== 6) {
      throw new Error(`Expected 6-word passphrase, got: '${compiledPassphrase}'`);
    }

    // Select the Google Backup Codes card in sidebar and enter native Google 4+4 spaced format
    await page.locator('.sidebar-card-row', { hasText: 'Google 2SV Backup Codes' }).locator('.sidebar-card-info').click();
    const codesTextarea = page.locator('.card-item:visible .codes-textarea');
    await codesTextarea.fill('1. 2345 6789\n2. 3456 7890\n3. 4567 8901');
    const badgeText = await page.locator('.card-item:visible .codes-badge').textContent();
    if (!badgeText || !badgeText.includes('3 codes parsed')) {
      throw new Error(`Expected '3 codes parsed' for Google 4+4 format, got: '${badgeText}'`);
    }

    console.log('[E2E 3/6] Encrypting vault & downloading compiled index.html...');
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

    console.log('[E2E 4/6] Unlocking compiled recovery terminal in fresh browser page...');
    const termPage = await context.newPage();
    termPage.on('pageerror', (err) => errors.push(`terminal pageerror: ${err.message}`));
    termPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`terminal console.error: ${msg.text()}`);
    });

    await termPage.goto(`${baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
    await termPage.locator('#passphrase-input').fill(compiledPassphrase);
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

    console.log('[E2E 5/6] Testing Lock & Purge cleanup...');
    await termPage.locator('button', { hasText: 'Lock & Purge' }).click();
    await termPage.locator('#lock-screen').waitFor({ state: 'visible' });
    const passAfterLock = await termPage.locator('#passphrase-input').inputValue();
    const typeAfterLock = await termPage.locator('#passphrase-input').getAttribute('type');
    if (passAfterLock !== '' || typeAfterLock !== 'password') {
      throw new Error(`Lock & Purge failed to reset passphrase input (val='${passAfterLock}', type='${typeAfterLock}')`);
    }

    console.log('[E2E 6/6] Running multi-device layout audit (320px -> 1440px) on Chromium & WebKit...');
    const engines = [
      { name: 'chromium', browserType: pw.chromium, existing: browser },
      { name: 'webkit', browserType: pw.webkit, existing: null }
    ];

    for (const eng of engines) {
      const engBrowser = eng.existing || await eng.browserType.launch({ headless: true });
      const engCtx = await engBrowser.newContext();
      const engPage = await engCtx.newPage();
      engPage.on('pageerror', (err) => errors.push(`${eng.name} pageerror: ${err.message}`));
      engPage.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(`${eng.name} console.error: ${msg.text()}`);
      });

      try {
        // 1. Vault Studio
        await engPage.goto(`${baseUrl}/builder.html`, { waitUntil: 'domcontentloaded' });
        for (const vp of VIEWPORTS) {
          await assertViewportLayout(engPage, 'studio', vp, screenshotDir, eng.name);
        }

        // 2. Recovery Terminal (Lock Screen)
        await engPage.goto(`${baseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
        for (const vp of VIEWPORTS) {
          await assertViewportLayout(engPage, 'terminal-lock', vp, screenshotDir, eng.name);
        }

        // 3. Recovery Terminal (Unlocked Vault)
        await engPage.locator('#passphrase-input').fill(compiledPassphrase);
        await engPage.locator('#decrypt-btn').click();
        await engPage.locator('#vault-screen').waitFor({ state: 'visible', timeout: 20000 });
        for (const vp of VIEWPORTS) {
          await assertViewportLayout(engPage, 'terminal-unlocked', vp, screenshotDir, eng.name);
        }
      } finally {
        await engCtx.close();
        if (!eng.existing) await engBrowser.close();
      }
    }

    if (errors.length > 0) {
      throw new Error(`Browser reported runtime/CSP errors:\n${errors.join('\n')}`);
    }

    console.log('✓ Full Chromium + WebKit E2E & 5-viewport layout audit passed with zero console/CSP errors!');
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
