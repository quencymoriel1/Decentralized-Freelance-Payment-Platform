# Deployment

How to put the three pieces of this project on the internet:

| Piece | Where | Why |
|-------|-------|-----|
| Contracts | Stellar **testnet** | Unaudited; the only network this project is meant for |
| Frontend | Vercel (or any static host) | Static Vite build, no server needed |
| Backend | A container host (Railway / Render / Fly / a VPS) | Long-running event indexer + PostgreSQL |

The backend **cannot** run as a Vercel serverless function: `startIndexer()`
(`backend/src/server.ts`) keeps a polling loop alive for the life of the
process, and Prisma needs a persistent PostgreSQL connection. Vercel functions
are short-lived and recycled, so the indexer would silently stop syncing.

Everything below assumes testnet. There is no mainnet path — see
[`../README.md`](../README.md) and [`SECURITY.md`](../SECURITY.md).

## What is deployed today

| Piece | Where | Status |
|-------|-------|--------|
| Contracts | Stellar testnet | ✅ Live — ids in [`../deployments/testnet.json`](../deployments/testnet.json) |
| Frontend | Vercel project `stellar-freelance-frontend` | ✅ <https://stellar-freelance-frontend.vercel.app> — all `VITE_*` contract vars set for Production and Preview |
| Backend API | — | ❌ Not deployed yet: `VITE_API_URL` is unset, so the job list falls back to `http://localhost:3000` and will fail in the browser until the API exists |

Deployment protection (Vercel Authentication) is **off** for the frontend project so the
demo is reachable without a Vercel login. Note that the Vercel project is not connected
to GitHub — deployments are pushed with the CLI, so a `git push` does not redeploy it:

```bash
cd frontend && vercel deploy --prod
```

---

## 1. Contracts → testnet

```bash
rustup target add wasm32v1-none
stellar keys generate deployer --network testnet --fund

# Uses the pinned testnet network and canonical testnet assets (USDC default).
scripts/deploy_testnet.sh
```

This builds the Wasm, deploys escrow/dispute/reputation, initializes them
(`escrow.init(admin, dispute)`,
`dispute.init(admin, arbitrators=[admin], threshold=1)`,
`reputation.init(admin, escrow)`), configures and reads back on-chain state,
and atomically writes:

- `deployments/testnet.json` — the machine-readable schema-v2 record and
  deployment evidence (the source of truth): source commit/dirty state,
  toolchain and soroban-sdk version, wasm paths and SHA-256 hashes, deployed
  ids, deploy/init/configure transaction hashes and ledgers, full contract
  configuration, and canonical asset metadata.
- `frontend/.env` — the same ids as `VITE_*` vars (the previous file is backed up
  to `frontend/.env.bak`; set `KEEP_FRONTEND_ENV=1` to opt out)
- `backend/.env.contracts` — `ESCROW_/DISPUTE_/REPUTATION_CONTRACT_ID` (plus the
  canonical USDC/XLM ids, `DEFAULT_ASSET=USDC` and `ARBITRATOR_ADDRESSES`) for
  the API

The script refuses custom asset overrides unless `ALLOW_CUSTOM_ASSETS=1`; a
fresh testnet deploy therefore uses the canonical USDC SAC (and records the
canonical XLM SAC as the alternative). It also prints a **redeploy checklist**
and explorer links: the exact values to paste into the Render dashboard, because
[`../render.yaml`](../render.yaml) no longer hardcodes contract ids. Updating
only the frontend is what leaves the deployed backend indexing the superseded
contracts (issue #91) — see [Redeploying the contracts](#redeploying-the-contracts).

Verify the manifest and evidence offline before using the deployment:

```bash
node scripts/verify_deployment.mjs --manifest deployments/testnet.json
node scripts/verify_deployment.mjs \
  --manifest deployments/testnet.example.json --profile testnet --require-evidence
```

Verify with an end-to-end run before touching the frontend:

```bash
scripts/demo_testnet.sh
```

It should print `status: "Completed"`, milestones with matching
`released_amount`, a `Rated` event carrying `count`/`total_score`, and a
weighted `get_aggregate` result.

Also exercise the frozen-escrow path (steps 1–4 of [`DISPUTES.md`](./DISPUTES.md)).
This one asserts its outcome — the escrow ends `Completed`, the dispute
`Resolved` — so a regression in `open_dispute`/`raise`/`approve`/`arbitrate`
fails the run instead of only printing something different:

```bash
scripts/demo_dispute_testnet.sh
```

**Contract ids change on every deploy.** Whatever is in `deployments/testnet.json`
is the only correct set; the ids in `README.md` and `docs/TESTNET.md` are a
snapshot for readers and must be updated when you redeploy. The full procedure
for keeping the three consumers in sync is in
[Redeploying the contracts](#redeploying-the-contracts).

## 2. Frontend → Vercel

Point a Vercel project at this repository with **Root Directory = `frontend`**.
`frontend/vercel.json` sets the Vite preset, the `dist` output, and the rewrite
that lets React Router handle deep links (`/jobs/123` would otherwise 404).

Set these environment variables in the project (Production *and* Preview). Vite
inlines them at build time, so **changing any of them requires a redeploy**:

| Variable | Value |
|----------|-------|
| `VITE_NETWORK` | `testnet` |
| `VITE_ESCROW_CONTRACT_ID` | from `deployments/testnet.json` |
| `VITE_DISPUTE_CONTRACT_ID` | from `deployments/testnet.json` |
| `VITE_REPUTATION_CONTRACT_ID` | from `deployments/testnet.json` |
| `VITE_XLM_CONTRACT_ID` | canonical testnet XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` (optional; used for XLM profile) |
| `VITE_USDC_CONTRACT_ID` | canonical testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (default asset; an explicit empty string disables the asset instead of falling back) |
| `VITE_API_URL` | the backend origin from step 3, e.g. `https://api.example.com` |
| `VITE_READONLY_SOURCE` | optional — see *Read-only source* below; leave empty in the normal case |

Without `VITE_API_URL` the app falls back to `http://localhost:3000`
(`frontend/src/lib/api.ts`) and the job list will fail for every visitor.

### Read-only source (`VITE_READONLY_SOURCE`)

Escrow state and reputation are public contract views. The frontend reads them
from a **read-only source account** rather than from the visitor's wallet, so a
shared `/jobs/:id` or `/profile/:address` link renders before anyone connects
Freighter (issue #108). A read only *simulates* the call: the source never signs
and is never charged.

By default **no account is needed at all.** Soroban simulates the call without
requiring the source account to exist in the ledger, so
`frontend/src/lib/stellar.ts` builds the simulation from a built-in, secret-less
all-zero key and reads work with no wallet, no extension and no funded account.

Set `VITE_READONLY_SOURCE` to the public key of any **funded** account only if
the RPC provider you use rejects simulations from an unknown source. The frontend
then loads it with `getAccount` and uses its real sequence number. A throwaway
account is enough and no secret is needed anywhere, because the app never signs
with it:

```bash
stellar keys generate readonly --network testnet --fund
stellar keys address readonly   # put this G... value in VITE_READONLY_SOURCE
```

The same set (plus the optional `VITE_READONLY_SOURCE`) applies to the
**containerised** frontend. `frontend/Dockerfile` declares every one of these as
a build arg — `VITE_API_URL`, `VITE_USDC_CONTRACT_ID` and `VITE_XLM_CONTRACT_ID`
included — and `docker-compose.yml` forwards each from the shell with the
canonical testnet assets as defaults, so a container can be pointed at a
non-local API and offer USDC (default) and XLM:

```bash
VITE_API_URL=https://api.example.com docker compose up --build
```

Vite inlines these at build time, so changing one requires rebuilding the image
(`docker compose build frontend`), exactly as on Vercel.

## 3. Backend → container host

[`../render.yaml`](../render.yaml) is a Render Blueprint for this service. In the
Render dashboard: **New → Blueprint**, pick this repository, and Render creates
the `stellar-freelance-api` web service from `backend/Dockerfile`.

Then set the variables the Blueprint deliberately leaves manual:

- `DATABASE_URL` — the Tiger Cloud (or any managed) PostgreSQL connection string.
  `JWT_SECRET` is generated by Render.
- `ESCROW_CONTRACT_ID`, `DISPUTE_CONTRACT_ID`, `REPUTATION_CONTRACT_ID` and
  `ARBITRATOR_ADDRESSES` — the values `scripts/deploy_testnet.sh` printed. They
  are `sync: false` on purpose, so a committed file can never ship a stale id
  (see [Redeploying the contracts](#redeploying-the-contracts)). Everything else
  is pre-filled.

Once the API has an origin, set `VITE_API_URL` on the Vercel project to it and
redeploy the frontend (the value is inlined at build time), then set the
backend's `CORS_ORIGIN` to `https://stellar-freelance-frontend.vercel.app`.

### Render caveats

- **The free plan spins down when idle.** The indexer is in-process, so it pauses
  with the service. It resumes from the persisted `IndexerCursor` and catches up,
  but events raised while it was asleep are applied late rather than immediately.
- **`autoDeployTrigger` is `off`** so a `git push` does not ship to production without a
  green CI run. Deploy from the dashboard, or `render deploys create <service>`.
- **First request after a spin-down boots quickly** — database migrations are
  separated from web server container startup (issue #302). Migrations execute once during
  Render's `preDeployCommand` phase (or in a dedicated migration init container in docker compose)
  before web containers boot, preventing concurrency deadlocks during replica scaling.
- The Blueprint creates no database on purpose (the free Render Postgres tier
  expires). To use Render's Postgres instead, add a `databases:` block and point
  `DATABASE_URL` at it with `fromDatabase`.

Build is `backend/Dockerfile`; it executes `node dist/server.js`. Attach a PostgreSQL instance and set:

| Variable | Notes |
|----------|-------|
| `DATABASE_URL` | connection string for the managed Postgres |
| `DATABASE_POOL_SIZE` | optional Prisma connection pool limit (default `10`). Recommended setting: `num_physical_cores * 2 + 1` or sized to container memory/connections to prevent pool starvation (P2024 error) under high concurrency |
| `DATABASE_TIMEOUT_MS` | optional database query statement timeout and pool acquisition timeout in ms (default `10000`) |
| `REPLICA_URL` | optional PostgreSQL read replica connection string. When set, `/health` probes it with `pg_last_xact_replay_timestamp()` and reports lag metrics (issue #381). Unset leaves the health payload unchanged |
| `REPLICA_LAG_THRESHOLD_MS` | replication lag above this many milliseconds marks `/health` as `degraded` with HTTP 503 (default `30000`) |
| `JWT_SECRET` | **at least 32 characters** — the config schema exits the process otherwise. Production rejects placeholder/dev secrets |
| `NODE_ENV` | `production` |
| `STELLAR_NETWORK` | `testnet` |
| `SOROBAN_RPC_URL` | `https://soroban-testnet.stellar.org` |
| `ESCROW_CONTRACT_ID` / `DISPUTE_CONTRACT_ID` / `REPUTATION_CONTRACT_ID` | from `deployments/testnet.json`. `render.yaml` does **not** set these — put them in the dashboard. Without them the indexer logs "No contract IDs configured" and does nothing; when they no longer match the record the API logs `[config] Contract IDs do not match the latest deploy` |
| `USDC_CONTRACT_ID` | canonical testnet USDC SAC; committed in `render.yaml` (stable across contract deploys). Required when `DEFAULT_ASSET=USDC` |
| `XLM_CONTRACT_ID` | canonical testnet XLM SAC; committed in `render.yaml`. Required when `DEFAULT_ASSET=XLM` |
| `DEFAULT_ASSET` | asset used when a job creation request omits `asset` (`USDC` by default; `XLM` for an XLM-only local profile). Startup fails if the default asset has no contract id |
| `ARBITRATOR_ADDRESSES` | comma-separated panel addresses allowed to call `POST /api/disputes/:id/resolve`. Set it alongside the contract ids; empty **disables** the route (it fails closed) |
| `DEPLOYMENTS_FILE` | optional path to the deploy record for the startup freshness check; defaults to `deployments/testnet.json` |
| `CORS_ORIGIN` | explicit `https://` origin(s), e.g. `https://your-app.vercel.app`. Required in production: empty, `*`, `http://` or localhost stops the backend at startup |
| `METRICS_TOKEN` or `METRICS_USER` + `METRICS_PASSWORD` | **required in production** to protect `/metrics`; the endpoint fails closed (HTTP 401/503) if unset. Credentials are accepted **only** via the `Authorization` header (`Bearer <token>` or HTTP Basic) — query-string tokens such as `?token=` are rejected and never logged. Comparisons use constant-time digest checks. For local development only, set `METRICS_ALLOW_UNAUTHENTICATED=true` to explicitly opt in to an unauthenticated `/metrics`; this flag is ignored in production |
=======
| `FRONTEND_URL` | `https://` origin used in email links (no localhost in production) |
| `DEFAULT_ASSET` / asset ids | the default asset must have a valid `C...` contract id in every environment (production included); all configured contract IDs (contracts + assets) must be distinct valid strkeys. The API rejects creating a job with an unconfigured asset with HTTP 400 and the missing env key |
| `ALERT_WEBHOOK_URL` | optional `https://` webhook for indexer and SLO alerts |
| `WEBHOOK_ALLOW_HTTP` | development-only opt-in that permits plain `http://` webhook targets (default `false`; ignored in production) |
| `WEBHOOK_ALLOWED_HOSTS` | optional comma-separated allowlist of additional webhook hostnames; private/loopback/link-local/metadata targets remain blocked |
=======
| `INDEXER_POLL_INTERVAL_MS` | `5000` is fine; raise it to reduce RPC traffic |
| `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW_MS` | Per-IP budget for each wallet-auth route, counted separately (default `10` per `60000` ms). Raise it only if a shared NAT makes legitimate logins collide |
| `REDIS_URL` | Enables shared rate limits, one-time SSE stream tickets, and cross-replica message pub/sub. Recommended for any multi-replica deployment; without it fan-out and tickets are process-local |
| `SSE_TICKET_TTL_SECONDS` | Lifetime of a single-use stream ticket (default `60`). Tickets are bound to one job + wallet and consumed on first connection |
| `SSE_HEARTBEAT_INTERVAL_MS` | Keepalive comment interval on open SSE streams (default `15000`). Keeps proxies from timing out idle chats |
| `SSE_AUTH_REVALIDATION_INTERVAL_MS` | How often open streams re-check the session/JWT against revocation (default `30000`). Invalid sessions receive an `auth-error` event and are closed |
| `SSE_MAX_CONNECTIONS` / `SSE_MAX_CONNECTIONS_PER_USER` | Per-process stream caps (default `1000` total, `5` per wallet). Excess connections get HTTP 429 |

Run `cd backend && npm run preflight` before starting a deployment (add
`-- --on-chain` to verify contract pointers), and run
`node scripts/preflight.mjs --env-file backend/.env.contracts --deployments deployments/testnet.json --require-network testnet --profile testnet`
after a contract deploy (`--profile local` for a local/custom profile).
Production startup refuses stale contract IDs, on-chain drift, a default asset
without a contract id, mismatched SAC metadata, `ENABLE_API_DOCS=true`,
insecure URLs/secrets and unauthenticated metrics, printing every problem at
once. Backend startup also verifies on-chain contract configuration and asset
metadata (symbol/decimals) when Soroban RPC is reachable.

Any managed Postgres works. [Tiger Cloud](https://www.tigerdata.com/cloud) has a
free tier (two services, 750 MB each) and speaks plain PostgreSQL, so Prisma
needs no changes.

### Runtime users in the containers

Neither image runs as root (issue #112):

| Image | Runtime user | Notes |
|-------|--------------|-------|
| `backend/Dockerfile` | `node` (uid 1000, from `node:20-alpine`) | The process only reads the image (`dist`, `node_modules`, `prisma/`, `deployments/`) and writes to the database; `/tmp` and `/home/node` are the writable paths and are owned by `node`. Its build context is the repo root so `deployments/testnet.json` can be copied in (issue #91). Port 3000 (>1024) binds fine unprivileged. |
| `frontend/Dockerfile` | `nginx` (uid 101, from `nginxinc/nginx-unprivileged`) | Pid file and nginx temp paths live under `/tmp`. **Listens on 8080**, not 80 — a non-root process cannot bind a privileged port. |

Consequences for hosts:

- If you run the frontend container anywhere other than `docker-compose.yml`,
  map your host port to **8080** (`-p 8080:8080` or a proxy upstream of 8080).
- `docker compose exec backend id` / `docker compose exec frontend id` should
  report a non-root uid — use that as the smoke test after any Dockerfile change.
- Nothing in either container needs a writable image layer; if you add file
  logging or uploads, give the path an explicit owner (`COPY --chown=...`)
  rather than reverting to root.

### Metrics endpoint authentication (issue #490)

`GET /metrics` exposes internal route names, counters and potentially user/escrow
identifiers, so it is protected by `metricsAuth` (`backend/src/middleware/metricsAuth.ts`):

- **Fail closed.** When `METRICS_TOKEN` (or `METRICS_USER` + `METRICS_PASSWORD`) is
  unset, requests are denied (401/503) instead of being allowed through. Production
  startup config validation refuses to boot with unauthenticated metrics.
- **Header-only credentials.** Supply the token as `Authorization: Bearer <token>`
  or HTTP Basic credentials. Tokens in query strings (`?token=...`) are rejected
  outright so they cannot leak via access logs, proxies or referrers.
- **Constant-time comparison.** Credentials are compared as fixed-length digests
  using `crypto.timingSafeEqual`.
- **Local development opt-in.** Set `METRICS_ALLOW_UNAUTHENTICATED=true` to allow
  unauthenticated `/metrics` on a developer machine. The flag has no effect when
  `NODE_ENV=production`.

### Webhook delivery security policy (issue #492)

Webhook subscriptions (`POST /api/webhooks`) and the delivery worker
(`backend/src/lib/webhooks.ts`) enforce an SSRF-safe outbound policy:

- **HTTPS required.** Subscription URLs must use `https://`. Plain `http://` is
  rejected unless `WEBHOOK_ALLOW_HTTP=true` is set for local development.
- **No embedded credentials.** URLs containing `user:pass@` are rejected.
- **Private targets blocked.** After DNS resolution, every destination IP is
  checked and loopback (`127.0.0.0/8`, `::1`), RFC1918 (`10/8`, `172.16/12`,
  `192.168/16`), link-local/metadata (`169.254.0.0/16`, `fe80::/10`), multicast,
  reserved and internal-only hostnames (`localhost`, `*.internal`, etc.) are
  refused. Validation runs again at delivery time to defeat DNS rebinding.
- **Redirects are not followed automatically.** Redirect targets are re-validated
  against the same policy, or the delivery is failed.
- **Bounded outbound requests.** Deliveries use a request timeout and a maximum
  response body size so a slow or hostile endpoint cannot exhaust worker resources.
- **Deployment allowlist.** Use `WEBHOOK_ALLOWED_HOSTS` to restrict or extend the
  set of permitted webhook hostnames for a given deployment; private ranges stay
  blocked regardless.

### Health and sanity checks after deploying

`/health` and `/ready` run the same checks; `/health` is the
liveness/container probe and `/ready` is intended for orchestrator traffic
gating. Status semantics (always inspect the JSON body — a 200 can be degraded):

- **503 `unhealthy`** `{ status: "unhealthy", db, indexer, rpc, ... }` when
  PostgreSQL is unreachable or the in-process indexer loop is not running.
- **503 `degraded`** when Soroban RPC is unreachable, or when a configured read
  replica is disconnected / past `REPLICA_LAG_THRESHOLD_MS`.
- **200 `degraded`** `{ indexer: false, message: "Indexer has not advanced recently" }`
  when the indexer cursor is stale and has not advanced recently.
- **200 `degraded`** `{ indexer: true }` when the indexer loop is alive but
  reconciliation is degraded/stale/failed (diagnostic fields explain which).
- **200 `ok`** with `{ status: "ok", db: true, indexer: true, rpc: true }` when
  healthy (plus optional `replication` / `reconciliation` details).

Production has no Swagger/OpenAPI docs: `/api/docs` and
`/api/docs/openapi.json` return 404 (and `ENABLE_API_DOCS=true` is rejected at
startup). Staging/local expose them unless explicitly configured otherwise.
The smoke test below encodes that environment expectation.

#### After deploying, verify:

```bash
# Liveness – inspect status AND body
curl -fsS "$API_URL/health"
# {"status":"ok","db":true,"indexer":true,"rpc":true}

# Readiness – platform should use this to decide whether to route traffic
curl -fsS "$API_URL/ready"

# Full environment-aware smoke suite (health/readiness, docs expectation,
# public listings, manifest/env contract checks, economics read, SEP-53 auth,
# report-only build routes, CORS/security headers, exit criteria 0/1/2)
./scripts/smoke_test.sh --env production --url "$API_URL" \
  --cors https://your-app.vercel.app --manifest deployments/testnet.json
```

`smoke_test.sh` exits `0` only when all required checks pass (1 = failure,
2 = usage/config error); stale indexer, 503 health, RPC failure, docs mismatch,
auth failure, missing contract config or failed contract read fail the run.
Pass `--on-chain` to also simulate read-only Soroban getters over RPC and
`--require-evidence` to require complete deployment evidence. It never prints
tokens, signatures, nonces, secret keys or env-file values. See the script's
`--help` for profile defaults and all options.

Then indexer progress — the cursor should be advancing past 0:

```sql
SELECT "lastLedger", "updatedAt" FROM "IndexerCursor";
```

Events the indexer could not apply are recorded rather than dropped. Check this
table after a redeploy that changed event payloads:

```sql
SELECT * FROM "IndexerDeadLetter" ORDER BY "lastSeenAt" DESC LIMIT 20;
```

Each row is state that is missing from the database; fix the handler, replay the
event, then delete the row.

## Redeploying the contracts

Contract ids change on **every** `scripts/deploy_testnet.sh` run, and the same
three ids are consumed from four places. Updating only some of them is the
failure this section exists to prevent (issue #91): the frontend points at the
new contracts while the deployed backend still filters Soroban RPC for the old
ones, so the indexer applies nothing while every health check stays green.

| Consumer | Updated by | Verify |
|----------|-----------|--------|
| `deployments/testnet.json` | the script (committed) | the source of truth |
| `frontend/.env` | the script (`VITE_*`) | baked in at build time — redeploy Vercel |
| `backend/.env.contracts` | the script (`ESCROW_*` etc.) | for a local / VPS checkout |
| Render dashboard env | **you** — the script prints the values | set them, then redeploy the service |

`render.yaml` deliberately no longer carries the ids, so a `git push` cannot
ship a stale one — the dashboard value is the only copy Render uses.

One procedure:

1. Run `scripts/deploy_testnet.sh`. It writes `deployments/testnet.json`,
   `frontend/.env` and `backend/.env.contracts`, and prints the exact values to
   set in the Render dashboard.
2. Commit `deployments/testnet.json` (the record).
3. Set the printed values in the Render dashboard and redeploy the backend, and
   rebuild/redeploy the frontend so the new `VITE_*` ids are inlined.
4. Restart the backend and confirm it does **not** log
   `[config] Contract IDs do not match the latest deploy`.

The API reads `deployments/testnet.json` at startup (the container carries the
committed copy; override the path with `DEPLOYMENTS_FILE`) and compares it with
`ESCROW_CONTRACT_ID` / `DISPUTE_CONTRACT_ID` / `REPUTATION_CONTRACT_ID`. A
non-empty but stale id used to index the wrong contracts silently; now it is a
loud warning. A missing record is not fatal — the API stays quiet — but it also
cannot check, so keep the file committed.

### Verifying the ids match after a redeploy

`deployments/testnet.json` is the source of truth; every other copy must equal
it.

```bash
# 1. The deployed ids (source of truth)
jq -r '.escrow_contract_id, .dispute_contract_id, .reputation_contract_id' \
  deployments/testnet.json

# 2. What the frontend build inlines
cat frontend/.env

# 3. What the API warns about, from its logs
#    (Render dashboard → stellar-freelance-api → Logs)
#    Look for: [config] Contract IDs do not match the latest deploy
```

Compare the three lists. If the warning appears, the backend is still following
the previous contracts: update the four dashboard variables from the script's
checklist, redeploy, and confirm the line is gone.

## 4. Order of operations

1. Deploy contracts (step 1) and run the demo.
2. Deploy the backend (step 3) with the new contract ids in its env, then check
   its logs for the stale-id warning (see
   [Redeploying the contracts](#redeploying-the-contracts)).
3. Deploy the frontend (step 2) with `VITE_API_URL` pointing at the backend.
4. Add `CORS_ORIGIN` = the frontend origin to the backend and restart it.
5. Smoke-test in the browser with Freighter or LOBSTR set to **Testnet**: pick
   the wallet, connect, post a job, fund it, release a milestone.

Contract ids and `VITE_*` values are baked in at build time, so if you redeploy
the contracts you must restart the backend and rebuild the frontend.

### Contract ids in the compose stack

`docker-compose.yml` passes the indexer's contract ids to the backend service:
`ESCROW_CONTRACT_ID`, `DISPUTE_CONTRACT_ID`, `REPUTATION_CONTRACT_ID`, and the
`XLM_CONTRACT_ID` / `USDC_CONTRACT_ID` SACs. Each has a default read from the
deployment committed in [`deployments/testnet.json`](../deployments/testnet.json),
so `docker compose up --build` indexes testnet without any extra configuration.

To point the stack at another deployment — after redeploying the contracts, or at
a fresh testnet deploy — export the ids before starting it (a root `.env` file
works too):

```bash
ESCROW_CONTRACT_ID=$(jq -r .escrow_contract_id deployments/testnet.json) \
DISPUTE_CONTRACT_ID=$(jq -r .dispute_contract_id deployments/testnet.json) \
REPUTATION_CONTRACT_ID=$(jq -r .reputation_contract_id deployments/testnet.json) \
  docker compose up --build
```

The backend reads them at start-up, so changing one needs a restart
(`docker compose up -d backend`), not a rebuild. Check that the indexer picked
them up with `docker compose logs backend | grep -i indexer`; without them it
logs `No contract IDs configured` and does nothing. These are the same variables
the Render deployment sets in its dashboard — `render.yaml` deliberately leaves
them manual so a committed file cannot ship a stale id.

### Containerised API routing & reverse proxy

The containerised frontend image uses nginx as a reverse proxy for `/api/` traffic (`frontend/nginx.conf`):
- When built via `docker-compose.yml`, `VITE_API_URL` defaults to an empty string (`""`), configuring the application in `frontend/src/lib/api.ts` to make relative requests (`/api/...`).
- In the browser, API calls made to `/api/*` on port 5173 hit nginx on container port 8080, which reverse-proxies them directly to `http://backend:3000`.
- In local development (`npm run dev`), Vite's dev server proxy similarly forwards `/api` to `http://localhost:3000`.
- For external or custom deployments where the frontend and backend are hosted on separate domains, `VITE_API_URL` can be set to an absolute backend URL at build time. The message stream URL is built from this origin rather than a hard-coded relative path.

### Real-time messages (SSE) behind a proxy (issue #510)

The chat stream is `GET /api/messages/:jobId/stream`. Browsers obtain a short-lived one-time ticket from `POST /api/messages/:jobId/stream-ticket` (Bearer auth) and connect with `?ticket=...`; long-lived JWTs are never placed in URLs, and request logs redact `token`/`ticket` query parameters.

- `frontend/nginx.conf` has a dedicated regex location for `/api/messages/<id>/stream` that disables `proxy_buffering`/`proxy_cache`, uses HTTP/1.1 with an empty `Connection` header, and raises read/send timeouts to one hour. It intentionally sets no `add_header`, so the server-level CSP and security headers stay inherited.
- Any external reverse proxy (ALB, Cloudflare, ingress-nginx) in front of the backend should also disable response buffering, allow long-lived responses, and forward query strings unchanged.
- The backend emits `: heartbeat` comments every `SSE_HEARTBEAT_INTERVAL_MS` and revalidates the session every `SSE_AUTH_REVALIDATION_INTERVAL_MS`. On revocation it writes an `event: auth-error` frame and closes the stream.
- Multi-replica deployments should set `REDIS_URL`: new messages are published on `dfp:messages:events` and consumed by every replica (with instance-origin dedupe), and stream tickets are stored/consumed atomically in Redis so a ticket issued by one replica works on another.
- The frontend reconnects with exponential backoff (1s → 30s) and a fresh ticket on each attempt. The 5-second polling loop remains active as a fallback if EventSource is unavailable or connections keep failing.

---

## 5. Database Maintenance, Retention & Soft Archiving

Operational tables grow continuously. Two scheduled jobs keep them bounded
without sacrificing audit data or reputation history:

- **Retention cleanup** removes expired credentials and old webhook deliveries.
- **Soft archival** marks old completed/refunded jobs as archived and stores a
  PII-minimized snapshot. It never hard-deletes the live job graph.

### Retention Cleanup (issues #239, #554)

`backend/src/lib/cleanup.ts` runs on the leader replica (guarded by the
`IndexerLease` lease with contract id `cleanup`) and deletes rows in bounded
primary-key batches:

| Table | Deleted when | Notes |
|---|---|---|
| `AuthNonce` | `expiresAt < now` | 60-second nonces that were never used |
| `UserSession` | `expiresAt < now` | sessions that were never logged out |
| `EmailVerificationToken` | `expiresAt < now` | expired verification secrets |
| `WebhookDelivery` (`SUCCESS`) | `updatedAt` older than success retention | safe completed deliveries |
| `WebhookDelivery` (`DEAD_LETTER`) | `updatedAt` older than dead-letter retention | terminal failures |

`PENDING_RETRY` deliveries are **never** deleted by cleanup, so the retry worker
cannot lose a delivery that may still be replayed. Deleted row counts are
logged and exported as `freelance_cleanup_deleted_rows_total{target=...}`.

Configuration (see `backend/.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `CLEANUP_INTERVAL_MS` | `900000` (15 min) | Sweep interval. `0` disables the scheduled job. |
| `CLEANUP_BATCH_SIZE` | `500` | Rows selected/deleted per batch. |
| `WEBHOOK_DELIVERY_SUCCESS_RETENTION_DAYS` | `30` | Retention for `SUCCESS` deliveries. |
| `WEBHOOK_DELIVERY_DEAD_LETTER_RETENTION_DAYS` | `90` | Retention for `DEAD_LETTER` deliveries. |

### Soft Archiving & Restore (issues #272, #553)

Completed and refunded jobs older than `ARCHIVE_RETENTION_DAYS` (default 365)
are **soft-archived**:

1. `Job.archivedAt` is set, hiding the job from active listings while keeping it
   readable by id.
2. An `ArchivedJob` row is upserted with an auditable JSON snapshot
   (`archiveData`, schema version 2) and PII minimization: message bodies,
   proposal cover letters, rating comments and private attachment URLs are
   redacted, while financial, status, rating scores and chain-event data stay.
3. No relational rows are deleted. `Rating` rows remain in place, so
   reputation aggregates and history never drift.
4. Rating, milestone, deliverable, message, proposal, dispute, saved-job and
   notification rows stay linked to the live job and become fully visible again
   on restore.

Each job is claimed and archived in one retryable transaction
(`where: { id, archivedAt: null }`), so concurrent workers cannot duplicate an
archive and already-archived jobs are skipped idempotently. Errors are recorded
per job without stopping the rest of the batch.

**Restore** clears `Job.archivedAt` and removes the `ArchivedJob` row in one
transaction. The live graph and ratings were never removed, so the round-trip is
complete.

**Admin API** (requires `requireAuth` plus an address in
`INDEXER_ADMIN_ADDRESSES`):

- `GET /api/admin/archive?limit=&offset=&status=&clientId=&freelancerId=` — list archived jobs
- `GET /api/admin/archive/:id` — read one archive snapshot
- `POST /api/admin/archive/:id/restore` — restore a job (clears `archivedAt`)
- `POST /api/admin/archive/run` — bounded archive pass (`dryRun: true` supported)

**Scheduler configuration** (`backend/.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `ARCHIVE_INTERVAL_MS` | `0` | Sweep interval. `0` disables the scheduled worker (CLI/API still work). |
| `ARCHIVE_RETENTION_DAYS` | `365` | Minimum age (`updatedAt`) before a terminal job is eligible. |
| `ARCHIVE_BATCH_SIZE` | `50` | Jobs processed per batch (max 100 batches per run). |
| `ARCHIVE_DRY_RUN` | `false` | Log eligibility without writing when `true`. |
| `ARCHIVE_ENCRYPTION_KEY` | unset | Required for encrypted disk exports (32 bytes as 64 hex chars, base64, or 32 UTF-8 chars). |

The scheduled worker runs under an `IndexerLease` (contract id `archive`) so
only one replica archives at a time, and never overlaps itself.

### Archival CLI Script (`scripts/archive_historical_jobs.ts`)

```bash
# Preview eligible jobs older than 365 days without database writes
npx --prefix backend tsx ../scripts/archive_historical_jobs.ts --dry-run

# Soft-archive completed/refunded jobs older than 180 days in batches of 100
npx --prefix backend tsx ../scripts/archive_historical_jobs.ts \
  --retention-days 180 \
  --batch-size 100

# Encrypted export to disk (AES-256-GCM, async write, file mode 0600, dir 0700)
ARCHIVE_ENCRYPTION_KEY=<32-byte-key> \
  npx --prefix backend tsx ../scripts/archive_historical_jobs.ts \
  --export-dir ./archives/2026

# Operator read / restore / list / export
npx --prefix backend tsx ../scripts/archive_historical_jobs.ts --list
npx --prefix backend tsx ../scripts/archive_historical_jobs.ts --show <jobId>
npx --prefix backend tsx ../scripts/archive_historical_jobs.ts --restore <jobId>
npx --prefix backend tsx ../scripts/archive_historical_jobs.ts --export <jobId> --export-dir ./archives/2026
```

Plaintext disk snapshots are not supported. Disk exports are encrypted with
AES-256-GCM and written asynchronously with owner-only permissions; the
encryption key must be supplied via `ARCHIVE_ENCRYPTION_KEY` and never
committed. Archived jobs remain readable through the admin API and CLI even if
no local export is written.

### High-Volume Partitioning Strategy (`ChainEvent` & `Message`)

For large enterprise deployments processing millions of events per month, operational tables with monotonic chronological keys (`ChainEvent` by `ledger`/`createdAt` and `Message` by `createdAt`) should be partitioned using native PostgreSQL declarative range partitioning:

```sql
-- Example monthly partitioning strategy for ChainEvent
CREATE TABLE "ChainEvent_Partitioned" (
    "id" TEXT NOT NULL,
    "escrowId" BIGINT NOT NULL,
    "action" TEXT NOT NULL,
    "amount" DECIMAL(36, 18),
    "txHash" TEXT,
    "ledger" INT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ChainEvent_pkey" PRIMARY KEY ("id", "createdAt")
) PARTITION BY RANGE ("createdAt");

-- Monthly partition instances
CREATE TABLE "ChainEvent_2026_01" PARTITION OF "ChainEvent_Partitioned"
    FOR VALUES FROM ('2026-01-01 00:00:00') TO ('2026-02-01 00:00:00');
```

Partition pruning allows operational queries to scan only active monthly partitions, while old partitions can be detached and archived into cold object storage (S3/GCS) without locking the active table.

