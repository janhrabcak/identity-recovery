# Security Policy

## Reporting a Vulnerability

We take the security of the Cold-Start Identity Recovery Protocol seriously. If you discover a security vulnerability or cryptographic weakness, please report it responsibly.

**Please DO NOT file a public issue.**

Instead, please report vulnerabilities responsibly by:
- Opening a report via [GitHub Private Vulnerability Reporting](https://github.com/janhrabcak/identity-recovery/security/advisories/new) on this repository.

Please include:
- A description of the vulnerability.
- Steps to reproduce or proof-of-concept payload.
- Potential impact on confidentiality, integrity, or client memory.

We will acknowledge receipt within 48 hours and coordinate remediation before public disclosure.

---

## Scope & Cryptographic Architecture

| Layer | Standard / Implementation |
|---|---|
| **Cipher** | AES-GCM-256 (NIST SP 800-38D, 12-byte IV, 16-byte authentication tag) |
| **KDF** | PBKDF2 with HMAC-SHA-256, 600,000 iterations (OWASP password storage guidelines) |
| **Passphrase** | 6-word Diceware passphrase (~77.5 bits entropy, 7,776-word EFF list, unbiased rejection sampling / `crypto.randomInt`) with NFKC normalization |
| **Network Boundaries** | Strict Content Security Policy (`default-src 'none'`, `object-src 'none'`), zero external dependencies |
| **Memory & CLI Sanitation** | Immediate `passphraseBytes` zero-fill, ephemeral DOM lifecycle, 45s & `pagehide` clipboard auto-scrubbing, unlocked-only panic lock (`Esc` x 3), env-only CLI/provider secrets |

---

## In-Scope vs. Out-of-Scope

### In-Scope
- Implementation bugs in cryptographic derivation, encryption, or decryption routines.
- Cross-Site Scripting (XSS) or DOM injection flaws in recovery terminals or web builder.
- Bypasses of the Content Security Policy (CSP) or HTTP security headers.
- Information leaks via clipboard, browser caching, or local storage.
- DoH parser flaws or SSRF/injection in synchronization scripts.

### Out-of-Scope
- Weak user passphrases that explicitly bypassed entropy warnings (`--allow-low-entropy`).
- Physical keyloggers or kernel-level malware on the recovery terminal hardware itself.
- Attacks requiring full root or debugger access to the browser process while the vault is unlocked in memory.
- Social engineering or physical coercion of the vault owner.
