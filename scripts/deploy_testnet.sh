#!/usr/bin/env bash
#
# Reproducibly build, deploy, initialize, configure and verify the three
# Soroban contracts on Stellar testnet (issues #549, #552).
#
# Usage:
#   scripts/deploy_testnet.sh
#
# Environment variables (all optional):
#   NETWORK              – must be `testnet` (deterministic network selection;
#                          the passphrase, RPC URL and Horizon URL are fixed
#                          below and invalid names fail fast).
#   IDENTITY             – stellar-cli identity used as admin/deployer (default: deployer)
#   USDC_CONTRACT_ID     – canonical testnet USDC SAC (default below).
#   XLM_CONTRACT_ID      – canonical testnet native XLM SAC (default below).
#   ALLOW_CUSTOM_ASSETS  – set to 1 only for a non-canonical testnet asset SAC.
#   DISPUTE_TIMEOUT_SECONDS, DISPUTE_BOND_AMOUNT, MAX_ACTIVE_DISPUTES
#                        – escrow configuration written and verified (defaults
#                          604800, 0, 5).
#   VITE_API_URL, READONLY_SOURCE, KEEP_FRONTEND_ENV
#                        – same meaning as before.
#
# Outputs (written only after post-deploy on-chain verification succeeds):
#   deployments/testnet.json   reproducible manifest with source/toolchain/wasm
#                              digests and deploy/init/configure tx evidence
#   frontend/.env              VITE_* ids (previous file backed up to .bak)
#   backend/.env.contracts     backend contract + asset environment fragment
#
# Requirements:
#   - stellar-cli v25.2.0+ (v28 current), Rust wasm32v1-none target
#   - a funded testnet identity:
#       stellar keys generate deployer --network testnet --fund
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS_DIR="$REPO_ROOT/contracts"
WASM_DIR="$CONTRACTS_DIR/target/wasm32v1-none/release"
DEPLOYMENTS_DIR="$REPO_ROOT/deployments"
MANIFEST_PATH="$DEPLOYMENTS_DIR/testnet.json"

NETWORK="${NETWORK:-testnet}"
IDENTITY="${IDENTITY:-deployer}"
VITE_API_URL="${VITE_API_URL:-}"
READONLY_SOURCE="${READONLY_SOURCE:-}"
KEEP_FRONTEND_ENV="${KEEP_FRONTEND_ENV:-}"
ALLOW_CUSTOM_ASSETS="${ALLOW_CUSTOM_ASSETS:-0}"

# Canonical Stellar testnet assets. Keep in sync with
# scripts/lib/canonical-assets.mjs.
CANONICAL_TESTNET_PASSPHRASE="Test SDF Network ; September 2015"
CANONICAL_RPC_URL="https://soroban-testnet.stellar.org"
CANONICAL_HORIZON_URL="https://horizon-testnet.stellar.org"
CANONICAL_USDC_CONTRACT_ID="CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
CANONICAL_USDC_ISSUER="GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
CANONICAL_XLM_CONTRACT_ID="CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"

case "$NETWORK" in
  testnet)
    NETWORK_PASSPHRASE="$CANONICAL_TESTNET_PASSPHRASE"
    RPC_URL="${SOROBAN_RPC_URL:-$CANONICAL_RPC_URL}"
    HORIZON_URL="${HORIZON_URL:-$CANONICAL_HORIZON_URL}"
    ;;
  *)
    echo "error: unsupported NETWORK '$NETWORK'. deploy_testnet.sh only targets the deterministic Stellar testnet configuration (Test SDF Network ; September 2015)." >&2
    exit 1
    ;;
esac

USDC_CONTRACT_ID="${USDC_CONTRACT_ID:-$CANONICAL_USDC_CONTRACT_ID}"
XLM_CONTRACT_ID="${XLM_CONTRACT_ID:-$CANONICAL_XLM_CONTRACT_ID}"
ESCROW_TIMEOUT_SECONDS="${DISPUTE_TIMEOUT_SECONDS:-604800}"
DISPUTE_BOND_AMOUNT="${DISPUTE_BOND_AMOUNT:-0}"
MAX_ACTIVE_DISPUTES="${MAX_ACTIVE_DISPUTES:-5}"

if [ "$ALLOW_CUSTOM_ASSETS" != "1" ]; then
  if [ "$USDC_CONTRACT_ID" != "$CANONICAL_USDC_CONTRACT_ID" ]; then
    echo "error: USDC_CONTRACT_ID=$USDC_CONTRACT_ID is not the canonical testnet USDC SAC ($CANONICAL_USDC_CONTRACT_ID). Set ALLOW_CUSTOM_ASSETS=1 only for an intentional non-canonical asset." >&2
    exit 1
  fi
  if [ "$XLM_CONTRACT_ID" != "$CANONICAL_XLM_CONTRACT_ID" ]; then
    echo "error: XLM_CONTRACT_ID=$XLM_CONTRACT_ID is not the canonical testnet XLM SAC ($CANONICAL_XLM_CONTRACT_ID). Set ALLOW_CUSTOM_ASSETS=1 only for an intentional non-canonical asset." >&2
    exit 1
  fi
fi

for pair in "ESCROW_TIMEOUT_SECONDS:$ESCROW_TIMEOUT_SECONDS" "MAX_ACTIVE_DISPUTES:$MAX_ACTIVE_DISPUTES"; do
  key="${pair%%:*}"; val="${pair#*:}"
  case "$val" in
    ''|*[!0-9]*) echo "error: $key must be a non-negative integer (got '$val')" >&2; exit 1 ;;
  esac
done
case "$DISPUTE_BOND_AMOUNT" in
  ''|*[!0-9]*) echo "error: DISPUTE_BOND_AMOUNT must be a non-negative integer (got '$DISPUTE_BOND_AMOUNT')" >&2; exit 1 ;;
esac
if [ "$ESCROW_TIMEOUT_SECONDS" -le 0 ]; then
  echo "error: DISPUTE_TIMEOUT_SECONDS must be > 0" >&2
  exit 1
fi

command -v stellar >/dev/null || {
  echo "error: stellar-cli not found. Install v25.2.0+ from https://github.com/stellar/stellar-cli/releases" >&2
  exit 1
}
command -v node >/dev/null || { echo "error: node is required to verify deployment evidence" >&2; exit 1; }
command -v curl >/dev/null || { echo "error: curl is required to resolve transaction ledgers" >&2; exit 1; }

# Capture the before-state for reproducible evidence.
SOURCE_COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD)"
if [ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]; then
  SOURCE_DIRTY="true"
else
  SOURCE_DIRTY="false"
fi
RUSTC_VERSION="$(rustc --version 2>/dev/null | head -1 || true)"
CARGO_VERSION="$(cargo --version 2>/dev/null | head -1 || true)"
STELLAR_CLI_VERSION="$(stellar --version 2>/dev/null | head -1 || true)"
SOROBAN_SDK_VERSION="$(grep -E '^soroban-sdk\s*=' "$CONTRACTS_DIR/Cargo.toml" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
[ -n "$RUSTC_VERSION" ] || RUSTC_VERSION="unavailable"
[ -n "$CARGO_VERSION" ] || CARGO_VERSION="unavailable"
[ -n "$STELLAR_CLI_VERSION" ] || STELLAR_CLI_VERSION="unavailable"
[ -n "$SOROBAN_SDK_VERSION" ] || SOROBAN_SDK_VERSION="unavailable"

echo "==> Network: $NETWORK ($NETWORK_PASSPHRASE)"
echo "==> RPC: $RPC_URL"
echo "==> Building contracts"
(cd "$CONTRACTS_DIR" && stellar contract build)

for wasm in escrow dispute reputation; do
  [ -f "$WASM_DIR/$wasm.wasm" ] || { echo "error: expected wasm artifact $WASM_DIR/$wasm.wasm not found" >&2; exit 1; }
done
WASM_ESCROW_SHA256="$(sha256sum "$WASM_DIR/escrow.wasm" | awk '{print $1}')"
WASM_DISPUTE_SHA256="$(sha256sum "$WASM_DIR/dispute.wasm" | awk '{print $1}')"
WASM_REPUTATION_SHA256="$(sha256sum "$WASM_DIR/reputation.wasm" | awk '{print $1}')"
echo "    escrow.wasm    sha256 $WASM_ESCROW_SHA256"
echo "    dispute.wasm   sha256 $WASM_DISPUTE_SHA256"
echo "    reputation.wasm sha256 $WASM_REPUTATION_SHA256"

ADMIN="$(stellar keys address "$IDENTITY")"
echo "==> Deployer/admin address: $ADMIN"

LAST_OUTPUT=""
LAST_TX_HASH=""
LAST_TX_LEDGER=""
fetch_ledger() {
  local hash="$1" body ledger attempt
  for attempt in 1 2 3 4 5; do
    body="$(curl -fsS -m 10 -X POST "$RPC_URL" -H 'Content-Type: application/json' \
      -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getTransaction\",\"params\":{\"hash\":\"$hash\"}}" 2>/dev/null || true)"
    ledger="$(printf '%s' "$body" | node -e '
      let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
        try { const j = JSON.parse(s); const r = j.result || j; console.log(r.ledger ?? r.ledgerSeq ?? ""); }
        catch { console.log(""); }
      });')"
    if [ -z "$ledger" ]; then
      body="$(curl -fsS -m 10 "$HORIZON_URL/transactions/$hash" 2>/dev/null || true)"
      ledger="$(printf '%s' "$body" | node -e '
        let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
          try { const j = JSON.parse(s); console.log(j.ledger ?? ""); } catch { console.log(""); }
        });')"
    fi
    if [ -n "$ledger" ]; then
      printf '%s\n' "$ledger"
      return 0
    fi
    sleep 1
  done
  return 1
}

run_tx_capture() {
  local label="$1"; shift
  local tmp
  tmp="$(mktemp)"
  if ! "$@" >"$tmp" 2>&1; then
    echo "error: $label failed" >&2
    cat "$tmp" >&2
    rm -f "$tmp"
    exit 1
  fi
  LAST_OUTPUT="$(cat "$tmp")"
  rm -f "$tmp"
  printf '%s\n' "$LAST_OUTPUT"
  LAST_TX_HASH="$(printf '%s\n' "$LAST_OUTPUT" | grep -oE '\b[0-9a-f]{64}\b' | head -1 || true)"
  if [ -z "$LAST_TX_HASH" ]; then
    echo "error: could not capture transaction hash for $label from stellar-cli output" >&2
    exit 1
  fi
  LAST_TX_LEDGER="$(fetch_ledger "$LAST_TX_HASH" || true)"
  if [ -z "$LAST_TX_LEDGER" ]; then
    echo "error: could not resolve ledger for $label transaction $LAST_TX_HASH via RPC/Horizon" >&2
    exit 1
  fi
  echo "    tx $LAST_TX_HASH (ledger $LAST_TX_LEDGER)"
}

deploy_contract() {
  local name="$1" wasm="$2"
  echo "==> Deploying $name"
  run_tx_capture "deploy $name" stellar contract deploy --wasm "$wasm" --source "$IDENTITY" --network "$NETWORK"
  DEPLOYED_ID="$(printf '%s\n' "$LAST_OUTPUT" | grep -oE 'C[A-Z2-7]{55}' | tail -1 || true)"
  if [ -z "$DEPLOYED_ID" ]; then
    echo "error: could not read deployed contract id for $name" >&2
    exit 1
  fi
}

deploy_contract escrow "$WASM_DIR/escrow.wasm"
ESCROW_CONTRACT_ID="$DEPLOYED_ID"
ESCROW_DEPLOY_HASH="$LAST_TX_HASH"; ESCROW_DEPLOY_LEDGER="$LAST_TX_LEDGER"
echo "    escrow:     $ESCROW_CONTRACT_ID"

deploy_contract dispute "$WASM_DIR/dispute.wasm"
DISPUTE_CONTRACT_ID="$DEPLOYED_ID"
DISPUTE_DEPLOY_HASH="$LAST_TX_HASH"; DISPUTE_DEPLOY_LEDGER="$LAST_TX_LEDGER"
echo "    dispute:    $DISPUTE_CONTRACT_ID"

deploy_contract reputation "$WASM_DIR/reputation.wasm"
REPUTATION_CONTRACT_ID="$DEPLOYED_ID"
REPUTATION_DEPLOY_HASH="$LAST_TX_HASH"; REPUTATION_DEPLOY_LEDGER="$LAST_TX_LEDGER"
echo "    reputation: $REPUTATION_CONTRACT_ID"

invoke_tx() {
  local label="$1" id="$2"; shift 2
  run_tx_capture "$label" stellar contract invoke --id "$id" --source "$IDENTITY" --network "$NETWORK" -- "$@"
}

view_call() {
  local id="$1"; shift
  local out
  if ! out="$(stellar contract invoke --id "$id" --source "$IDENTITY" --network "$NETWORK" -- "$@" 2>&1)"; then
    echo "error: view call $id $* failed" >&2
    echo "$out" >&2
    exit 1
  fi
  printf '%s\n' "$out"
}

echo "==> Initializing contracts"
# escrow is told which dispute contract is allowed to call resolve().
invoke_tx "init escrow" "$ESCROW_CONTRACT_ID" init --admin "$ADMIN" --dispute_contract "$DISPUTE_CONTRACT_ID"
ESCROW_INIT_HASH="$LAST_TX_HASH"; ESCROW_INIT_LEDGER="$LAST_TX_LEDGER"
# dispute knows its arbitrator panel and M-of-N threshold.
invoke_tx "init dispute" "$DISPUTE_CONTRACT_ID" init --admin "$ADMIN" --arbitrators "[\"$ADMIN\"]" --threshold 1
DISPUTE_INIT_HASH="$LAST_TX_HASH"; DISPUTE_INIT_LEDGER="$LAST_TX_LEDGER"
# reputation verifies completions against the escrow contract.
invoke_tx "init reputation" "$REPUTATION_CONTRACT_ID" init --admin "$ADMIN" --escrow_contract "$ESCROW_CONTRACT_ID"
REPUTATION_INIT_HASH="$LAST_TX_HASH"; REPUTATION_INIT_LEDGER="$LAST_TX_LEDGER"

echo "==> Configuring escrow economics"
invoke_tx "configure escrow dispute timeout" "$ESCROW_CONTRACT_ID" set_dispute_timeout --timeout_seconds "$ESCROW_TIMEOUT_SECONDS"
CFG_TIMEOUT_HASH="$LAST_TX_HASH"; CFG_TIMEOUT_LEDGER="$LAST_TX_LEDGER"
invoke_tx "configure escrow dispute bond" "$ESCROW_CONTRACT_ID" set_dispute_bond --bond_amount "$DISPUTE_BOND_AMOUNT"
CFG_BOND_HASH="$LAST_TX_HASH"; CFG_BOND_LEDGER="$LAST_TX_LEDGER"
invoke_tx "configure escrow max active disputes" "$ESCROW_CONTRACT_ID" set_max_active_disputes --limit "$MAX_ACTIVE_DISPUTES"
CFG_LIMIT_HASH="$LAST_TX_HASH"; CFG_LIMIT_LEDGER="$LAST_TX_LEDGER"

echo "==> Verifying canonical asset metadata on-chain"
normalize_scalar() {
  printf '%s' "$1" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/^"//; s/"$//' | tr -d '\r'
}
assert_eq() {
  local field="$1" actual="$2" expected="$3"
  if [ "$actual" != "$expected" ]; then
    echo "error: on-chain $field is '$actual', expected '$expected'" >&2
    exit 1
  fi
  echo "    ok: $field = $actual"
}

USDC_SYMBOL="$(normalize_scalar "$(view_call "$USDC_CONTRACT_ID" symbol)")"
USDC_DECIMALS="$(normalize_scalar "$(view_call "$USDC_CONTRACT_ID" decimals)")"
XLM_SYMBOL="$(normalize_scalar "$(view_call "$XLM_CONTRACT_ID" symbol)")"
XLM_DECIMALS="$(normalize_scalar "$(view_call "$XLM_CONTRACT_ID" decimals)")"
assert_eq "USDC symbol" "$USDC_SYMBOL" "USDC"
assert_eq "USDC decimals" "$USDC_DECIMALS" "7"
case "$XLM_SYMBOL" in native|XLM) ;; *) echo "error: on-chain XLM symbol is '$XLM_SYMBOL', expected native or XLM" >&2; exit 1 ;; esac
assert_eq "XLM decimals" "$XLM_DECIMALS" "7"
echo "    ok: XLM symbol = $XLM_SYMBOL"

echo "==> Verifying on-chain configuration"
ON_CHAIN_DISPUTE="$(normalize_scalar "$(view_call "$ESCROW_CONTRACT_ID" dispute_contract)")"
assert_eq "escrow.dispute_contract" "$ON_CHAIN_DISPUTE" "$DISPUTE_CONTRACT_ID"
ON_CHAIN_ESCROW_ADMIN="$(normalize_scalar "$(view_call "$ESCROW_CONTRACT_ID" get_admin)")"
assert_eq "escrow.get_admin" "$ON_CHAIN_ESCROW_ADMIN" "$ADMIN"
ON_CHAIN_TIMEOUT="$(normalize_scalar "$(view_call "$ESCROW_CONTRACT_ID" dispute_timeout_seconds)")"
assert_eq "escrow.dispute_timeout_seconds" "$ON_CHAIN_TIMEOUT" "$ESCROW_TIMEOUT_SECONDS"
ON_CHAIN_BOND="$(normalize_scalar "$(view_call "$ESCROW_CONTRACT_ID" dispute_bond)")"
assert_eq "escrow.dispute_bond" "$ON_CHAIN_BOND" "$DISPUTE_BOND_AMOUNT"
ON_CHAIN_LIMIT="$(normalize_scalar "$(view_call "$ESCROW_CONTRACT_ID" max_active_disputes)")"
assert_eq "escrow.max_active_disputes" "$ON_CHAIN_LIMIT" "$MAX_ACTIVE_DISPUTES"
ON_CHAIN_ESCROW_PAUSED="$(normalize_scalar "$(view_call "$ESCROW_CONTRACT_ID" is_paused)")"
assert_eq "escrow.is_paused" "$ON_CHAIN_ESCROW_PAUSED" "false"

ON_CHAIN_THRESHOLD="$(normalize_scalar "$(view_call "$DISPUTE_CONTRACT_ID" threshold)")"
assert_eq "dispute.threshold" "$ON_CHAIN_THRESHOLD" "1"
ON_CHAIN_PANEL_VERSION="$(normalize_scalar "$(view_call "$DISPUTE_CONTRACT_ID" panel_version)")"
assert_eq "dispute.panel_version" "$ON_CHAIN_PANEL_VERSION" "0"
ON_CHAIN_DISPUTE_ADMIN="$(normalize_scalar "$(view_call "$DISPUTE_CONTRACT_ID" get_admin)")"
assert_eq "dispute.get_admin" "$ON_CHAIN_DISPUTE_ADMIN" "$ADMIN"
ON_CHAIN_DISPUTE_PAUSED="$(normalize_scalar "$(view_call "$DISPUTE_CONTRACT_ID" is_paused)")"
assert_eq "dispute.is_paused" "$ON_CHAIN_DISPUTE_PAUSED" "false"
ON_CHAIN_PANEL_RAW="$(view_call "$DISPUTE_CONTRACT_ID" arbitrators)"
ON_CHAIN_PANEL="$(printf '%s' "$ON_CHAIN_PANEL_RAW" | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    try { const v = JSON.parse(s.trim()); console.log(JSON.stringify(v)); }
    catch { const m = s.match(/G[A-Z2-7]{55}/g) || []; console.log(JSON.stringify(m)); }
  });')"
assert_eq "dispute.arbitrators" "$ON_CHAIN_PANEL" "[\"$ADMIN\"]"

ON_CHAIN_REPUTATION_ADMIN="$(normalize_scalar "$(view_call "$REPUTATION_CONTRACT_ID" get_admin)")"
assert_eq "reputation.get_admin" "$ON_CHAIN_REPUTATION_ADMIN" "$ADMIN"
ON_CHAIN_REPUTATION_ESCROW="$(normalize_scalar "$(view_call "$REPUTATION_CONTRACT_ID" escrow_contract)")"
assert_eq "reputation.escrow_contract" "$ON_CHAIN_REPUTATION_ESCROW" "$ESCROW_CONTRACT_ID"

echo "==> Staging deployment artifacts"
mkdir -p "$DEPLOYMENTS_DIR"
MANIFEST_TMP="$MANIFEST_PATH.tmp.$$"
FE_ENV="$REPO_ROOT/frontend/.env"
FE_TMP="$FE_ENV.tmp.$$"
BE_ENV="$REPO_ROOT/backend/.env.contracts"
BE_TMP="$BE_ENV.tmp.$$"
cleanup_tmp() {
  rm -f "$MANIFEST_TMP" "$FE_TMP" "$BE_TMP"
}
trap cleanup_tmp EXIT

cat > "$MANIFEST_TMP" <<JSON
{
  "schema_version": 2,
  "network": "$NETWORK",
  "network_passphrase": "$NETWORK_PASSPHRASE",
  "rpc_url": "$RPC_URL",
  "horizon_url": "$HORIZON_URL",
  "admin": "$ADMIN",
  "escrow_contract_id": "$ESCROW_CONTRACT_ID",
  "dispute_contract_id": "$DISPUTE_CONTRACT_ID",
  "reputation_contract_id": "$REPUTATION_CONTRACT_ID",
  "usdc_contract_id": "$USDC_CONTRACT_ID",
  "xlm_contract_id": "$XLM_CONTRACT_ID",
  "default_asset": "USDC",
  "assets": {
    "USDC": {
      "contract_id": "$USDC_CONTRACT_ID",
      "issuer": "$CANONICAL_USDC_ISSUER",
      "asset_code": "USDC",
      "symbol": "USDC",
      "decimals": 7,
      "kind": "canonical-testnet-sac"
    },
    "XLM": {
      "contract_id": "$XLM_CONTRACT_ID",
      "symbol": "native",
      "decimals": 7,
      "kind": "native-sac"
    }
  },
  "config": {
    "escrow": {
      "admin": "$ADMIN",
      "dispute_contract": "$DISPUTE_CONTRACT_ID",
      "dispute_timeout_seconds": $ESCROW_TIMEOUT_SECONDS,
      "dispute_bond": "$DISPUTE_BOND_AMOUNT",
      "max_active_disputes": $MAX_ACTIVE_DISPUTES,
      "paused": false
    },
    "dispute": {
      "admin": "$ADMIN",
      "arbitrators": ["$ADMIN"],
      "threshold": 1,
      "panel_version": 0,
      "paused": false
    },
    "reputation": {
      "admin": "$ADMIN",
      "escrow_contract": "$ESCROW_CONTRACT_ID"
    },
    "default_asset": "USDC"
  },
  "deployment": {
    "source_commit": "$SOURCE_COMMIT",
    "source_dirty": $SOURCE_DIRTY,
    "toolchain": {
      "rustc": "$RUSTC_VERSION",
      "cargo": "$CARGO_VERSION",
      "stellar_cli": "$STELLAR_CLI_VERSION",
      "soroban_sdk": "$SOROBAN_SDK_VERSION"
    },
    "wasm": {
      "escrow": {
        "path": "contracts/target/wasm32v1-none/release/escrow.wasm",
        "sha256": "$WASM_ESCROW_SHA256"
      },
      "dispute": {
        "path": "contracts/target/wasm32v1-none/release/dispute.wasm",
        "sha256": "$WASM_DISPUTE_SHA256"
      },
      "reputation": {
        "path": "contracts/target/wasm32v1-none/release/reputation.wasm",
        "sha256": "$WASM_REPUTATION_SHA256"
      }
    },
    "transactions": {
      "deploy": {
        "escrow": { "hash": "$ESCROW_DEPLOY_HASH", "ledger": $ESCROW_DEPLOY_LEDGER },
        "dispute": { "hash": "$DISPUTE_DEPLOY_HASH", "ledger": $DISPUTE_DEPLOY_LEDGER },
        "reputation": { "hash": "$REPUTATION_DEPLOY_HASH", "ledger": $REPUTATION_DEPLOY_LEDGER }
      },
      "init": {
        "escrow": { "hash": "$ESCROW_INIT_HASH", "ledger": $ESCROW_INIT_LEDGER },
        "dispute": { "hash": "$DISPUTE_INIT_HASH", "ledger": $DISPUTE_INIT_LEDGER },
        "reputation": { "hash": "$REPUTATION_INIT_HASH", "ledger": $REPUTATION_INIT_LEDGER }
      },
      "configure": {
        "escrow_set_dispute_timeout": { "hash": "$CFG_TIMEOUT_HASH", "ledger": $CFG_TIMEOUT_LEDGER },
        "escrow_set_dispute_bond": { "hash": "$CFG_BOND_HASH", "ledger": $CFG_BOND_LEDGER },
        "escrow_set_max_active_disputes": { "hash": "$CFG_LIMIT_HASH", "ledger": $CFG_LIMIT_LEDGER }
      }
    },
    "evidence_status": "complete"
  }
}
JSON

cat > "$FE_TMP" <<ENV
VITE_NETWORK=$NETWORK
VITE_API_URL=$VITE_API_URL
VITE_ESCROW_CONTRACT_ID=$ESCROW_CONTRACT_ID
VITE_DISPUTE_CONTRACT_ID=$DISPUTE_CONTRACT_ID
VITE_REPUTATION_CONTRACT_ID=$REPUTATION_CONTRACT_ID
VITE_USDC_CONTRACT_ID=$USDC_CONTRACT_ID
VITE_XLM_CONTRACT_ID=$XLM_CONTRACT_ID
VITE_READONLY_SOURCE=$READONLY_SOURCE
ENV

cat > "$BE_TMP" <<ENV
STELLAR_NETWORK=$NETWORK
DEFAULT_ASSET=USDC
ESCROW_CONTRACT_ID=$ESCROW_CONTRACT_ID
DISPUTE_CONTRACT_ID=$DISPUTE_CONTRACT_ID
REPUTATION_CONTRACT_ID=$REPUTATION_CONTRACT_ID
USDC_CONTRACT_ID=$USDC_CONTRACT_ID
XLM_CONTRACT_ID=$XLM_CONTRACT_ID
ARBITRATOR_ADDRESSES=$ADMIN
ENV

echo "==> Validating staged manifest and configuration"
node "$REPO_ROOT/scripts/verify_deployment.mjs" --manifest "$MANIFEST_TMP" --require-evidence $([ "$USDC_CONTRACT_ID" = "$CANONICAL_USDC_CONTRACT_ID" ] && [ "$XLM_CONTRACT_ID" = "$CANONICAL_XLM_CONTRACT_ID" ] && echo "--profile testnet")
if [ "$USDC_CONTRACT_ID" = "$CANONICAL_USDC_CONTRACT_ID" ] && [ "$XLM_CONTRACT_ID" = "$CANONICAL_XLM_CONTRACT_ID" ]; then
  node "$REPO_ROOT/scripts/preflight.mjs" --env-file "$BE_TMP" --deployments "$MANIFEST_TMP" --require-network "$NETWORK" --profile testnet
else
  node "$REPO_ROOT/scripts/preflight.mjs" --env-file "$BE_TMP" --deployments "$MANIFEST_TMP" --require-network "$NETWORK"
fi

echo "==> Publishing verified artifacts atomically"
if [ -f "$FE_ENV" ] && [ "$KEEP_FRONTEND_ENV" = "1" ]; then
  echo "    KEEP_FRONTEND_ENV=1, leaving $FE_ENV untouched"
  rm -f "$FE_TMP"
else
  if [ -f "$FE_ENV" ]; then
    cp "$FE_ENV" "$FE_ENV.bak"
    echo "    backed up previous $FE_ENV to $FE_ENV.bak"
  fi
  mv "$FE_TMP" "$FE_ENV"
fi
mv "$BE_TMP" "$BE_ENV"
mv "$MANIFEST_TMP" "$MANIFEST_PATH"
trap - EXIT

echo "==> Wrote $MANIFEST_PATH"
echo "==> Wrote $FE_ENV"
echo "==> Wrote $BE_ENV"

cat <<CHECKLIST

==> Redeploy checklist — every consumer of these ids must be updated:

    1. Backend env (Render dashboard → stellar-freelance-api → Environment).
       render.yaml no longer carries contract ids, so set these and redeploy:
         DEFAULT_ASSET=USDC
         ESCROW_CONTRACT_ID=$ESCROW_CONTRACT_ID
         DISPUTE_CONTRACT_ID=$DISPUTE_CONTRACT_ID
         REPUTATION_CONTRACT_ID=$REPUTATION_CONTRACT_ID
         USDC_CONTRACT_ID=$USDC_CONTRACT_ID
         XLM_CONTRACT_ID=$XLM_CONTRACT_ID
         ARBITRATOR_ADDRESSES=$ADMIN

    2. Frontend (Vercel): frontend/.env above is baked in at build time.
       Set the same VITE_* vars and redeploy:  cd frontend && vercel deploy --prod

    3. Local / VPS backend: backend/.env.contracts above is ready to load.

    Verify the published evidence:
      node scripts/verify_deployment.mjs --manifest "$MANIFEST_PATH" --require-evidence
      cd backend && npm run preflight -- --on-chain

    Explorer links:
      escrow:     https://stellar.expert/explorer/testnet/contract/$ESCROW_CONTRACT_ID
      dispute:    https://stellar.expert/explorer/testnet/contract/$DISPUTE_CONTRACT_ID
      reputation: https://stellar.expert/explorer/testnet/contract/$REPUTATION_CONTRACT_ID
      USDC SAC:   https://stellar.expert/explorer/testnet/contract/$USDC_CONTRACT_ID
      XLM SAC:    https://stellar.expert/explorer/testnet/contract/$XLM_CONTRACT_ID

    The API compares its configured ids with $MANIFEST_PATH at
    startup and logs "[config] Contract IDs do not match the latest deploy" when
    they diverge. Full procedure: docs/DEPLOYMENT.md → "Redeploying the contracts".

CHECKLIST

echo "==> Done."
