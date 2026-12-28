# 🛡️ Vault Client Features & Security Controls

`public/index.html` is a standalone, single-file recovery terminal designed for disaster scenarios where you must access credentials from an untrusted public computer (hotel business center, kiosk, or borrowed device).

---

## 1. Minimalist Lock Screen & Live Diceware Counter
- Clean, distraction-free UI eliminating cryptographic noise.
- **Live Diceware Counter:** Real-time `X / 6 words` badge turns green (`✓ 6 / 6 words`) when valid and strong (~77.5 bits entropy).
- Masked password input with instant Show/Hide toggle (`aria-pressed`), plain-English helper guidance, and editable Recovery DNS Domain input (`#dns-domain-input`) for universal DNS dead-drop fetching.
- Automatically handles Unicode NFKC normalization and whitespace collapsing.

---

## 2. ⏱️ In-Browser Live TOTP Generator
- Storing base32 TOTP seeds in your payload (e.g. `"totpSeeds": { "Google": "JBSWY3..." }`) enables live authenticator code generation directly inside the recovery terminal.
- **Zero Dependencies:** Pure WebCrypto HMAC-SHA1 calculation updating every 30 seconds.
- **Progress Bar:** Real-time visual countdown timer showing remaining seconds before rotation.
- Eliminates dependency on a finite pool of single-use backup codes.

---

## 3. 🚨 Panic Keybind (`Escape` × 3)
- If someone approaches you while viewing secrets on an untrusted public terminal, press `Escape` **3 times in rapid succession** (<1500ms).
- **Instant Response:** Full-screen red flash confirmation, immediate memory nullification, DOM wipe, session storage reset, and OS clipboard scrub.

---

## 4. 📱 Offline QR Code Generator
- Generates high-contrast QR codes directly on an HTML5 `<canvas>` using an inlined, heavily audited Nayuki QR library.
- Click **"📱 QR"** next to your password manager secret key, seed phrase, or notes to scan credentials onto a newly procured phone camera without typing long characters manually.
- 100% offline—no third-party image generation APIs or CDN requests.

---

## 5. 📥 Secure Plaintext Export (Blob Download)
- Once you reach a newly procured trusted machine, you can export the decrypted payload as a JSON file.
- Uses ephemeral `URL.createObjectURL(new Blob(...))` for local client-side file generation.
- Includes a warning prompt reminding you to securely shred the file after importing it into your password manager.

---

## 6. Single-Use Backup Code Strikethrough Tracker
- 2SV backup codes (Google, GitHub, Apple, etc.) are single-use. The tracker helps prevent burning or re-trying used codes under stress.
- Clicking any code strikes it through (`text-decoration: line-through`) and marks it `[USED]`.
- **"⚡ Copy Next Unused Code":** One-click button copies the next unstruck code, scrolls it into view, and highlights it.
- **Session Persistence:** Preserved in `sessionStorage` (scoped to `recovery_used_codes_<canaryCode>`) so accidental browser refreshes do not lose your place.

---

## 7. Universal Clipboard Auto-Scrubbing
- Dedicated one-click copy buttons for all fields with visual confirmation (`✓ Copied! (clears in 45s)`) and a live 1-second auto-scrub countdown bar with an inline **Clear Now** button.
- Sticky top action bar (hidden when printing) keeping **Print Sheet**, **Export JSON**, **Esc ×3 Panic Lock**, and **Lock & Purge** always reachable.
- **45s Timed Wipe:** Schedules an automatic clipboard wipe (overwriting with blank space `" "`) after 45 seconds.
- **Focus Catch-Up:** If the 45s timer fires while you are in another tab (e.g., signing in to Google), the clipboard is immediately scrubbed as soon as you refocus the recovery tab.
- **Manual Clean:** Dedicated `🧹 Clear Clipboard` button to wipe credentials on demand.

---

## 8. High-Stress Emergency Paper Printout (`@media print`)
- Formats the decrypted vault into a high-contrast, ink-saving black-and-white 2-column layout.
- Strips out all interactive buttons, inputs, and dark backgrounds.
- Used codes retain their strikethrough and receive explicit `[USED]` stamps.
- Triggerable via the `🖨️ Print Sheet` button or standard `Ctrl+P`.

---

## 9. 🛠️ Split-Pane Vault Studio Workspace (`tools/builder.html`)
- **100% In-Browser WebCrypto:** Encrypts `payload.json` or interactive form fields using `window.crypto.subtle` with 600,000 PBKDF2 rounds and AES-GCM-256.
- **Strict Zero-Network CSP:** Configured with `default-src 'none'`, ensuring your credentials can never be leaked to any server.
- **Open & Edit Existing Encrypted `index.html` (Zero Plaintext on Disk):** Click **🔓 Open Encrypted Vault** in the Studio header to load an existing encrypted `index.html`, enter your passphrase, and decrypt it directly into editable cards in browser RAM—ideal for rotating backup codes without writing plaintext JSON to disk.
- **Native Deflate-Raw Compression (v2 Wire Format):** Automatically compresses vaults with browser-native `CompressionStream('deflate-raw')` before AES-GCM encryption (shrinking typical DNS TXT ciphertext by ~50% while remaining 100% backward-compatible with v1 uncompressed vaults).
- **Split-Pane Ergonomics & Guided Onboarding:** Persistent left rail with vault deck overview, quick-add palette, live 3-step readiness checklist, dismissible sample-data banner ("Start Fresh"), inline validation errors (no blocking popups), and unsaved-changes guard.
- **Real-Time Live Terminal Preview (with Live TOTP):** Displays an authentic, synchronized mockup of how the selected credential card appears inside the decrypted terminal ([`public/index.html`](../public/index.html)), computing real WebCrypto 6-digit TOTP codes and flagging invalid Base32 seeds before you encrypt.
- **Embedded Diceware Engine:** Generates high-entropy 6-word phrases (~77.5 bits entropy) using `crypto.getRandomValues` and the official 7,776-word EFF Large Wordlist, with prominent generate/copy actions, numbered word pills when revealed, and live entropy indicators.
- **Intelligent Input Parsing:** Auto-cleans and counts pasted Google backup codes, handles dynamic TOTP account seeds, and imports/exports schema JSON files.
- **Pre-Flight In-Memory Verification:** Cryptographically tests decryption against the canary code in memory before allowing download.
- **Guided 2-Step Deployment (+ Optional DNS Backup):** Step 1 downloads `index.html`, Step 2 guides 60-second drag-and-drop hosting, and an optional collapsible Step 3 exposes 1-click copy for both raw and RFC 1035 255-byte chunked DNS TXT records.
