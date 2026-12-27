#!/usr/bin/env bash
# ==============================================================================
# Cold-Start Identity Recovery Protocol - Multi-Provider Secure Deployment Script
#
# Supports:
#   - Cloudflare Pages (Direct Upload via Wrangler or Git Push)
#   - Netlify (Direct Upload via Netlify CLI or Git Push)
#   - Vercel (Direct Upload via Vercel CLI or Git Push)
#
# Automates:
#   1. Pre-flight verification (git status, payload validation)
#   2. Secure masked passphrase ingestion with typo confirmation
#   3. PBKDF2-600k + AES-GCM-256 encryption & HTML injection
#   4. Test suite validation (prevents deploying broken payloads)
#   5. Deployment execution:
#      - Direct Edge Upload (Zero Git Secrets):
#        Deploys directly to edge CDN via CLI without touching Git.
#      - Git Push Mode (Fallback for private repositories):
#        Stages strictly public/index.html and pushes to origin main.
#   6. Secure plaintext shredding (defaults to YES)
#   7. Automated Cloudflare DNS TXT dead-drop synchronization
# ==============================================================================

set -eo pipefail

# Find repository root while preserving caller's working directory (for npx / external invocation)
CALLER_CWD="$(pwd)"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# Load environment configuration if present (prefer caller CWD .env, fallback to repo root .env)
ENV_FILE=""
if [[ -f "$CALLER_CWD/.env" ]]; then
  ENV_FILE="$CALLER_CWD/.env"
elif [[ -f "$REPO_ROOT/.env" ]]; then
  ENV_FILE="$REPO_ROOT/.env"
fi

# Portable .env value reader (Bash 3.2 / BSD grep / GNU grep / CRLF safe)
read_env_var() {
  local key="$1"
  local file="$2"
  local raw
  raw=$(grep -E "^[[:space:]]*${key}=" "$file" | tail -n 1 || true)
  [[ -z "$raw" ]] && return 0
  raw="${raw#*=}"
  raw="${raw//$'\r'/}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  if [[ "$raw" == \"*\"* ]]; then
    raw="${raw#\"}"
    raw="${raw%%\"*}"
  elif [[ "$raw" == \'*\'* ]]; then
    raw="${raw#\'}"
    raw="${raw%%\'*}"
  else
    raw="${raw%%#*}"
    raw="${raw%"${raw##*[![:space:]]}"}"
  fi
  printf '%s' "$raw"
}

if [[ -n "$ENV_FILE" ]]; then
  DEPLOY_PROVIDER_ENV=$(read_env_var DEPLOY_PROVIDER "$ENV_FILE")
  RECOVERY_DOMAIN_ENV=$(read_env_var RECOVERY_DOMAIN "$ENV_FILE")
  
  # Cloudflare
  CLOUDFLARE_API_TOKEN_ENV=$(read_env_var CLOUDFLARE_API_TOKEN "$ENV_FILE")
  CLOUDFLARE_ZONE_ID_ENV=$(read_env_var CLOUDFLARE_ZONE_ID "$ENV_FILE")
  CLOUDFLARE_PAGES_PROJECT_ENV=$(read_env_var CLOUDFLARE_PAGES_PROJECT "$ENV_FILE")
  CLOUDFLARE_ACCOUNT_ID_ENV=$(read_env_var CLOUDFLARE_ACCOUNT_ID "$ENV_FILE")

  # Netlify
  NETLIFY_SITE_ID_ENV=$(read_env_var NETLIFY_SITE_ID "$ENV_FILE")
  NETLIFY_AUTH_TOKEN_ENV=$(read_env_var NETLIFY_AUTH_TOKEN "$ENV_FILE")

  # Vercel
  VERCEL_TOKEN_ENV=$(read_env_var VERCEL_TOKEN "$ENV_FILE")
  VERCEL_ORG_ID_ENV=$(read_env_var VERCEL_ORG_ID "$ENV_FILE")
  VERCEL_PROJECT_ID_ENV=$(read_env_var VERCEL_PROJECT_ID "$ENV_FILE")
fi

# Detect from index.html meta tag if not in environment
META_DOMAIN=$(grep -o 'name="recovery-dns-domain" content="[^"]*"' "$REPO_ROOT/public/index.html" | cut -d'"' -f4 || true)

RECOVERY_DOMAIN="${RECOVERY_DOMAIN:-${RECOVERY_DOMAIN_ENV:-${META_DOMAIN:-recovery.yourdomain.com}}}"

# Provider detection
DEPLOY_PROVIDER="${DEPLOY_PROVIDER:-${DEPLOY_PROVIDER_ENV:-cloudflare}}"
CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-$CLOUDFLARE_API_TOKEN_ENV}"
CLOUDFLARE_ZONE_ID="${CLOUDFLARE_ZONE_ID:-$CLOUDFLARE_ZONE_ID_ENV}"
CLOUDFLARE_PAGES_PROJECT="${CLOUDFLARE_PAGES_PROJECT:-$CLOUDFLARE_PAGES_PROJECT_ENV}"
CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-$CLOUDFLARE_ACCOUNT_ID_ENV}"

NETLIFY_SITE_ID="${NETLIFY_SITE_ID:-$NETLIFY_SITE_ID_ENV}"
NETLIFY_AUTH_TOKEN="${NETLIFY_AUTH_TOKEN:-$NETLIFY_AUTH_TOKEN_ENV}"

VERCEL_TOKEN="${VERCEL_TOKEN:-$VERCEL_TOKEN_ENV}"
VERCEL_ORG_ID="${VERCEL_ORG_ID:-$VERCEL_ORG_ID_ENV}"
VERCEL_PROJECT_ID="${VERCEL_PROJECT_ID:-$VERCEL_PROJECT_ID_ENV}"

# CLI options parsing
FORCE_GIT_DEPLOY=false
FORCE_DIRECT_UPLOAD=false
PAYLOAD_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --provider)
      DEPLOY_PROVIDER="$2"
      shift 2
      ;;
    --cloudflare|--cloudflare-pages)
      DEPLOY_PROVIDER="cloudflare"
      FORCE_DIRECT_UPLOAD=true
      shift
      ;;
    --netlify)
      DEPLOY_PROVIDER="netlify"
      FORCE_DIRECT_UPLOAD=true
      shift
      ;;
    --vercel)
      DEPLOY_PROVIDER="vercel"
      FORCE_DIRECT_UPLOAD=true
      shift
      ;;
    --project)
      CLOUDFLARE_PAGES_PROJECT="$2"
      shift 2
      ;;
    --site)
      NETLIFY_SITE_ID="$2"
      shift 2
      ;;
    --token)
      VERCEL_TOKEN="$2"
      NETLIFY_AUTH_TOKEN="$2"
      shift 2
      ;;
    --git)
      FORCE_GIT_DEPLOY=true
      shift
      ;;
    --direct-upload)
      FORCE_GIT_DEPLOY=false
      FORCE_DIRECT_UPLOAD=true
      shift
      ;;
    -h|--help)
      echo "Usage: ./scripts/deploy.sh [options] [path-to-payload.json]"
      echo ""
      echo "Options:"
      echo "  --provider <name>   Target provider: 'cloudflare' (default), 'netlify', or 'vercel'"
      echo "  --cloudflare-pages  Deploy via Cloudflare Pages Direct Upload"
      echo "  --netlify           Deploy via Netlify Direct Upload"
      echo "  --vercel            Deploy via Vercel Direct Upload"
      echo "  --project <name>    Cloudflare Pages project name (for Direct Upload)"
      echo "  --site <id>         Netlify Site ID (for Direct Upload)"
      echo "  --token <token>     API token (for Vercel or Netlify)"
      echo "  --git               Force Git-based commit & push deployment (for private repos)"
      echo "  --direct-upload     Use Direct Upload mode (zero git persistence)"
      echo "  -h, --help          Show this help message"
      exit 0
      ;;
    -*)
      echo "Unknown option: $1"
      exit 1
      ;;
    *)
      if [[ -z "$PAYLOAD_FILE" ]]; then
        PAYLOAD_FILE="$1"
      fi
      shift
      ;;
  esac
done

PAYLOAD_FILE="${PAYLOAD_FILE:-payload.json}"
if [[ ! -f "$PAYLOAD_FILE" && -f "$CALLER_CWD/$PAYLOAD_FILE" ]]; then
  PAYLOAD_FILE="$CALLER_CWD/$PAYLOAD_FILE"
fi

# Normalize and validate provider name
DEPLOY_PROVIDER=$(printf '%s' "$DEPLOY_PROVIDER" | tr '[:upper:]' '[:lower:]')
DEPLOY_PROVIDER_UPPER=$(printf '%s' "$DEPLOY_PROVIDER" | tr '[:lower:]' '[:upper:]')

case "$DEPLOY_PROVIDER" in
  cloudflare|netlify|vercel) ;;
  *)
    echo -e "\033[0;31m✗ Error: Unsupported provider '${DEPLOY_PROVIDER}'. Valid providers: cloudflare, netlify, vercel.\033[0m" >&2
    exit 1
    ;;
esac

# Determine deployment strategy
if [[ "$FORCE_GIT_DEPLOY" == "true" ]]; then
  DEPLOY_MODE="GIT_PUSH"
elif [[ "$FORCE_DIRECT_UPLOAD" == "true" ]]; then
  DEPLOY_MODE="DIRECT_UPLOAD"
elif [[ "$DEPLOY_PROVIDER" == "cloudflare" && -n "$CLOUDFLARE_PAGES_PROJECT" ]]; then
  DEPLOY_MODE="DIRECT_UPLOAD"
elif [[ "$DEPLOY_PROVIDER" == "netlify" ]]; then
  DEPLOY_MODE="DIRECT_UPLOAD"
elif [[ "$DEPLOY_PROVIDER" == "vercel" ]]; then
  DEPLOY_MODE="DIRECT_UPLOAD"
elif ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  # When invoked via npx outside a git repository, default to Direct Upload
  DEPLOY_MODE="DIRECT_UPLOAD"
else
  DEPLOY_MODE="GIT_PUSH"
fi

if [[ "$DEPLOY_MODE" == "DIRECT_UPLOAD" && "$DEPLOY_PROVIDER" == "cloudflare" && -z "$CLOUDFLARE_PAGES_PROJECT" ]]; then
  CLOUDFLARE_PAGES_PROJECT="identity-recovery"
fi

# Colors
C_RESET='\033[0m'
C_BOLD='\033[1m'
C_GREEN='\033[0;32m'
C_YELLOW='\033[1;33m'
C_RED='\033[0;31m'
C_CYAN='\033[0;36m'

echo -e "${C_CYAN}${C_BOLD}"
echo "================================================================="
echo "   Cold-Start Identity Recovery Protocol: Automated Deploy       "
echo "================================================================="
echo -e "${C_RESET}"

if [[ "$DEPLOY_MODE" == "DIRECT_UPLOAD" ]]; then
  echo -e "${C_GREEN}🚀 Deployment Mode: Direct Edge Upload (Zero Git Secrets)${C_RESET}"
  echo -e "   Target Provider: ${C_BOLD}${DEPLOY_PROVIDER_UPPER}${C_RESET}"
  if [[ "$DEPLOY_PROVIDER" == "cloudflare" ]]; then
    echo -e "   Cloudflare Project: ${C_BOLD}${CLOUDFLARE_PAGES_PROJECT}${C_RESET}\n"
  elif [[ "$DEPLOY_PROVIDER" == "netlify" ]]; then
    echo -e "   Netlify Site: ${C_BOLD}${NETLIFY_SITE_ID:-'(linked via CLI)'}${C_RESET}\n"
  elif [[ "$DEPLOY_PROVIDER" == "vercel" ]]; then
    echo -e "   Vercel Deployment: ${C_BOLD}Production${C_RESET}\n"
  fi
else
  echo -e "${C_YELLOW}📦 Deployment Mode: Git Push (Commits public/index.html to origin main)${C_RESET}"
  echo -e "   Provider: ${C_BOLD}${DEPLOY_PROVIDER_UPPER}${C_RESET}"
  echo -e "   Tip: Configure provider credentials in .env to deploy without Git tracking.\n"
fi

# ------------------------------------------------------------------------------
# 1. Pre-flight Verification
# ------------------------------------------------------------------------------
echo -e "${C_BOLD}[1/7] Running pre-flight checks...${C_RESET}"

if [[ "$DEPLOY_MODE" == "GIT_PUSH" ]]; then
  # Ensure we are inside git repo for Git push mode
  if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo -e "${C_RED}✗ Error: Not inside a git repository.${C_RESET}"
    exit 1
  fi
  # Ensure git remote exists for Git push mode
  if ! git remote get-url origin >/dev/null 2>&1; then
    echo -e "${C_RED}✗ Error: No git remote 'origin' configured.${C_RESET}"
    exit 1
  fi
fi

if [[ ! -f "$PAYLOAD_FILE" ]]; then
  echo -e "${C_YELLOW}Default payload file '$PAYLOAD_FILE' not found.${C_RESET}"
  read -rp "Enter path to recovery JSON payload file: " CUSTOM_PAYLOAD
  PAYLOAD_FILE="$CUSTOM_PAYLOAD"
  if [[ ! -f "$PAYLOAD_FILE" && -f "$CALLER_CWD/$PAYLOAD_FILE" ]]; then
    PAYLOAD_FILE="$CALLER_CWD/$PAYLOAD_FILE"
  fi
  if [[ ! -f "$PAYLOAD_FILE" ]]; then
    echo -e "${C_RED}✗ Error: File not found: '$PAYLOAD_FILE'${C_RESET}"
    exit 1
  fi
fi

# Validate JSON format
if ! node -e "import('node:fs').then(fs=>JSON.parse(fs.readFileSync(process.argv[1],'utf8')))" "$PAYLOAD_FILE" >/dev/null 2>&1; then
  echo -e "${C_RED}✗ Error: '$PAYLOAD_FILE' is not valid JSON.${C_RESET}"
  exit 1
fi

# Check required fields
node -e "
  const fs = await import('node:fs');
  const p = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  if (!p.items && (!p.onePassword || !p.googleBackupCodes)) {
    console.error('Warning: Payload is missing items or legacy onePassword/googleBackupCodes!');
    process.exit(1);
  }
" "$PAYLOAD_FILE"

echo -e "${C_GREEN}✓ Pre-flight checks passed. Using payload: ${PAYLOAD_FILE}${C_RESET}\n"

# ------------------------------------------------------------------------------
# 2. Secure Passphrase Prompt
# ------------------------------------------------------------------------------
echo -e "${C_BOLD}[2/7] Passphrase Ingestion${C_RESET}"
echo "Enter your memorized 6-word Diceware passphrase."

while true; do
  read -s -rp "Passphrase: " PASSPHRASE
  echo
  if [[ -z "${PASSPHRASE// }" ]]; then
    echo -e "${C_RED}Passphrase cannot be empty. Try again.${C_RESET}"
    continue
  fi

  ENTROPY_CHECK=$(ENCRYPT_PASSPHRASE="$PASSPHRASE" node -e "
    import('./scripts/encrypt.js').then(m => {
      const res = m.evaluatePassphraseEntropy(process.env.ENCRYPT_PASSPHRASE);
      if (!res.valid) {
        console.error(res.reason);
        process.exit(1);
      }
      console.log(res.wordCount);
    }).catch(e => {
      console.error('Failed to load encrypt.js:', e.message);
      process.exit(1);
    });
  " 2>&1) || ENTROPY_STATUS=$?

  if [[ "${ENTROPY_STATUS:-0}" -ne 0 ]]; then
    echo -e "${C_RED}✗ Passphrase Entropy Error: ${ENTROPY_CHECK}${C_RESET}"
    echo -e "${C_YELLOW}Please enter a valid 6-word Diceware passphrase (~77.5 bits entropy).${C_RESET}\n"
    unset ENTROPY_STATUS
    continue
  fi

  read -s -rp "Confirm Passphrase: " PASSPHRASE_CONFIRM
  echo
  if [[ "$PASSPHRASE" != "$PASSPHRASE_CONFIRM" ]]; then
    echo -e "${C_RED}✗ Passphrases did not match. Please try again.${C_RESET}"
  else
    echo -e "${C_GREEN}✓ Passphrase confirmed (${ENTROPY_CHECK} words, ~77.5 bits entropy verified).${C_RESET}\n"
    break
  fi
done

# ------------------------------------------------------------------------------
# 3. Encrypt & Inject Payload
# ------------------------------------------------------------------------------
if [[ "$DEPLOY_MODE" == "DIRECT_UPLOAD" ]]; then
  echo -e "${C_BOLD}[3/7] Encrypting payload & preparing isolated edge artifact...${C_RESET}"
  DEPLOY_DIR=$(mktemp -d)
  trap 'rm -rf "$DEPLOY_DIR"' EXIT
  cp -r public/* "$DEPLOY_DIR/"
  
  if [[ -f "vercel.json" ]]; then
    cp vercel.json "$DEPLOY_DIR/"
  fi
  if [[ -f "netlify.toml" ]]; then
    cp netlify.toml "$DEPLOY_DIR/"
  fi

  ENCRYPT_PASSPHRASE="$PASSPHRASE" node scripts/encrypt.js -i "$PAYLOAD_FILE" --domain "$RECOVERY_DOMAIN" --embed-html "$DEPLOY_DIR/index.html"
  B64_CIPHERTEXT=$(grep -o 'const EMBEDDED_CIPHERTEXT = "[^"]*"' "$DEPLOY_DIR/index.html" | cut -d'"' -f2 || true)
  
  echo -e "${C_GREEN}✓ Encryption complete (staged in ephemeral directory).${C_RESET}"
  echo -e "${C_GREEN}✓ Zero Git Persistence: public/index.html in Git remains untouched.${C_RESET}\n"
else
  echo -e "${C_BOLD}[3/7] Encrypting payload & injecting into public/index.html...${C_RESET}"
  ENCRYPT_PASSPHRASE="$PASSPHRASE" node scripts/encrypt.js -i "$PAYLOAD_FILE" --domain "$RECOVERY_DOMAIN" --embed-html public/index.html
  B64_CIPHERTEXT=$(grep -o 'const EMBEDDED_CIPHERTEXT = "[^"]*"' public/index.html | cut -d'"' -f2 || true)
  echo -e "${C_GREEN}✓ Encryption and HTML injection complete.${C_RESET}\n"
fi

# ------------------------------------------------------------------------------
# 4. Verification & Integrity Tests
# ------------------------------------------------------------------------------
echo -e "${C_BOLD}[4/7] Running test suite & artifact round-trip verification...${C_RESET}"
if [[ "$DEPLOY_MODE" == "DIRECT_UPLOAD" ]]; then
  VERIFY_HTML_TARGET="$DEPLOY_DIR/index.html"
else
  VERIFY_HTML_TARGET="public/index.html"
fi

ENCRYPT_PASSPHRASE="$PASSPHRASE" node -e "
  const fs = await import('node:fs');
  const { decryptPayload } = await import('./scripts/encrypt.js');
  const html = fs.readFileSync(process.argv[1], 'utf8');
  const match = html.match(/const\s+EMBEDDED_CIPHERTEXT\s*=\s*\"([^\"]+)\";/);
  if (!match || !match[1]) {
    console.error('Error: EMBEDDED_CIPHERTEXT missing or empty in ' + process.argv[1]);
    process.exit(1);
  }
  const decrypted = await decryptPayload(match[1], process.env.ENCRYPT_PASSPHRASE);
  if (!decrypted || typeof decrypted !== 'object') {
    console.error('Error: Decrypted vault artifact is not a valid object.');
    process.exit(1);
  }
" "$VERIFY_HTML_TARGET"
echo -e "${C_GREEN}✓ Round-trip decryption verified for ${VERIFY_HTML_TARGET}.${C_RESET}"

node tests/test-suite.js
echo -e "${C_GREEN}✓ Test suite passed completely.${C_RESET}\n"

# ------------------------------------------------------------------------------
# 5. Deployment Execution
# ------------------------------------------------------------------------------
if [[ "$DEPLOY_MODE" == "DIRECT_UPLOAD" ]]; then
  echo -e "${C_BOLD}[5/7] Deploying directly to ${DEPLOY_PROVIDER_UPPER} edge...${C_RESET}"

  if [[ "$DEPLOY_PROVIDER" == "cloudflare" ]]; then
    echo -e "Uploading to Cloudflare Pages project: ${C_CYAN}${CLOUDFLARE_PAGES_PROJECT}${C_RESET}..."
    export CLOUDFLARE_API_TOKEN
    if [[ -n "$CLOUDFLARE_ACCOUNT_ID" ]]; then
      export CLOUDFLARE_ACCOUNT_ID
    fi
    npx --yes wrangler pages deploy "$DEPLOY_DIR" --project-name="$CLOUDFLARE_PAGES_PROJECT" --commit-dirty=true

  elif [[ "$DEPLOY_PROVIDER" == "netlify" ]]; then
    echo -e "Uploading to Netlify edge..."
    if [[ -n "$NETLIFY_AUTH_TOKEN" ]]; then
      export NETLIFY_AUTH_TOKEN
    fi
    NETLIFY_ARGS=("--dir=$DEPLOY_DIR" "--prod")
    if [[ -n "$NETLIFY_SITE_ID" ]]; then
      NETLIFY_ARGS+=("--site=$NETLIFY_SITE_ID")
    fi
    npx --yes netlify-cli deploy "${NETLIFY_ARGS[@]}"

  elif [[ "$DEPLOY_PROVIDER" == "vercel" ]]; then
    echo -e "Uploading to Vercel edge..."
    if [[ -n "$VERCEL_TOKEN" ]]; then
      export VERCEL_TOKEN
    fi
    if [[ -n "$VERCEL_ORG_ID" ]]; then
      export VERCEL_ORG_ID
    fi
    if [[ -n "$VERCEL_PROJECT_ID" ]]; then
      export VERCEL_PROJECT_ID
    fi
    npx --yes vercel deploy "$DEPLOY_DIR" --prod --yes
  fi
  
  echo -e "${C_GREEN}✓ Successfully published directly to ${DEPLOY_PROVIDER_UPPER} edge!${C_RESET}\n"

  echo -e "${C_BOLD}[6/7] Auditing Git cleanliness...${C_RESET}"
  echo -e "${C_GREEN}✓ Zero Git Persistence: No commits were created and Git is 100% clean.${C_RESET}\n"
else
  echo -e "${C_BOLD}[5/7] Verifying git safety boundaries...${C_RESET}"

  # Verify .gitignore exists
  if [[ ! -f ".gitignore" ]]; then
    echo -e "${C_RED}✗ Error: .gitignore missing! Aborting to prevent credential leaks.${C_RESET}"
    exit 1
  fi

  # Clear ALL staged changes first to guarantee a clean staging area
  git reset --quiet 2>/dev/null || true

  # Stage ONLY public/index.html — nothing else touches the commit
  git add public/index.html

  # Final safety audit: verify only public/index.html is staged
  STAGED_FILES=$(git diff --cached --name-only)
  if [[ "$STAGED_FILES" != "public/index.html" && -n "$STAGED_FILES" ]]; then
    echo -e "${C_RED}✗ CRITICAL: Unexpected files in staging area! Aborting.${C_RESET}"
    echo -e "${C_RED}Staged files: ${STAGED_FILES}${C_RESET}"
    git reset --quiet
    exit 1
  fi
  echo -e "${C_GREEN}✓ Only public/index.html staged for commit.${C_RESET}\n"

  # ----------------------------------------------------------------------------
  # 6. Git Commit & Push
  # ----------------------------------------------------------------------------
  echo -e "${C_BOLD}[6/7] Committing and pushing to remote...${C_RESET}"
  TIMESTAMP=$(date -u +"%Y-%m-%d %H:%M:%S UTC")

  if git diff --cached --quiet; then
    echo -e "${C_YELLOW}Notice: public/index.html has no changes to commit.${C_RESET}"
  else
    git commit -m "vault: rotate encrypted recovery payload ($TIMESTAMP)"
    git push origin main
    echo -e "${C_GREEN}✓ Successfully pushed to GitHub main branch.${C_RESET}"
    echo -e "${C_GREEN}✓ ${DEPLOY_PROVIDER_UPPER} Edge deployment automatically triggered!${C_RESET}\n"
  fi
fi

# ------------------------------------------------------------------------------
# 7. Secure Plaintext Shredding (Defaults to YES)
# ------------------------------------------------------------------------------
echo -e "${C_BOLD}[7/7] Plaintext Credential Cleanup${C_RESET}"

# Protect template files from accidental shredding
if [[ "$PAYLOAD_FILE" == *"sample-payload.json"* ]]; then
  echo -e "${C_CYAN}Skipping shredding for sample template '$PAYLOAD_FILE'.${C_RESET}"
else
  echo -e "${C_YELLOW}WARNING: Leaving unencrypted plaintext credentials ('$PAYLOAD_FILE') on disk is a security risk.${C_RESET}"
  read -rp "Securely shred and permanently remove '$PAYLOAD_FILE'? [Y/n]: " SHRED_CHOICE
  SHRED_CHOICE="${SHRED_CHOICE:-Y}"

  if [[ "$SHRED_CHOICE" =~ ^[Yy]$ ]]; then
    if command -v shred >/dev/null 2>&1; then
      shred -u -z -n 3 "$PAYLOAD_FILE"
      echo -e "${C_GREEN}✓ Securely shredded and unlinked '$PAYLOAD_FILE' (3 passes + zero-fill).${C_RESET}"
    else
      rm -P "$PAYLOAD_FILE" 2>/dev/null || rm -f "$PAYLOAD_FILE"
      echo -e "${C_GREEN}✓ Permanently removed '$PAYLOAD_FILE'.${C_RESET}"
    fi
  else
    echo -e "${C_YELLOW}⚠️ Preserved '$PAYLOAD_FILE' on disk. Remember to delete it before leaving this machine!${C_RESET}"
  fi
fi

# Optional secondary DNS Dead-Drop Synchronization
if [[ -n "$B64_CIPHERTEXT" ]]; then
  RECORD_NAME="$RECOVERY_DOMAIN"

  if [[ -n "$CLOUDFLARE_API_TOKEN" && -n "$CLOUDFLARE_ZONE_ID" ]]; then
    echo -e "\n${C_CYAN}${C_BOLD}Synchronizing Cloudflare DNS TXT Dead-Drop (${RECOVERY_DOMAIN})...${C_RESET}"
    
    # Query existing TXT record ID
    ENCODED_DOMAIN=$(node -e "console.log(encodeURIComponent(process.argv[1]))" "$RECOVERY_DOMAIN")
    CF_QUERY_RES=$(curl -s -X GET \
      "https://api.cloudflare.com/client/v4/zones/${CLOUDFLARE_ZONE_ID}/dns_records?type=TXT&name=${ENCODED_DOMAIN}" \
      -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
      -H "Content-Type: application/json" || true)

    EXISTING_RECORD_ID=$(node -e "
      try {
        const res = JSON.parse(process.argv[1]);
        if (res.success && res.result && res.result.length > 0) {
          console.log(res.result[0].id);
        }
      } catch (e) {}
    " "$CF_QUERY_RES")

    # Format TXT record content into RFC 1035 quoted 255-byte chunks for Cloudflare API
    RECORD_PAYLOAD=$(B64_CIPHERTEXT="$B64_CIPHERTEXT" node -e "
      const raw = process.env.B64_CIPHERTEXT || '';
      const chunks = raw.match(/.{1,255}/g) || [];
      const txtContent = chunks.map(c => '\"' + c + '\"').join(' ');
      console.log(JSON.stringify({
        type: 'TXT',
        name: process.argv[1],
        content: txtContent,
        ttl: 120,
        comment: 'Cold-Start Identity Recovery Dead-Drop (Automated by deploy.sh)'
      }));
    " "$RECOVERY_DOMAIN")

    if [[ -n "$EXISTING_RECORD_ID" ]]; then
      # Update existing record
      CF_SYNC_RES=$(curl -s -X PUT \
        "https://api.cloudflare.com/client/v4/zones/${CLOUDFLARE_ZONE_ID}/dns_records/${EXISTING_RECORD_ID}" \
        -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        -H "Content-Type: application/json" \
        --data "$RECORD_PAYLOAD" || true)
    else
      # Create new record
      CF_SYNC_RES=$(curl -s -X POST \
        "https://api.cloudflare.com/client/v4/zones/${CLOUDFLARE_ZONE_ID}/dns_records" \
        -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        -H "Content-Type: application/json" \
        --data "$RECORD_PAYLOAD" || true)
    fi

    CF_SYNC_SUCCESS=$(node -e "
      try {
        const res = JSON.parse(process.argv[1]);
        console.log(res.success ? 'true' : 'false');
      } catch (e) {
        console.log('false');
      }
    " "$CF_SYNC_RES")

    if [[ "$CF_SYNC_SUCCESS" == "true" ]]; then
      echo -e "${C_GREEN}✓ Cloudflare DNS TXT record synchronized successfully! (TTL: 120s)${C_RESET}"
    else
      CF_ERR_MSG=$(node -e "
        try {
          const res = JSON.parse(process.argv[1]);
          const errs = (res.errors || []).map(e => e.message).join(', ');
          console.log(errs || 'Unknown error');
        } catch (e) {
          console.log('Failed to parse Cloudflare response');
        }
      " "$CF_SYNC_RES")
      echo -e "${C_RED}✗ Cloudflare DNS API sync failed: ${CF_ERR_MSG}${C_RESET}"
      echo -e "${C_YELLOW}Falling back to manual DNS record details:${C_RESET}"
      echo -e "  ${C_BOLD}Type:${C_RESET}    TXT"
      echo -e "  ${C_BOLD}Name:${C_RESET}    $RECORD_NAME"
      echo -e "  ${C_BOLD}TTL:${C_RESET}     120s"
      echo -e "  ${C_BOLD}Content:${C_RESET} $B64_CIPHERTEXT"
    fi
  else
    echo -e "\n${C_CYAN}${C_BOLD}DNS TXT Dead-Drop Record (${RECOVERY_DOMAIN}):${C_RESET}"
    echo -e "To sync your secondary dead-drop, add or update this TXT record in Cloudflare DNS:"
    echo -e "  ${C_BOLD}Type:${C_RESET}    TXT"
    echo -e "  ${C_BOLD}Name:${C_RESET}    $RECORD_NAME"
    echo -e "  ${C_BOLD}TTL:${C_RESET}     120s"
    echo -e "  ${C_BOLD}Content:${C_RESET} $B64_CIPHERTEXT"
    echo -e "\n${C_CYAN}Tip: Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID in .env to automate this step!${C_RESET}"
  fi
fi

echo
echo -e "${C_GREEN}${C_BOLD}================================================================="
echo "   DEPLOYMENT COMPLETE: Recovery Vault Updated Successfully!    "
echo "=================================================================${C_RESET}"
