#!/usr/bin/env bash
#
# End-to-end demo on testnet: create a job, fund it, release a milestone, and
# rate the counterparty. Reproduces the flow the frontend performs.
#
# Usage:
#   scripts/deploy_testnet.sh          # once, to deploy + initialize
#   scripts/demo_testnet.sh            # then run the demo (manifest DEFAULT_ASSET, USDC)
#   scripts/demo_testnet.sh --xlm      # run with the native XLM SAC instead
#
# Environment variables:
#   NETWORK           – stellar network (default: testnet)
#   IDENTITY          – funded identity used as the client (default: deployer)
#   FREELANCER        – public key of the freelancer (default: a generated identity)
#   DEFAULT_ASSET     – asset to use when TOKEN_CONTRACT_ID is unset (default: manifest or USDC)
#   TOKEN_CONTRACT_ID – explicit SAC to pay with, overriding DEFAULT_ASSET
# Legacy switches: USE_USDC=1 selects USDC, USE_USDC=0 selects XLM.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOYMENTS="$REPO_ROOT/deployments/testnet.json"

NETWORK="${NETWORK:-testnet}"
IDENTITY="${IDENTITY:-deployer}"
FREELANCER_IDENTITY="${FREELANCER_IDENTITY:-freelancer}"

[ -f "$DEPLOYMENTS" ] || {
  echo "error: $DEPLOYMENTS not found. Run scripts/deploy_testnet.sh first." >&2
  exit 1
}

json() { grep -oE "\"$1\": *\"[^\"]*\"" "$DEPLOYMENTS" | sed -E 's/.*: *"([^"]*)"/\1/'; }

ESCROW="$(json escrow_contract_id)"
DISPUTE="$(json dispute_contract_id)"
REPUTATION="$(json reputation_contract_id)"
CONTRACT_USDC="$(json usdc_contract_id)"
CONTRACT_XLM="$(json xlm_contract_id)"
MANIFEST_DEFAULT_ASSET="$(json default_asset)"

CLIENT="$(stellar keys address "$IDENTITY")"

if ! stellar keys address "$FREELANCER_IDENTITY" >/dev/null 2>&1; then
  echo "==> Generating + funding freelancer identity '$FREELANCER_IDENTITY'"
  stellar keys generate "$FREELANCER_IDENTITY" --network "$NETWORK" --fund
fi
FREELANCER="$(stellar keys address "$FREELANCER_IDENTITY")"

ASSET="${DEFAULT_ASSET:-${MANIFEST_DEFAULT_ASSET:-USDC}}"
if [ "${USE_USDC:-}" = "1" ] || [ "${1:-}" = "--usdc" ]; then
  ASSET="USDC"
elif [ "${USE_USDC:-}" = "0" ] || [ "${1:-}" = "--xlm" ]; then
  ASSET="XLM"
fi
ASSET="$(printf '%s' "$ASSET" | tr '[:lower:]' '[:upper:]')"

TOKEN="${TOKEN_CONTRACT_ID:-}"
if [ -z "$TOKEN" ]; then
  case "$ASSET" in
    USDC)
      TOKEN="${CONTRACT_USDC:-CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA}"
      echo "==> Using configured testnet USDC SAC: $TOKEN"
      ;;
    XLM)
      TOKEN="${CONTRACT_XLM:-CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC}"
      echo "==> Using configured testnet XLM SAC: $TOKEN"
      ;;
    *)
      echo "error: unsupported DEFAULT_ASSET '$ASSET' (expected USDC or XLM); set TOKEN_CONTRACT_ID explicitly" >&2
      exit 1
      ;;
  esac
fi

case "$TOKEN" in
  CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA)
    echo "==> Demo pays in canonical testnet USDC; fund the client with testnet USDC before running." ;;
  CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC)
    echo "==> Demo pays in native XLM (testnet)." ;;
esac

EXPIRY=$(( $(date +%s) + 3600 ))
# Per-milestone deadlines (u64, unix seconds). The contract stores them but does
# not enforce them yet (issue #48), so they are advisory — they are still real
# timestamps rather than a placeholder 0, so the demo does not normalise a value
# the field's documentation no longer implies.
FIRST_DEADLINE=$(( $(date +%s) + 1800 ))
SECOND_DEADLINE=$(( $(date +%s) + 2400 ))
# 1 XLM / 0.1 XLM in stroops, as a Vec<Milestone> JSON argument.
# Amount (i128) is encoded as a string; deadline (u64) as a number.
MILESTONES="[{\"amount\":\"10000000\",\"deadline\":$FIRST_DEADLINE,\"released\":false,\"released_amount\":\"0\"},{\"amount\":\"1000000\",\"deadline\":$SECOND_DEADLINE,\"released\":false,\"released_amount\":\"0\"}]"

invoke() { stellar contract invoke --id "$1" --source "$IDENTITY" --network "$NETWORK" -- "${@:2}"; }

echo "==> create"
ESCROW_ID="$(invoke "$ESCROW" create \
  --client "$CLIENT" \
  --freelancer "$FREELANCER" \
  --token "$TOKEN" \
  --milestones "$MILESTONES" \
  --expiry "$EXPIRY" | tail -1)"
echo "    escrow id: $ESCROW_ID"

echo "==> fund"
invoke "$ESCROW" fund --escrow_id "$ESCROW_ID"

echo "==> release all milestones"
invoke "$ESCROW" release_milestone --escrow_id "$ESCROW_ID" --milestone_index 0
invoke "$ESCROW" release_milestone --escrow_id "$ESCROW_ID" --milestone_index 1

echo "==> get (expect status Completed)"
invoke "$ESCROW" get --escrow_id "$ESCROW_ID"

echo "==> rate the freelancer"
invoke "$REPUTATION" submit \
  --rater "$CLIENT" \
  --ratee "$FREELANCER" \
  --escrow_id "$ESCROW_ID" \
  --score 5

echo "==> freelancer reputation"
invoke "$REPUTATION" get_aggregate --address "$FREELANCER"

echo "==> Done. Dispute contract for reference: $DISPUTE"
