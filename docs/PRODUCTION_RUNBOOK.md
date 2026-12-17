# Production Deployment Runbook & Operational Guide

This runbook defines the comprehensive operational procedures, security checklists, architecture requirements, and post-deployment validation steps required to safely launch and operate the **Stellar Freelance Payment Platform** on **Stellar Mainnet (Public Network)**.

---

## 1. Network & Infrastructure Architecture

| Layer | Provider / Target | Configuration Requirements |
|---|---|---|
| **Network** | Stellar Public Network (`Public Global Stellar Network ; September 2015`) | Passphrase: `Public Global Stellar Network ; September 2015` |
| **Contracts** | Soroban Runtime v22+ (`wasm32v1-none`) | Admin multisig required; upgrade authorization restricted |
| **Backend API** | High-availability container cluster (Render / Railway / Fly.io / AWS ECS) | Minimum 2 replicas, Tini PID 1 init, 15s graceful drain timeout |
| **Database** | Managed PostgreSQL 15+ (AWS RDS / Neon / Supabase) | Multi-AZ standby, daily automated backups, connection pooling (PgBouncer) |
| **Event Indexer** | Dedicated long-running backend process | Persistent DB cursor tracking, dead-letter storage, staleness monitoring |
| **Frontend** | Edge CDN (Vercel / Cloudflare Pages) | Immutable cache on hashed assets, strict CSP and HSTS headers |

---

## 2. Canonical Mainnet Asset Contract Addresses

Smart contracts handle financial milestone settlements. Only audited, canonical Stellar Asset Contracts (SACs) issued by verified entities must be used:

### Official Circle USDC (Stellar Mainnet)
- **Asset Code:** `USDC`
- **Issuer Account:** `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`
- **SAC Contract ID:** `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`
- **Decimals:** 7
- **Explorer:** <https://stellar.expert/explorer/public/asset/USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN>

### Native Lumens (XLM) SAC
- **Asset Code:** `native`
- **SAC Contract ID:** `CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2SLH34XYZDO`
- **Decimals:** 7
- **Explorer:** <https://stellar.expert/explorer/public/asset/XLM>

> [!CAUTION]
> Never substitute custom or unverified token contract wrappers in production. Always verify contract IDs against Circle's official documentation and Stellar.expert.

---

## 3. Pre-Flight Security & Operational Checklist

Before issuing any mainnet transactions or deploying production services, ensure every item below is completed and verified:

- [ ] **Smart Contract Audit:** Independent third-party security audit completed for `contracts/escrow`, `contracts/dispute`, and `contracts/reputation`.
- [ ] **Admin Multi-Sig Setup:** No single private key holds administrative authority. Master admin key weight is set to 0, replaced by an M-of-N multisig panel (e.g. 2-of-3 or 3-of-5) using hardware signers (Ledger).
- [ ] **Bytecode Determinism:** Contracts are built inside a reproducible Docker environment matching the audited Git commit hash (`stellar contract build`).
- [ ] **Soroban RPC High Availability:** Multiple RPC endpoints configured with automatic failover (primary: dedicated RPC node / QuickNode; fallback: SDF public endpoint).
- [ ] **Database Encryption & Backups:** PostgreSQL storage encryption at rest (AES-256), point-in-time recovery (PITR) enabled with 7-day retention.
- [ ] **SSL / TLS Termination:** Valid TLS 1.3 certificates enforced with HTTP Strict Transport Security (`Strict-Transport-Security: max-age=31536000; includeSubDomains; preload`).
- [ ] **CORS Origin Restriction:** `CORS_ORIGIN` environment variable locked to production frontend domain(s). Unrestricted wildcard (`*`) is strictly disallowed.
- [ ] **Rate Limiting:** IP-based and route-specific rate limiting active on `/api/users/challenge`, `/api/users/auth`, and global endpoints.
- [ ] **Secrets Management:** Environment secrets (`DATABASE_URL`, `JWT_SECRET`) injected via secure secret managers (AWS Secrets Manager, HashiCorp Vault, or Doppler). No secrets in Git.
- [ ] **Config Preflight:** `cd backend && npm run preflight` passes for the production environment; `/metrics` authentication (`METRICS_TOKEN` or basic auth) is set; `ENABLE_API_DOCS` is not enabled.
- [ ] **Metrics Auth Fail-Closed:** Verify `/metrics` denies access (401/503) when `METRICS_USERNAME`/`METRICS_PASSWORD` or `METRICS_TOKEN` are unset. Unauthenticated metrics access is only permitted via an explicit local-development opt-in flag and must never be enabled in production. Confirm credentials are accepted only via the `Authorization` header (or mTLS/network ACL) and that `?token=` query-string credentials are rejected.
- [ ] **Webhook HTTPS / SSRF Policy:** Verify webhook subscriptions require `https://` URLs (any development-only exception is explicitly disabled in production), reject embedded URL credentials, and block private/loopback/link-local/metadata/multicast/reserved IPs and internal hostnames after DNS resolution. Confirm delivery-time IP re-validation, redirect blocking (or redirect-target validation), and bounded outbound request timeout/response-size limits are active.
- [ ] **Log Redaction of Sensitive Query Parameters:** Verify request logging redacts or strips sensitive query parameters (`token`, `access_token`, `authorization`, `auth`, `secret`, `key`, `api_key`, including URL-encoded and nested variants) before writing URLs. Confirm SSE (`/api/messages/:jobId/stream`), `/metrics`, and email verification links never emit bearer credentials to logs or log shippers.
- [ ] **Observability & Alerting:** Sentry/Datadog monitoring configured for unhandled exceptions, indexer cursor lag, and contract configuration drift warnings. Configure `ALERT_WEBHOOK_URL` for indexer and SLO breach alerts; follow `docs/SLO_MONITORING.md` for SLO targets, dashboard queries and investigation steps.

---

## 4. Multi-Sig Admin Governance Configuration

The `escrow`, `dispute`, and `reputation` contracts each require an `admin` address upon initialization. In production, this must be a multi-signature account.

### Configuring a 2-of-3 Admin Account on Stellar

```bash
# 1. Generate or import three separate hardware key addresses:
# KEY_1 (Operations Lead), KEY_2 (Engineering Lead), KEY_3 (Security Auditor)

# 2. Establish account thresholds on the primary Admin account (ADMIN_PUBKEY):
stellar tx set-options \
  --source-account ADMIN_SECRET \
  --master-weight 10 \
  --low-threshold 20 \
  --medium-threshold 20 \
  --high-threshold 20 \
  --network mainnet

# 3. Add signer keys with weight 10 each:
stellar tx set-options \
  --source-account ADMIN_SECRET \
  --signer KEY_1 --signer-weight 10 \
  --network mainnet

stellar tx set-options \
  --source-account ADMIN_SECRET \
  --signer KEY_2 --signer-weight 10 \
  --network mainnet

stellar tx set-options \
  --source-account ADMIN_SECRET \
  --signer KEY_3 --signer-weight 10 \
  --network mainnet

# 4. Remove master key weight to eliminate single-point-of-failure:
stellar tx set-options \
  --source-account ADMIN_SECRET \
  --master-weight 0 \
  --network mainnet
```

Any future administrative operations (such as rotating the arbitrator panel or setting dispute timeouts) will require 2 out of 3 signatures.

---

## 5. Mainnet Deployment Procedure

### Phase 1: Build & Deploy Smart Contracts

```bash
# Ensure Rust and target are installed
rustup target add wasm32v1-none

# 1. Build release binaries
stellar contract build

# 2. Inspect and record wasm bytecode hashes
ESCROW_HASH=$(stellar contract install --wasm contracts/target/wasm32v1-none/release/escrow.wasm --network mainnet)
DISPUTE_HASH=$(stellar contract install --wasm contracts/target/wasm32v1-none/release/dispute.wasm --network mainnet)
REPUTATION_HASH=$(stellar contract install --wasm contracts/target/wasm32v1-none/release/reputation.wasm --network mainnet)

echo "Escrow Wasm Hash: $ESCROW_HASH"
echo "Dispute Wasm Hash: $DISPUTE_HASH"
echo "Reputation Wasm Hash: $REPUTATION_HASH"

# 3. Deploy contract instances
ESCROW_ID=$(stellar contract deploy --wasm-hash "$ESCROW_HASH" --network mainnet)
DISPUTE_ID=$(stellar contract deploy --wasm-hash "$DISPUTE_HASH" --network mainnet)
REPUTATION_ID=$(stellar contract deploy --wasm-hash "$REPUTATION_HASH" --network mainnet)

# 4. Initialize contracts
# Escrow: init(admin, dispute_contract)
stellar contract invoke --id "$ESCROW_ID" --network mainnet -- init \
  --admin "$ADMIN_MULTISIG" \
  --dispute_contract "$DISPUTE_ID"

# Dispute: init(admin, arbitrators, threshold)
stellar contract invoke --id "$DISPUTE_ID" --network mainnet -- init \
  --admin "$ADMIN_MULTISIG" \
  --arbitrators "[\"$ARB_1\",\"$ARB_2\",\"$ARB_3\"]" \
  --threshold 2

# Reputation: init(admin, escrow_contract)
stellar contract invoke --id "$REPUTATION_ID" --network mainnet -- init \
  --admin "$ADMIN_MULTISIG" \
  --escrow_contract "$ESCROW_ID"

# 5. Record IDs in deployments/mainnet.json
cat <<EOF > deployments/mainnet.json
{
  "network": "mainnet",
  "escrow_contract_id": "$ESCROW_ID",
  "dispute_contract_id": "$DISPUTE_ID",
  "reputation_contract_id": "$REPUTATION_ID",
  "usdc_contract_id": "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
  "xlm_contract_id": "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2SLH34XYZDO"
}
EOF
```

### Phase 2: Deploy Production Backend

1. **Database Migrations:**
   ```bash
   npx prisma migrate deploy
   ```
2. **Configure Environment Variables:**
   - `PORT=3000`
   - `NODE_ENV=production`
   - `STELLAR_NETWORK=mainnet`
   - `DATABASE_URL=postgresql://...`
   - `JWT_SECRET=<32+ character random secret>`
   - `SOROBAN_RPC_URL=https://soroban-mainnet.stellar.org` (or dedicated RPC provider)
   - `ESCROW_CONTRACT_ID=$ESCROW_ID`
   - `DISPUTE_CONTRACT_ID=$DISPUTE_ID`
   - `REPUTATION_CONTRACT_ID=$REPUTATION_ID`
   - `USDC_CONTRACT_ID=CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`
   - `XLM_CONTRACT_ID=CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2SLH34XYZDO`
   - `DEFAULT_ASSET=USDC` (the default asset must have its contract id set; startup fails otherwise)
   - `ARBITRATOR_ADDRESSES=$ARB_1,$ARB_2,$ARB_3`
   - `CORS_ORIGIN=https://app.yourdomain.com`
   - `TRUST_PROXY=1`
   - `METRICS_TOKEN=<random secret>` (production refuses to start without protected `/metrics`)
   - Do **not** set `ENABLE_API_DOCS=true` in production; startup rejects it and
     `/api/docs` / `/api/docs/openapi.json` return 404.
   Run `cd backend && npm run preflight -- --on-chain` (or
   `node scripts/preflight.mjs --env-file <file> --deployments deployments/mainnet.json --require-network mainnet --profile testnet` for testnet) before starting.
3. **Start Container:**
   Verify container boots with PID 1 `tini` init process and logs contract configuration freshness confirmation.

### Phase 3: Deploy Production Frontend

1. Configure Vercel / Cloudflare Pages environment variables:
   - `VITE_NETWORK=mainnet`
   - `VITE_API_URL=https://api.yourdomain.com`
   - `VITE_ESCROW_CONTRACT_ID=$ESCROW_ID`
   - `VITE_DISPUTE_CONTRACT_ID=$DISPUTE_ID`
   - `VITE_REPUTATION_CONTRACT_ID=$REPUTATION_ID`
   - `VITE_USDC_CONTRACT_ID=CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`
2. Build and verify code-split chunks:
   ```bash
   npm run build
   ```
3. Deploy to production domain.

---

## 6. Automated Post-Deployment Smoke Testing

Run the environment-aware smoke suite against the live deployment. It is
non-destructive and report-only: it reads state, authenticates with an
ephemeral SEP-53 keypair, and validates build routes with nonexistent job ids
so no transaction is submitted or row mutated. Tokens, signatures, nonces,
secret keys and env-file values are never printed.

```bash
# Production profile: expects docs disabled (404), strict CORS, requires manifest/env
./scripts/smoke_test.sh --env production --url https://api.yourdomain.com \
  --cors https://app.yourdomain.com --manifest deployments/mainnet.json \
  --env-file backend/.env.production

# Local/staging profiles default to testing docs enabled.
./scripts/smoke_test.sh --env local --url http://localhost:3000
./scripts/smoke_test.sh --env staging --url https://api.staging.example \
  --cors https://app.staging.example --manifest deployments/testnet.json
```

Options: `--env local|staging|production`, `--url`, `--cors`, `--manifest`,
`--env-file`, `--expect-docs` / `--expect-no-docs`, `--on-chain` (read-only
Soroban getter simulation), `--require-evidence`, `--allow-degraded`,
`--skip-auth`, `--skip-contracts`, `--skip-builds`, `--timeout`.

The smoke test validates:
- `GET /health` and `GET /ready`: 200 `ok` with `db`, `indexer`, `rpc`; 503
  unhealthy/degraded and 200 degraded (stale indexer) fail unless explicitly
  diagnosed; indexer cursor freshness, replication and reconciliation
  diagnostics are surfaced. `--allow-degraded` only tolerates reconciliation
  degradation, never a stale indexer or 503.
- Docs exposure matches the environment: OpenAPI/Swagger 200 in local/staging,
  404 in production.
- Public marketplace endpoints: job tags, jobs listing, freelancers directory.
- Contract configuration: offline manifest verification and env preflight,
  `GET /api/disputes/economics` read, and optional on-chain pointer/config and
  SAC symbol/decimals getters.
- SEP-53 auth: challenge nonce (`Cache-Control: no-store`), signature exchange
  for a bearer token, `401` on `/api/users/me` without credentials and `200` with
  the bearer token, then report-only escrow/dispute build route validation
  (valid payload for a nonexistent job stops at `404`).
- Strict CORS allowlist (allowed and disallowed origins), `OPTIONS` preflight,
  Helmet `X-Content-Type-Options: nosniff`, and rate-limit headers.
- Exit criteria: `0` all required checks passed; `1` any required check failed
  (including stale indexer, 503 health, RPC failure, docs mismatch, auth
  failure, missing contract config or failed contract read); `2` usage/config
  error. Skips are reported separately. See `scripts/smoke_test.sh --help`.

---

## 7. Incident Response & Emergency Procedures

### 1. Contract Configuration Drift Alert
If the backend logs `[config] Critical contract configuration drift detected`:
1. Check whether governance rotated the arbitrator panel or dispute contract on-chain.
2. Update backend `ARBITRATOR_ADDRESSES` and `DISPUTE_CONTRACT_ID` in production environment settings.
3. Restart backend service instances to re-verify synchronization.

### 2. Soroban RPC Outage / Rate Limit
If primary RPC drops requests or lags:
1. Update `SOROBAN_RPC_URL` to failover provider (e.g. Blockdaemon, QuickNode).
2. The indexer will pick up from the last processed ledger recorded in `IndexerCursor`.

### 3. Compromised Arbitrator Key
If an arbitrator's private key is leaked:
1. Initiate emergency multisig transaction to invoke `dispute.remove_arbitrator(compromised)` (lower the threshold with `dispute.set_threshold` first if the panel would fall below it), then `dispute.add_arbitrator(replacement)`. Only the admin signs; the other arbitrators do not need to. `dispute.set_panel(new_arbitrators, new_threshold)` replaces the whole panel in one call.
2. Update `ARBITRATOR_ADDRESSES` on backend services.
3. Any open disputes will require approvals from the newly authorized panel.

### 4. Critical Contract Bug / Required Bytecode Upgrade
Escrow and Dispute expose an admin-only `set_code(new_wasm_hash)` that swaps the
contract bytecode in place. The contract address and all storage are preserved,
so active escrows and held funds are unaffected.
1. Pause the contract: `stellar contract invoke --id "$ESCROW_ID" --network mainnet -- pause`.
2. Build and install the fixed Wasm: `NEW_HASH=$(stellar contract install --wasm contracts/target/wasm32v1-none/release/escrow.wasm --network mainnet)`.
3. Invoke `set_code --new_wasm_hash "$NEW_HASH"` via the admin multisig (same for `dispute`).
4. Verify with a read call (e.g. `get`) and the `code_updated` event, then `unpause`.

---

## 8. Database Maintenance & Index Health Procedures

High write volume from the event indexer (ChainEvent, Notification, and WebhookDelivery rows) can lead to table and B-tree index fragmentation and bloat over time. Regular monitoring and routine maintenance prevent query performance degradation.

### 1. Automated Health Monitoring Endpoint
Authenticated indexer administrators can inspect live database cache hit ratios, unused indexes, and index sizes:
```bash
curl -H "Authorization: Bearer <ADMIN_JWT>" https://api.yourdomain.com/api/admin/db-health
```
The response reports:
- status: "healthy" or "degraded"
- cacheHitRatio: heap and index buffer cache hit percentages (target: > 99%)
- unusedIndexes: non-unique indexes with 0 scans since last statistics reset
- indexes: top indexes ordered by disk footprint

### 2. Manual Diagnostics via SQL Script
To execute a deep diagnostic scan directly on PostgreSQL:
```bash
psql "$DATABASE_URL" -f scripts/check_db_indexes.sql
```

### 3. Recommended Remediation & Routine Maintenance
- **Routine Vacuuming & Statistics Refresh:**
```sql
VACUUM (ANALYZE, VERBOSE) "ChainEvent";
VACUUM (ANALYZE, VERBOSE) "Notification";
VACUUM (ANALYZE, VERBOSE) "Job";
```
- **Zero-Downtime Index Rebuilding (Reindex Concurrently):**
```sql
REINDEX TABLE CONCURRENTLY "ChainEvent";
REINDEX TABLE CONCURRENTLY "Notification";
```
- **Pruning Unused Indexes:**
If an index continually shows zero scans across multiple weeks of production traffic and is not backing a unique or foreign key constraint, evaluate removing it to speed up write throughput.
