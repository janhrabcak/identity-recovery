# Cold-Start Identity Recovery Protocol — Agent Technical Context & Invariants

## Architecture & Codebase Overview
- **Zero-Dependency Mandate:** Neither the recovery terminal (`public/index.html`) nor the offline compiler (`tools/builder.html`) may import external scripts, CDNs, or styles. Everything runs strictly in browser-native WebCrypto (`window.crypto.subtle`) and standard Node (`node:fs`, `node:path`, `node:url`).
- **Cryptographic Specifications:**
  - PBKDF2-HMAC-SHA256 with 600,000 iterations (exceeds OWASP minimum).
  - 16-byte random salt, 12-byte random IV.
  - AES-GCM-256 with 128-bit authentication tag.
  - Combined binary wire format: `[salt (16B)][iv (12B)][ciphertext + tag]`, encoded as standard Base64.
- **Diceware Passphrase Standard (EFF Large Wordlist):**
  - Standardized on the official **EFF Large Diceware List** (7,776 words, $\approx 12.92$ bits/word) located in `scripts/diceware-words.js`.
  - Default Generator: Both CLI (`scripts/cli.js`) and Web Studio (`tools/builder.html`) generate **6 words** using cryptographically unbiased selection (`crypto.randomInt` in Node, rejection-sampling `secureRandomInt` in WebCrypto — never raw `%` modulo reduction), providing $\approx 77.55$ bits of entropy.
  - Validation Rules: Minimum $\ge 6$ whitespace-delimited words, $\ge 20$ chars, $\ge 4$ unique words, min 2 chars per token.
  - UI State Indicators: `< 6 words` (Incomplete/gray), `6 words` (✓ 6 / 6 words, Strong/green), `> 6 words` (✓ N words, Strong/green).
- **Strict Content-Security-Policy:**
  - Terminal (`public/index.html` `<meta>`): `default-src 'none'; connect-src https://cloudflare-dns.com https://dns.google; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';` (`frame-ancestors 'none'` is enforced via HTTP headers in `public/_headers`, `netlify.toml`, `vercel.json`—never inside `<meta>`, which triggers Chromium/WebKit `console.error`).
  - Builder / Studio (`tools/builder.html` `<meta>`): `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';`
  - Public Platform (`idrecoverykit-site`): Includes `manifest-src 'self'; worker-src 'self'; connect-src 'self' https://cloudflare-dns.com https://dns.google;` so the offline PWA Service Worker (`sw.js`) and `manifest.json` are permitted under `default-src 'none'` (`frame-ancestors 'none'` delivered in HTTP headers only).

---

## Studio Workspace & DOM Security Invariants (`templates/builder.template.html` + `scripts/build-builder.js` -> `tools/builder.html`)
- **Generator Architecture (Standalone HTML Template):** Studio source lives in `templates/builder.template.html` (with `__DEFAULT_INDEX_TEMPLATE_B64__` and `__DICEWARE_WORDS__` placeholders) rather than an inline JS template literal. `scripts/build-builder.js` compiles `templates/builder.template.html`, Base64-encoded `public/index.html`, and `scripts/diceware-words.js` via callback replacers (`() => ...`) into `tools/builder.html` (`npm run build`), preventing template-literal backslash stripping and `$` pattern substitution.
- **Card ID Sanitization & Deduplication (`sanitizeCardId` / `getUniqueCardId`):** Both `public/index.html` and `templates/builder.template.html` strip non-`[a-zA-Z0-9_-]` characters from `item.id` / `data.id` and deduplicate colliding IDs (`-2`, `-3`, …). Never interpolate raw imported `item.id` into inline `onclick` handlers, `innerHTML`, or `querySelector('[data-id="..."]')`.
- **Backup Code Parsing, Validation & Import Preservation (`parseBackupCodes`, `buildServiceOptions`, `addCard`):**
  - `parseBackupCodes()` supports newline/comma/semicolon/tab/multi-space delimiters, strips leading list markers (`1. `, `- `), collapses single-line grouped codes (e.g. Google's `2345 6789` → `23456789`), and allows up to 64-char tokens (preserving Apple's 28-char hyphenated recovery keys).
  - `addCard()` normalizes legacy `type: "totp"` → `totp_group` (handling both `seeds` and single `seed`), falls back unknown types to `key_value`, and `buildServiceOptions()` dynamically preserves non-preset `service` strings instead of clobbering them to `"Other"`. File `<input>` handlers reset `e.target.value = ''` so re-importing the same filename triggers `change`.
  - `buildVaultPayload()` clamps `staleAfterMonths` to `[1, 60]` (defaulting invalid/non-positive values to `6`), `handleBuildVault()` validates `recovery-domain` via `isValidDomain()`, and `triggerDownload()` sets `application/json` for `.json` exports.
- **Terminal Runtime & CLI Invariants (`public/index.html`, `scripts/encrypt.js`, `scripts/cli.js`, `scripts/check-staleness.js`):**
  - `fetchPayloadFromDns()` reads the editable `#dns-domain-input` (falling back to `RECOVERY_DNS_DOMAIN` when blank), enforces a 7s `AbortController` timeout per DoH endpoint (ensuring Cloudflare → Google failover), and accepts TXT ciphertext `>= 60` Base64 chars (supporting minimal encrypted vaults).
  - `base32ToBuffer()` strips all non-`[A-Z2-7]` characters before sizing the `Uint8Array` (avoiding trailing `0x00` bytes on spaced/hyphenated secrets) and throws on empty/invalid input.
  - `copyValue()` caches original button text in `dataset.originalLabel`, clears prior timers so rapid double-clicks never corrupt labels, and drives a live 1-second `#clipboard-notice` countdown with an inline **Clear Now** action (cleared in `scrubClipboard()` and `lockVault()`); the unlocked vault top bar (`.vault-action-bar`) is sticky (hidden in `@media print`) and displays an `Esc ×3` panic lock hint. `loadUsedCodesForCard()` clamps stored `sessionStorage` indices to `[0, codes.length - 1]`; `exportJson()` delays `URL.revokeObjectURL` by `1000ms`; use `el.style.cssText` (not `el.style = ...`).
  - Shared `injectIntoTemplate()` and `isValidDomain()` live in `scripts/encrypt.js` (reused by `scripts/cli.js`), always using callback replacers (`() => ...`) and throwing when `EMBEDDED_CIPHERTEXT` is missing. `createSamplePayload()` loads directly from `templates/sample-payload.json` as the single source of truth; `encryptPayload()` rejects `null`; `--decrypt` honors `ENCRYPT_PASSPHRASE`; direct-run guards use `pathToFileURL(fs.realpathSync(process.argv[1])).href`.
  - `check-staleness.js` runs `git log` with `cwd: path.dirname(htmlFilePath)`, sanitizes newlines in `writeGitHubOutput()`, and applies `AbortSignal.timeout(10000)` to webhook dispatches.
- **Security & Memory Hygiene Invariants (`public/index.html`, `scripts/encrypt.js`, `scripts/cli.js`, `scripts/build-builder.js`, `scripts/providers/`):**
  - Zero-fill intermediate `passphraseBytes.fill(0)` in `finally` immediately after `subtle.importKey()` across `encrypt.js`, `public/index.html`, and `build-builder.js`.
  - Masked CLI prompt (`promptUser` in `encrypt.js`, reused by `cli.js`) must never attach `readline` to `stdout` during TTY raw mode (prevents plaintext echo), must always restore `setRawMode(wasRaw)` on exit/Ctrl+C, and `cli.js` must require confirmation when entering a custom passphrase.
  - Vault Studio (`tools/builder.html`) must never pre-fill the public sample passphrase on startup, must keep a random canary code, and `handleBuildVault()` must block encrypting with the public example phrase (`correct horse battery staple zebra guitar`).
  - Recovery Terminal (`public/index.html`) must scrub the clipboard on `pagehide` whenever `clipboardScrubTimer !== null || pendingClipboardScrub`, purge both `"recovery_used_codes"` and `"recovery_used_codes_*"` in `lockVault()`, reset `#passphrase-input` type to `"password"` and `#ciphertext-input`/`#dns-status-msg`, and gate triple-Escape panic lock on `currentPayload !== null`.
  - Provider `getDeployCommand()` helpers (`scripts/providers/*.js`) must never embed API tokens (`--auth`, `--token`) in CLI strings and must POSIX-quote all non-secret arguments via `shellQuote()`.
  - `.github/workflows/ci.yml` pins all GitHub Actions by commit SHA (`persist-credentials: false`, `timeout-minutes`, `concurrency`), enforces `npm run build && git diff --exit-code tools/builder.html`, runs `tests/ci-security-check.js` (empty `EMBEDDED_CIPHERTEXT` template + secret scan), `shellcheck -S warning scripts/deploy.sh`, a `macos-latest` Bash 3.2/BSD compatibility job, and an isolated Chromium + WebKit Playwright E2E & 5-viewport (`320px`–`1440px`) responsive geometry audit (`tests/e2e-browser.mjs` via `PLAYWRIGHT_DIR`, uploading full-page PNGs via SHA-pinned `actions/upload-artifact` so `package.json` stays zero-dependency). `.github/dependabot.yml` keeps SHA pins current.
- **Resilient Date & Webhook Handling (`public/index.html`, `scripts/check-staleness.js`):**
  - Both `renderStalenessBanner()` and `evaluateVaultFreshness()` must check `Number.isNaN(genDate.getTime())` before calling `.toISOString()`, preventing malformed `generatedAt` values from throwing `RangeError` and locking users out of decrypted vaults.
  - `ntfy.sh` webhook `Title` HTTP headers must be pure ASCII/ISO-8859-1 (never raw Unicode emojis), because Node's Undici `fetch` enforces `ByteString` headers; emojis belong in the `Tags` header.
- **Visual Design System (Obsidian Monochrome):** All three surfaces (`public/index.html`, `templates/builder.template.html` → `tools/builder.html`, and `idrecoverykit-site/index.html`) share one unified palette: `#050505` obsidian canvas (`theme-color`), `#0c0c0d` / `#141416` carbon surfaces, `rgba(255,255,255,0.10)` hairline borders, high-contrast `#ffffff` primary buttons with `#050505` text (and dark `#050505` spinner inside `#decrypt-btn`), neutral zinc typography (`#ffffff`, `#a1a1aa`, `#71717a`), and `#10b981` emerald reserved strictly for live status indicators, verified badges, live TOTP codes, and strong entropy feedback (`@media print` stays crisp black-on-white).
- **Layout Model & Guided Studio UX (`templates/builder.template.html`):**
  - Left rail (`320px`): Persistent Diceware key status, quick-add palette (`#btn-add-pm`, `#btn-add-codes`, etc.), scrollable vault card deck, live 3-step `#build-readiness` checklist (`#ready-passphrase`, `#ready-cards`, `#ready-domain`), and sticky build CTA (`#btn-build-vault`).
  - Center/Right Canvas: Dedicated panels for Passphrase (`#panel-passphrase`, with prominent `#btn-generate-diceware-main`, `#btn-copy-passphrase`, and numbered `#passphrase-word-pills` when revealed), Settings (`#panel-settings`), and Card Editor (`#panel-card-editor`), plus dismissible `#sample-data-banner` (Start Fresh), inline `#studio-error-banner` (replacing modal `alert()` on validation/import errors), `beforeunload` unsaved-edits guard, and HTTP-only `← Home` link (`#home-back-link`).
  - Live Terminal Preview: When editing a credential card, `#live-preview-content` renders the decrypted terminal appearance in real-time, including live WebCrypto HMAC-SHA1 TOTP codes (`generatePreviewTOTP`) with 30s countdown and invalid Base32 warnings.
  - Post-Build Deploy View (`#view-deploy`): Guided Step 1 (Download `index.html`) → Step 2 (Drag-and-Drop hosting) → optional collapsible Step 3 (DNS TXT Backup with raw + RFC 1035 255-byte chunked copy).
- **CLI, `deploy.sh` Portability & DNS Invariants (`scripts/deploy.sh` & `scripts/cli.js`):**
  - `deploy.sh` must remain macOS Bash 3.2 and BSD `grep` compatible: never use `${var^^}` (use `tr '[:lower:]' '[:upper:]'`) and never use GNU-only `\s` in `grep -E` (use `[[:space:]]` via `read_env_var`).
  - `deploy.sh` validates `DEPLOY_PROVIDER` (`cloudflare|netlify|vercel`) upfront before encrypting or shredding, passes `PASSPHRASE` strictly via `ENCRYPT_PASSPHRASE` env var (never `argv`), round-trip decrypts the staged HTML artifact (`$DEPLOY_DIR/index.html` or `public/index.html`) before deploying, and splits Cloudflare DNS TXT payloads into RFC 1035 quoted 255-byte chunks.
  - `deploy.sh` captures `CALLER_CWD="$(pwd)"` before `cd "$REPO_ROOT"` so relative `payload.json` and `.env` paths resolve from the user's invoking directory when run via `npx github:janhrabcak/identity-recovery`.
  - Git worktree verification (`git rev-parse --is-inside-work-tree`) is only enforced in `GIT_PUSH` mode, allowing `DIRECT_UPLOAD` mode to run from `npx` tarballs without `.git`.
- **Negative Decisions:**
  - *Why not a multi-page framework or SPA bundler?* Introducing React, Vue, or Webpack adds build dependencies and supply chain attack surface. Raw HTML/CSS/vanilla JS guarantees zero-supply-chain risk.
  - *Why not a single continuous form?* The original monolithic form stacked dozens of inputs simultaneously, resulting in excessive scrolling and cognitive overload during credential entry.

---

## Automated Verification & Test Invariants
- `tests/test-suite.js` executes 20 automated tests, including real `vm`-sandboxed execution of both `public/index.html` and `tools/builder.html`:
  - **Tests 2 & 3:** Non-tautological rejection checks for wrong passphrases and corrupted ciphertext.
  - **Tests 4, 8, 16, 19:** Execute real `public/index.html` functions (`renderStalenessBanner`, `fetchPayloadFromDns`, `generateTOTP`, `normalizeVaultPayload`, `renderVault`, `toggleCodeUsedForCard`, `lockVault`) inside a Node `vm` DOM sandbox—including invalid `generatedAt` handling and Cloudflare→Google DoH failover.
  - **Tests 13 & 15:** Verify `deploy.sh` syntax, Bash 3.2/BSD-grep portability, `.env` parsing, invalid `--provider` rejection, 255-byte TXT chunking, and real Undici `Request` ByteString validation across `ntfy.sh`/Discord/Slack webhooks.
  - **Test 17:** Enforces zero external scripts/styles, strict CSP, and executes `tools/builder.html` inside `vm` to verify `normalizePassphrase`, cross-compatible `encryptPayload`/`injectIntoTemplate`, `parseBackupCodes` (Google 4+4 & Apple 28-char), `buildServiceOptions`, and `addCard()` normalization (`totp` → `totp_group`, unknown → `key_value`).
  - **Test 18:** Verifies edge security headers (`no-store`, `DENY`, strict CSP) across `vercel.json`, `netlify.toml`, and `generateAllConfigs()` output (including PWA `worker-src`/`manifest-src`/`connect-src 'self'`).
  - **Test 20:** Enforces decoupled domain architecture, standalone builder compilation, and byte-for-byte mirror parity with `../idrecoverykit-site/app/index.html` and `scripts/providers/base-provider.js`.

---

## Mirroring & Synchronization Rule
- Any changes to `tools/builder.html` must be synchronized to the public platform repository at `/home/jh/projects/idrecoverykit-site/app/index.html`.
- Run `npm test` in both repositories after any modification to ensure zero regressions.
