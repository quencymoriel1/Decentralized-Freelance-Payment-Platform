#!/usr/bin/env bash
# ==============================================================================
# scripts/smoke_test.sh
#
# Environment-aware post-deployment smoke tests for Stellar Freelance Platform
# (issue #550).
#
# Covers:
#   - /health and /ready semantics (database, Soroban RPC, indexer freshness,
#     replication/reconciliation diagnostics)
#   - OpenAPI docs expectation per environment (disabled in production by default)
#   - public marketplace listings (job tags, jobs, freelancer directory)
#   - deployment contract configuration/readiness (offline manifest/env checks,
#     contract read via /api/disputes/economics, optional on-chain RPC getters)
#   - SEP-53 challenge/auth flow with a smoke key and protected endpoint access
#   - non-destructive report-only escrow/dispute build route validation
#   - CORS allowlist and Helmet/rate-limit security headers
#
# Usage:
#   ./scripts/smoke_test.sh --env local --url http://localhost:3000
#   ./scripts/smoke_test.sh --env staging --url https://api.staging.example \
#     --cors https://app.staging.example
#   ./scripts/smoke_test.sh --env production --url https://api.example \
#     --cors https://app.example --manifest deployments/mainnet.json
#
# Environment-specific defaults:
#   local:      API URL LOCAL_API_URL / SMOKE_API_URL / BACKEND_URL (default
#               http://localhost:3000); CORS default http://localhost:5173;
#               docs expected enabled; manifest defaults to deployments/testnet.json.
#   staging:    API URL STAGING_API_URL / SMOKE_API_URL / BACKEND_URL (required);
#               CORS STAGING_FRONTEND_ORIGIN / SMOKE_CORS_ORIGIN (optional, warns
#               if omitted); docs expected enabled unless overridden; manifest
#               defaults to deployments/testnet.json.
#   production: API URL PRODUCTION_API_URL / SMOKE_API_URL / BACKEND_URL
#               (required); CORS PRODUCTION_FRONTEND_ORIGIN / SMOKE_CORS_ORIGIN
#               (optional, warns if omitted); docs expected disabled (404) unless
#               overridden; require --manifest or --env-file (or --skip-contracts).
#
# Contract IDs can come from a deployment manifest (--manifest) and/or the
# backend runtime env file (--env-file, e.g. backend/.env.contracts) or from
# SMOKE_ESCROW_CONTRACT_ID / SMOKE_DISPUTE_CONTRACT_ID /
# SMOKE_REPUTATION_CONTRACT_ID / SMOKE_USDC_CONTRACT_ID / SMOKE_XLM_CONTRACT_ID.
#
# Options:
#   --env <local|staging|production>  Select environment profile (default: SMOKE_ENV or local)
#   --url <api-url>                   Backend API base URL
#   --cors <origin>                   Frontend origin used for CORS checks
#   --manifest <file>                 Deployment manifest for offline verification and on-chain reads
#   --env-file <file>                 Backend env file for offline preflight (never printed)
#   --expect-docs | --expect-no-docs  Override the environment's docs expectation
#   --on-chain                        Also simulate Soroban view getters over RPC
#   --require-evidence                Require complete deployment evidence in verify_deployment
#   --allow-degraded                  Tolerate 200 degraded health from reconciliation (not stale indexer)
#   --skip-auth                       Skip SEP-53 auth and protected-route checks
#   --skip-contracts                  Skip contract configuration/readiness checks
#   --skip-builds                     Skip report-only escrow/dispute build-route checks
#   --timeout <seconds>               Per-request timeout (default: SMOKE_TIMEOUT or 10)
#   -h, --help                        Show this help and exit criteria
#
# Secrets: SMOKE_SECRET_KEY (optional dedicated smoke signer) is used only in
# memory for SEP-53 signing. Tokens, signatures, nonces, secret keys and env
# file values are never printed.
#
# Exit criteria:
#   0  every required check passed (warnings/skips are reported separately;
#      stale indexer, unhealthy/503 health, RPC failure, docs mismatch, auth
#      failure, missing contract config or failed contract read are failures)
#   1  at least one required check failed
#   2  invalid usage or missing required environment configuration
# ==============================================================================

set -euo pipefail

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

ENV_NAME="${SMOKE_ENV:-local}"
API_URL_OPT=""
CORS_OPT=""
MANIFEST_OPT=""
ENV_FILE_OPT=""
DOCS_EXPECT_OPT=""
SKIP_AUTH=0
SKIP_CONTRACTS=0
SKIP_BUILDS=0
ON_CHAIN=0
REQUIRE_EVIDENCE=0
ALLOW_DEGRADED=0
TIMEOUT="${SMOKE_TIMEOUT:-10}"

usage() {
  sed -n '5,95p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env|--environment)
      [ $# -ge 2 ] || { echo "error: $1 requires a value" >&2; exit 2; }
      ENV_NAME="$2"
      shift 2
      ;;
    --url)
      [ $# -ge 2 ] || { echo "error: --url requires a value" >&2; exit 2; }
      API_URL_OPT="$2"
      shift 2
      ;;
    --cors)
      [ $# -ge 2 ] || { echo "error: --cors requires a value" >&2; exit 2; }
      CORS_OPT="$2"
      shift 2
      ;;
    --manifest)
      [ $# -ge 2 ] || { echo "error: --manifest requires a value" >&2; exit 2; }
      MANIFEST_OPT="$2"
      shift 2
      ;;
    --env-file)
      [ $# -ge 2 ] || { echo "error: --env-file requires a value" >&2; exit 2; }
      ENV_FILE_OPT="$2"
      shift 2
      ;;
    --expect-docs)
      DOCS_EXPECT_OPT="enabled"
      shift
      ;;
    --expect-no-docs)
      DOCS_EXPECT_OPT="disabled"
      shift
      ;;
    --on-chain)
      ON_CHAIN=1
      shift
      ;;
    --require-evidence)
      REQUIRE_EVIDENCE=1
      shift
      ;;
    --allow-degraded)
      ALLOW_DEGRADED=1
      shift
      ;;
    --skip-auth)
      SKIP_AUTH=1
      shift
      ;;
    --skip-contracts)
      SKIP_CONTRACTS=1
      shift
      ;;
    --skip-builds)
      SKIP_BUILDS=1
      shift
      ;;
    --timeout)
      [ $# -ge 2 ] || { echo "error: --timeout requires a value" >&2; exit 2; }
      TIMEOUT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$ENV_NAME" in
  production|prod) ENV_NAME="production" ;;
  staging) ;;
  local) ;;
  *)
    echo "error: --env must be local, staging or production (got: $ENV_NAME)" >&2
    exit 2
    ;;
esac

case "$ENV_NAME" in
  local)
    API_URL="${API_URL_OPT:-${SMOKE_API_URL:-${LOCAL_API_URL:-${BACKEND_URL:-http://localhost:3000}}}}"
    CORS_ORIGIN="${CORS_OPT:-${SMOKE_CORS_ORIGIN:-${LOCAL_FRONTEND_ORIGIN:-${FRONTEND_ORIGIN:-${CORS_ORIGIN:-http://localhost:5173}}}}}"
    ;;
  staging)
    API_URL="${API_URL_OPT:-${SMOKE_API_URL:-${STAGING_API_URL:-${BACKEND_URL:-}}}}"
    CORS_ORIGIN="${CORS_OPT:-${SMOKE_CORS_ORIGIN:-${STAGING_FRONTEND_ORIGIN:-${FRONTEND_ORIGIN:-${CORS_ORIGIN:-}}}}}"
    ;;
  production)
    API_URL="${API_URL_OPT:-${SMOKE_API_URL:-${PRODUCTION_API_URL:-${BACKEND_URL:-}}}}"
    CORS_ORIGIN="${CORS_OPT:-${SMOKE_CORS_ORIGIN:-${PRODUCTION_FRONTEND_ORIGIN:-${FRONTEND_ORIGIN:-${CORS_ORIGIN:-}}}}}"
    ;;
esac

if [ -z "$API_URL" ]; then
  case "$ENV_NAME" in
    staging)
      echo "error: --env staging requires --url, SMOKE_API_URL or STAGING_API_URL" >&2
      ;;
    production)
      echo "error: --env production requires --url, SMOKE_API_URL or PRODUCTION_API_URL" >&2
      ;;
  esac
  exit 2
fi
case "$API_URL" in
  http://*|https://*) ;;
  *)
    echo "error: API URL must start with http:// or https:// (got: $API_URL)" >&2
    exit 2
    ;;
esac
API_URL="${API_URL%/}"

if ! [[ "$TIMEOUT" =~ ^[0-9]+$ ]] || [ "$TIMEOUT" -le 0 ]; then
  echo "error: --timeout must be a positive integer number of seconds" >&2
  exit 2
fi

if [ -z "$DOCS_EXPECT_OPT" ]; then
  if [ -n "${SMOKE_EXPECT_DOCS:-}" ]; then
    case "$SMOKE_EXPECT_DOCS" in
      1|true|TRUE|enabled|yes) DOCS_EXPECT_OPT="enabled" ;;
      0|false|FALSE|disabled|no) DOCS_EXPECT_OPT="disabled" ;;
      *)
        echo "error: SMOKE_EXPECT_DOCS must be enabled/disabled or 1/0" >&2
        exit 2
        ;;
    esac
  else
    if [ "$ENV_NAME" = "production" ]; then
      DOCS_EXPECT_OPT="disabled"
    else
      DOCS_EXPECT_OPT="enabled"
    fi
  fi
fi

resolve_repo_path() {
  local value="$1"
  if [[ "$value" = /* ]]; then
    printf '%s\n' "$value"
  elif [ -f "$value" ]; then
    printf '%s\n' "$value"
  else
    printf '%s\n' "$REPO_ROOT/$value"
  fi
}

if [ -n "$MANIFEST_OPT" ]; then
  MANIFEST="$(resolve_repo_path "$MANIFEST_OPT")"
elif [ -n "${SMOKE_MANIFEST:-}" ]; then
  MANIFEST="$(resolve_repo_path "$SMOKE_MANIFEST")"
elif [ "$ENV_NAME" != "production" ] && [ -f "$REPO_ROOT/deployments/testnet.json" ]; then
  MANIFEST="$REPO_ROOT/deployments/testnet.json"
else
  MANIFEST=""
fi

if [ -n "$ENV_FILE_OPT" ]; then
  ENV_FILE="$(resolve_repo_path "$ENV_FILE_OPT")"
elif [ -n "${SMOKE_ENV_FILE:-}" ]; then
  ENV_FILE="$(resolve_repo_path "$SMOKE_ENV_FILE")"
elif [ -n "${SMOKE_BACKEND_ENV_FILE:-}" ]; then
  ENV_FILE="$(resolve_repo_path "$SMOKE_BACKEND_ENV_FILE")"
elif [ "$ENV_NAME" = "local" ] && [ -f "$REPO_ROOT/backend/.env" ]; then
  ENV_FILE="$REPO_ROOT/backend/.env"
else
  ENV_FILE=""
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo -e "${BLUE}=================================================================${NC}"
echo -e "${BLUE}  Stellar Freelance Platform — Post-Deployment Smoke Tests       ${NC}"
echo -e "${BLUE}=================================================================${NC}"
echo "Environment:              $ENV_NAME"
echo "Target API:               $API_URL"
echo "CORS Origin:              ${CORS_ORIGIN:-<not configured>}"
echo "Docs Expectation:         $DOCS_EXPECT_OPT"
echo "Deployment Manifest:      ${MANIFEST:-<none>}"
echo "Backend Env File:         ${ENV_FILE:-<none>}"
echo "On-chain RPC checks:      $([ "$ON_CHAIN" -eq 1 ] && echo enabled || echo disabled)"
echo ""

PASSED=0
FAILED=0
WARNED=0
SKIPPED=0

assert_test() {
  local name="$1"
  local status="$2"
  local details="${3:-}"
  if [ "$status" -eq 0 ]; then
    echo -e "  [${GREEN}PASS${NC}] $name"
    PASSED=$((PASSED + 1))
  else
    echo -e "  [${RED}FAIL${NC}] $name${details:+: $details}"
    FAILED=$((FAILED + 1))
  fi
}

warn_test() {
  local name="$1"
  local details="${2:-}"
  echo -e "  [${YELLOW}WARN${NC}] $name${details:+: $details}"
  WARNED=$((WARNED + 1))
}

skip_test() {
  local name="$1"
  local details="${2:-}"
  echo -e "  [${CYAN}SKIP${NC}] $name${details:+: $details}"
  SKIPPED=$((SKIPPED + 1))
}

# request METHOD URL PREFIX [curl args...]
# Writes $TMP_DIR/$PREFIX.body/.headers/.err and prints the HTTP status code.
request() {
  local method="$1"
  local url="$2"
  local prefix="$3"
  shift 3
  local code
  code="$(curl -sS -m "$TIMEOUT" -X "$method" \
    -D "$TMP_DIR/$prefix.headers" \
    -o "$TMP_DIR/$prefix.body" \
    -w "%{http_code}" \
    "$@" "$url" 2>"$TMP_DIR/$prefix.err" || true)"
  if [ -z "$code" ]; then
    code="000"
  fi
  printf '%s\n' "$code"
}

# json_field PREFIX PATH — print a scalar/JSON value from $TMP_DIR/$PREFIX.body.
json_field() {
  local prefix="$1"
  local path="${2:-}"
  node -e '
const fs = require("fs");
let value;
try { value = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(0); }
for (const key of process.argv[2].split(".")) {
  if (value == null) break;
  value = value[key];
}
if (value === undefined || value === null) process.exit(0);
if (typeof value === "object") process.stdout.write(JSON.stringify(value));
else process.stdout.write(String(value));
' "$TMP_DIR/$prefix.body" "$path" 2>/dev/null || true
}

body_excerpt() {
  local prefix="$1"
  if [ -f "$TMP_DIR/$prefix.body" ]; then
    tr '\r\n' '  ' < "$TMP_DIR/$prefix.body" | cut -c1-240
  fi
}

header_value() {
  local prefix="$1"
  local name="$2"
  if [ ! -f "$TMP_DIR/$prefix.headers" ]; then
    return 0
  fi
  grep -i "^${name}:" "$TMP_DIR/$prefix.headers" 2>/dev/null \
    | head -n 1 \
    | tr -d '\r' \
    | sed -E 's/^[^:]+:[[:space:]]*//' || true
}

run_report_lines() {
  local label="$1"
  shift
  local out="$TMP_DIR/report.$$.$RANDOM.txt"
  local err="$TMP_DIR/report.$$.$RANDOM.err"
  "$@" >"$out" 2>"$err" || true
  local count=0
  while IFS='|' read -r status name detail; do
    [ -z "$status" ] && continue
    count=$((count + 1))
    if [ "$status" = "PASS" ]; then
      assert_test "$name" 0 ""
    else
      assert_test "$name" 1 "$detail"
    fi
  done < "$out"
  if [ "$count" -eq 0 ]; then
    local reason
    reason="$(tr '\r\n' '  ' < "$err" 2>/dev/null | cut -c1-240)"
    assert_test "$label produced checks" 1 "${reason:-helper produced no output}"
  fi
}

run_cmd_check() {
  local name="$1"
  shift
  local out="$TMP_DIR/cmd.$$.$RANDOM.txt"
  if "$@" >"$out" 2>&1; then
    assert_test "$name" 0 ""
  else
    local detail
    detail="$(tail -n 3 "$out" 2>/dev/null | tr '\r\n' '  ' | cut -c1-300)"
    echo "    diagnostics:"
    tail -n 12 "$out" 2>/dev/null | sed 's/^/      /' || true
    assert_test "$name" 1 "${detail:-command exited non-zero}"
  fi
}

# ------------------------------------------------------------------------------
# 1. Health & readiness semantics
# ------------------------------------------------------------------------------
echo -e "${YELLOW}1. Checking Service Health, Readiness & Indexer Freshness...${NC}"
HEALTH_HTTP="$(request GET "$API_URL/health" health)"
HEALTH_STATUS="$(json_field health status)"
HEALTH_DB="$(json_field health db)"
HEALTH_INDEXER="$(json_field health indexer)"
HEALTH_RPC="$(json_field health rpc)"
HEALTH_MESSAGE="$(json_field health message)"
HEALTH_DETAIL="HTTP $HEALTH_HTTP status=${HEALTH_STATUS:-?} db=${HEALTH_DB:-?} indexer=${HEALTH_INDEXER:-?} rpc=${HEALTH_RPC:-?}${HEALTH_MESSAGE:+ message=\"$HEALTH_MESSAGE\"}"

if [ "$HEALTH_HTTP" = "200" ]; then
  assert_test "GET /health responds with HTTP 200" 0 ""
else
  assert_test "GET /health responds with HTTP 200" 1 "$HEALTH_DETAIL"
fi

if [ "$HEALTH_DB" = "true" ]; then
  assert_test "Primary database is healthy" 0 ""
else
  assert_test "Primary database is healthy" 1 "$HEALTH_DETAIL"
fi

if [ "$HEALTH_RPC" = "true" ]; then
  assert_test "Soroban RPC is reachable according to /health" 0 ""
else
  assert_test "Soroban RPC is reachable according to /health" 1 "$HEALTH_DETAIL"
fi

if [ "$HEALTH_STATUS" = "ok" ] && [ "$HEALTH_INDEXER" = "true" ]; then
  assert_test "Indexer is running and fresh (health status ok)" 0 ""
elif [ "$HEALTH_STATUS" = "degraded" ] && [ "$HEALTH_INDEXER" = "false" ]; then
  assert_test "Indexer is running and fresh" 1 "$HEALTH_DETAIL (stale indexer cursor)"
elif [ "$HEALTH_STATUS" = "degraded" ] && [ "$HEALTH_INDEXER" = "true" ]; then
  RECON_DETAIL="$HEALTH_DETAIL"
  if [ "$ALLOW_DEGRADED" -eq 1 ]; then
    warn_test "Service reports degraded (allowed by --allow-degraded)" "$RECON_DETAIL"
  else
    assert_test "Service health status is ok" 1 "$RECON_DETAIL (degraded; rerun with --allow-degraded only for reconciliation warnings)"
  fi
else
  assert_test "Indexer is running and fresh" 1 "$HEALTH_DETAIL"
fi

READY_HTTP="$(request GET "$API_URL/ready" ready)"
READY_STATUS="$(json_field ready status)"
READY_DB="$(json_field ready db)"
READY_INDEXER="$(json_field ready indexer)"
READY_RPC="$(json_field ready rpc)"
READY_MESSAGE="$(json_field ready message)"
READY_DETAIL="HTTP $READY_HTTP status=${READY_STATUS:-?} db=${READY_DB:-?} indexer=${READY_INDEXER:-?} rpc=${READY_RPC:-?}${READY_MESSAGE:+ message=\"$READY_MESSAGE\"}"
if [ "$READY_HTTP" = "200" ] && [ "$READY_DB" = "true" ] && \
   { [ "$READY_STATUS" = "ok" ] || { [ "$READY_STATUS" = "degraded" ] && [ "$ALLOW_DEGRADED" -eq 1 ]; }; }; then
  assert_test "GET /ready reports readiness from the same health probe" 0 ""
  if [ "$READY_STATUS" = "ok" ] && [ "$READY_INDEXER" != "true" ]; then
    assert_test "Readiness payload reports a fresh indexer" 1 "$READY_DETAIL"
  fi
else
  assert_test "GET /ready reports a readable, non-503 readiness state" 1 "$READY_DETAIL"
fi

if [ -n "$(json_field health replication)" ]; then
  REPLICATION_JSON="$(json_field health replication)"
  if [ "$HEALTH_HTTP" = "503" ]; then
    assert_test "Configured read replica is healthy" 1 "replication=$REPLICATION_JSON"
  else
    assert_test "Configured read replica is within lag threshold" 0 ""
  fi
fi

if [ -n "$(json_field health reconciliation)" ]; then
  RECON_JSON="$(json_field health reconciliation)"
  RECON_STATUS="$(json_field health reconciliation.status)"
  if [ "$RECON_STATUS" = "ok" ] || [ "$RECON_STATUS" = "never_run" ] || [ -z "$RECON_STATUS" ]; then
    assert_test "Reconciliation status is healthy or not yet run" 0 ""
  elif [ "$ALLOW_DEGRADED" -eq 1 ]; then
    warn_test "Reconciliation reports $RECON_STATUS (allowed by --allow-degraded)" "$RECON_JSON"
  else
    assert_test "Reconciliation status is healthy" 1 "$RECON_STATUS: $RECON_JSON"
  fi
fi

# ------------------------------------------------------------------------------
# 2. Public marketplace listings
# ------------------------------------------------------------------------------
echo -e "\n${YELLOW}2. Checking Public Marketplace Listings...${NC}"
TAGS_HTTP="$(request GET "$API_URL/api/jobs/tags" tags)"
TAGS_OK=0
if [ "$TAGS_HTTP" = "200" ]; then
  if node -e '
const fs = require("fs");
const tags = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const list = Array.isArray(tags) ? tags : [];
const ok = list.some((tag) => {
  if (typeof tag === "string") return tag === "web-development";
  return tag && (tag.slug === "web-development" || tag.id === "web-development");
});
process.exit(ok ? 0 : 1);
' "$TMP_DIR/tags.body" 2>/dev/null; then
    TAGS_OK=1
  fi
fi
if [ "$TAGS_OK" -eq 1 ]; then
  assert_test "GET /api/jobs/tags returns the curated skill taxonomy" 0 ""
else
  assert_test "GET /api/jobs/tags returns the curated skill taxonomy" 1 "HTTP $TAGS_HTTP body=$(body_excerpt tags | cut -c1-120)"
fi

JOBS_HTTP="$(request GET "$API_URL/api/jobs?limit=1" jobs)"
if [ "$JOBS_HTTP" = "200" ] && node -e '
const fs = require("fs");
const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const ok = body && Array.isArray(body.data) && body.pagination && typeof body.pagination === "object";
process.exit(ok ? 0 : 1);
' "$TMP_DIR/jobs.body" 2>/dev/null; then
  assert_test "GET /api/jobs returns a paginated job listing" 0 ""
else
  assert_test "GET /api/jobs returns a paginated job listing" 1 "HTTP $JOBS_HTTP body=$(body_excerpt jobs | cut -c1-120)"
fi

FREELANCERS_HTTP="$(request GET "$API_URL/api/users/freelancers?limit=1" freelancers)"
if [ "$FREELANCERS_HTTP" = "200" ] && node -e '
const fs = require("fs");
const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const ok = body && Array.isArray(body.freelancers) && typeof body.total === "number";
process.exit(ok ? 0 : 1);
' "$TMP_DIR/freelancers.body" 2>/dev/null; then
  assert_test "GET /api/users/freelancers returns the public freelancer directory" 0 ""
else
  assert_test "GET /api/users/freelancers returns the public freelancer directory" 1 "HTTP $FREELANCERS_HTTP body=$(body_excerpt freelancers | cut -c1-120)"
fi

# ------------------------------------------------------------------------------
# 3. OpenAPI documentation expectation
# ------------------------------------------------------------------------------
echo -e "\n${YELLOW}3. Checking OpenAPI Documentation Expectation ($DOCS_EXPECT_OPT)...${NC}"
DOCS_HTTP="$(request GET "$API_URL/api/docs/openapi.json" docs)"
if [ "$DOCS_EXPECT_OPT" = "enabled" ]; then
  if [ "$DOCS_HTTP" = "200" ] && node -e '
const fs = require("fs");
const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const ok = typeof doc.openapi === "string" && /^3\./.test(doc.openapi) &&
  doc.info && doc.paths && typeof doc.paths === "object";
process.exit(ok ? 0 : 1);
' "$TMP_DIR/docs.body" 2>/dev/null; then
    assert_test "GET /api/docs/openapi.json serves the OpenAPI specification" 0 ""
  else
    assert_test "GET /api/docs/openapi.json serves the OpenAPI specification" 1 "expected HTTP 200 OpenAPI 3 document, got HTTP $DOCS_HTTP"
  fi
else
  if [ "$DOCS_HTTP" = "404" ]; then
    assert_test "OpenAPI docs endpoint is disabled in production expectation (404)" 0 ""
  else
    assert_test "OpenAPI docs endpoint is disabled in production expectation" 1 "expected HTTP 404, got HTTP $DOCS_HTTP"
  fi
fi

# ------------------------------------------------------------------------------
# 4. Deployment contract configuration & readiness
# ------------------------------------------------------------------------------
echo -e "\n${YELLOW}4. Checking Contract Configuration & Readiness...${NC}"
if [ "$SKIP_CONTRACTS" -eq 1 ]; then
  skip_test "Contract configuration and readiness checks" "--skip-contracts"
else
  if [ -z "$MANIFEST" ] && [ -z "$ENV_FILE" ] && \
     [ -z "${SMOKE_ESCROW_CONTRACT_ID:-}${SMOKE_DISPUTE_CONTRACT_ID:-}${SMOKE_REPUTATION_CONTRACT_ID:-}" ]; then
    assert_test "Contract configuration source is available" 1 \
      "provide --manifest, --env-file or SMOKE_*_CONTRACT_ID (or pass --skip-contracts)"
  fi

  if [ -n "$MANIFEST" ]; then
    if [ -f "$MANIFEST" ]; then
      VERIFY_ARGS=(--manifest "$MANIFEST")
      if [ "$REQUIRE_EVIDENCE" -eq 1 ]; then
        VERIFY_ARGS+=(--require-evidence)
      fi
      MANIFEST_NETWORK="$(node -e '
const fs = require("fs");
try { process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).network || "")); } catch {}
' "$MANIFEST" 2>/dev/null || true)"
      if [ "$MANIFEST_NETWORK" = "testnet" ]; then
        VERIFY_ARGS+=(--profile testnet)
      fi
      run_cmd_check "Deployment manifest passes offline verification ($MANIFEST)" \
        node "$REPO_ROOT/scripts/verify_deployment.mjs" "${VERIFY_ARGS[@]}"
    else
      assert_test "Deployment manifest exists" 1 "$MANIFEST not found"
    fi
  fi

  if [ -n "$ENV_FILE" ]; then
    if [ -f "$ENV_FILE" ]; then
      PREFLIGHT_ARGS=(--env-file "$ENV_FILE")
      if [ -n "$MANIFEST" ] && [ -f "$MANIFEST" ]; then
        PREFLIGHT_ARGS+=(--deployments "$MANIFEST")
      fi
      if [ "$ENV_NAME" = "staging" ] || [ "${MANIFEST_NETWORK:-}" = "testnet" ]; then
        PREFLIGHT_ARGS+=(--require-network testnet --profile testnet)
      fi
      run_cmd_check "Backend contract configuration passes offline preflight ($ENV_FILE)" \
        node "$REPO_ROOT/scripts/preflight.mjs" "${PREFLIGHT_ARGS[@]}"
    else
      assert_test "Backend env file exists" 1 "$ENV_FILE not found"
    fi
  fi

  if [ -z "$MANIFEST" ] && [ -z "$ENV_FILE" ] && \
     [ -n "${SMOKE_ESCROW_CONTRACT_ID:-}${SMOKE_DISPUTE_CONTRACT_ID:-}${SMOKE_REPUTATION_CONTRACT_ID:-}" ]; then
    CONTRACT_ENV_CHECK="$TMP_DIR/smoke-contract.env"
    {
      echo "ESCROW_CONTRACT_ID=${SMOKE_ESCROW_CONTRACT_ID:-}"
      echo "DISPUTE_CONTRACT_ID=${SMOKE_DISPUTE_CONTRACT_ID:-}"
      echo "REPUTATION_CONTRACT_ID=${SMOKE_REPUTATION_CONTRACT_ID:-}"
      echo "USDC_CONTRACT_ID=${SMOKE_USDC_CONTRACT_ID:-}"
      echo "XLM_CONTRACT_ID=${SMOKE_XLM_CONTRACT_ID:-}"
      echo "DEFAULT_ASSET=${SMOKE_DEFAULT_ASSET:-USDC}"
    } > "$CONTRACT_ENV_CHECK"
    run_cmd_check "Environment-supplied contract IDs pass offline preflight" \
      node "$REPO_ROOT/scripts/preflight.mjs" --env-file "$CONTRACT_ENV_CHECK"
  fi

  ECONOMICS_HTTP="$(request GET "$API_URL/api/disputes/economics" economics)"
  ECONOMICS_BOND="$(json_field economics bondAmount)"
  ECONOMICS_LIMIT="$(json_field economics maxActiveDisputesPerAddress)"
  if [ "$ECONOMICS_HTTP" = "200" ] && \
     [[ "$ECONOMICS_BOND" =~ ^[0-9]+$ ]] && \
     [[ "$ECONOMICS_LIMIT" =~ ^[0-9]+$ ]]; then
    assert_test "GET /api/disputes/economics reads the configured escrow contract" 0 ""
  else
    assert_test "GET /api/disputes/economics reads the configured escrow contract" 1 \
      "HTTP $ECONOMICS_HTTP bondAmount=${ECONOMICS_BOND:-?} maxActiveDisputesPerAddress=${ECONOMICS_LIMIT:-?} body=$(body_excerpt economics | cut -c1-160)"
  fi

  if [ "$ON_CHAIN" -eq 1 ]; then
    ONCHAIN_ARGS=()
    if [ -n "$MANIFEST" ] && [ -f "$MANIFEST" ]; then
      ONCHAIN_ARGS+=(--manifest "$MANIFEST")
    fi
    if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ]; then
      ONCHAIN_ARGS+=(--env-file "$ENV_FILE")
    fi
    if [ -n "${SMOKE_ESCROW_CONTRACT_ID:-}" ]; then
      ONCHAIN_ARGS+=(--escrow "$SMOKE_ESCROW_CONTRACT_ID")
    fi
    if [ -n "${SMOKE_DISPUTE_CONTRACT_ID:-}" ]; then
      ONCHAIN_ARGS+=(--dispute "$SMOKE_DISPUTE_CONTRACT_ID")
    fi
    if [ -n "${SMOKE_REPUTATION_CONTRACT_ID:-}" ]; then
      ONCHAIN_ARGS+=(--reputation "$SMOKE_REPUTATION_CONTRACT_ID")
    fi
    if [ -n "${SMOKE_USDC_CONTRACT_ID:-}" ]; then
      ONCHAIN_ARGS+=(--usdc "$SMOKE_USDC_CONTRACT_ID")
    fi
    if [ -n "${SMOKE_XLM_CONTRACT_ID:-}" ]; then
      ONCHAIN_ARGS+=(--xlm "$SMOKE_XLM_CONTRACT_ID")
    fi
    if [ -n "${SMOKE_RPC_URL:-}" ]; then
      ONCHAIN_ARGS+=(--rpc-url "$SMOKE_RPC_URL")
    fi
    run_report_lines "On-chain contract readiness checks" \
      node "$REPO_ROOT/scripts/lib/smoke_contracts.mjs" "${ONCHAIN_ARGS[@]}"
  else
    skip_test "On-chain RPC contract getter simulation" "pass --on-chain to enable (offline checks and /api/disputes/economics already ran)"
  fi
fi

# ------------------------------------------------------------------------------
# 5. SEP-53 auth, protected endpoints, and report-only build validation
# ------------------------------------------------------------------------------
echo -e "\n${YELLOW}5. Checking SEP-53 Authentication & Protected Routes...${NC}"
if [ "$SKIP_AUTH" -eq 1 ]; then
  skip_test "Sep-53 challenge/auth and protected endpoint checks" "--skip-auth"
else
  AUTH_ARGS=(--url "$API_URL" --timeout-ms "$((TIMEOUT * 1000))")
  if [ "$SKIP_BUILDS" -eq 1 ]; then
    AUTH_ARGS+=(--skip-builds)
  fi
  run_report_lines "SEP-53 auth and protected route checks" \
    node "$REPO_ROOT/scripts/lib/smoke_auth.mjs" "${AUTH_ARGS[@]}"
fi

# ------------------------------------------------------------------------------
# 6. CORS allowlist and security headers
# ------------------------------------------------------------------------------
echo -e "\n${YELLOW}6. Validating CORS Allowlist & Security Headers...${NC}"
if [ -z "$CORS_ORIGIN" ]; then
  skip_test "CORS allowlist validation" "set --cors or SMOKE_CORS_ORIGIN / STAGING_FRONTEND_ORIGIN / PRODUCTION_FRONTEND_ORIGIN"
else
  CORS_HTTP="$(request OPTIONS "$API_URL/api/jobs" cors \
    -H "Origin: $CORS_ORIGIN" \
    -H "Access-Control-Request-Method: GET" \
    -H "Access-Control-Request-Headers: Content-Type, Authorization")"
  CORS_ALLOW="$(header_value cors Access-Control-Allow-Origin)"
  case "$CORS_HTTP" in
    2*)
      if [ "$CORS_ALLOW" = "$CORS_ORIGIN" ] || { [ "$CORS_ALLOW" = "*" ] && [ "$ENV_NAME" != "production" ]; }; then
        assert_test "CORS preflight allows the configured frontend origin ($CORS_ORIGIN)" 0 ""
      elif [ "$CORS_ALLOW" = "*" ] && [ "$ENV_NAME" = "production" ]; then
        assert_test "CORS preflight allows the configured frontend origin ($CORS_ORIGIN)" 1 "wildcard '*' is not allowed in production"
      else
        assert_test "CORS preflight allows the configured frontend origin ($CORS_ORIGIN)" 1 "HTTP $CORS_HTTP Access-Control-Allow-Origin=${CORS_ALLOW:-<missing>}"
      fi
      ;;
    *)
      assert_test "CORS preflight allows the configured frontend origin ($CORS_ORIGIN)" 1 \
        "HTTP $CORS_HTTP Access-Control-Allow-Origin=${CORS_ALLOW:-<missing>}"
      ;;
  esac

  BAD_ORIGIN="https://smoke-disallowed-origin.invalid"
  BAD_HTTP="$(request OPTIONS "$API_URL/api/jobs" cors_bad \
    -H "Origin: $BAD_ORIGIN" \
    -H "Access-Control-Request-Method: GET")"
  BAD_ALLOW="$(header_value cors_bad Access-Control-Allow-Origin)"
  if [ -z "$BAD_ALLOW" ] || { [ "$BAD_ALLOW" != "$BAD_ORIGIN" ] && [ "$BAD_ALLOW" != "*" ]; }; then
    assert_test "CORS rejects an unlisted origin ($BAD_ORIGIN)" 0 ""
  elif [ "$BAD_ALLOW" = "*" ] && [ "$ENV_NAME" != "production" ]; then
    warn_test "CORS allows wildcard origin outside production" "HTTP $BAD_HTTP Access-Control-Allow-Origin=*"
  else
    assert_test "CORS rejects an unlisted origin ($BAD_ORIGIN)" 1 "HTTP $BAD_HTTP Access-Control-Allow-Origin=$BAD_ALLOW"
  fi
fi

SECURITY_HEADERS="$TMP_DIR/health.headers"
NOSNIFF="$(header_value health X-Content-Type-Options)"
if [ "$(printf '%s' "$NOSNIFF" | tr '[:upper:]' '[:lower:]')" = "nosniff" ]; then
  assert_test "X-Content-Type-Options: nosniff header is enforced" 0 ""
else
  assert_test "X-Content-Type-Options: nosniff header is enforced" 1 "header missing or unexpected: ${NOSNIFF:-<missing>}"
fi

RATELIMIT_HEADER="$(grep -i '^ratelimit-' "$SECURITY_HEADERS" 2>/dev/null | head -n 1 | tr -d '\r' || true)"
if [ -n "$RATELIMIT_HEADER" ]; then
  assert_test "Rate limit headers are present on API responses" 0 ""
else
  assert_test "Rate limit headers are present on API responses" 1 "no RateLimit-* header on /health"
fi

# ------------------------------------------------------------------------------
# Summary
# ------------------------------------------------------------------------------
echo ""
echo -e "${BLUE}=================================================================${NC}"
TOTAL=$((PASSED + FAILED))
echo "Smoke Test Summary: $PASSED passed, $FAILED failed, $WARNED warned, $SKIPPED skipped (required checks: $TOTAL)"
echo -e "${BLUE}=================================================================${NC}"

if [ "$FAILED" -eq 0 ]; then
  echo -e "${GREEN}All required smoke checks passed for $ENV_NAME ($API_URL).${NC}"
  if [ "$SKIPPED" -gt 0 ]; then
    echo -e "${YELLOW}Note: $SKIPPED optional check(s) were skipped; coverage is incomplete by design.${NC}"
  fi
  exit 0
else
  echo -e "${RED}$FAILED smoke check(s) failed. Investigate the failing section diagnostics before traffic shift.${NC}"
  exit 1
fi
