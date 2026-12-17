<p align="center">
  <img src="./frontend/public/logo.svg" width="96" height="96" alt="Stellar Freelance Platform Logo" />
</p>

<h1 align="center">Stellar Freelance Payment Platform</h1>

[![codecov](https://codecov.io/gh/vatal-system/Decentralized-Freelance-Payment-Platform/branch/main/graph/badge.svg)](https://codecov.io/gh/vatal-system/Decentralized-Freelance-Payment-Platform)

A decentralized freelance payment platform built on Stellar. Enables secure, fast, transparent, and low-cost transactions between freelancers and clients — no intermediaries, no borders.

> **Testnet only.** The contracts are unaudited. Do not deploy them to mainnet or move real funds.

**Live:** frontend at <https://stellar-freelance-frontend.vercel.app> · contracts on Stellar testnet · backend API not deployed yet (see [Deployment](#deployment)).

---

## Contents

- [Live deployments](#live-deployments)
- [Why Stellar?](#why-stellar)
- [How it works](#how-it-works)
- [Project status](#project-status)
- [Architecture](#architecture)
- [Contract reference](#contract-reference)
- [Backend API](#backend-api)
- [Frontend](#frontend)
- [Stack](#stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Testing](#testing)
- [Deployment](#deployment)
- [Documentation](#documentation)
- [Security and limitations](#security-and-limitations)
- [Inspiration](#inspiration)
- [License](#license)

## Live deployments

| Piece | Where | Status |
|-------|-------|--------|
| Frontend | Vercel project `stellar-freelance-frontend` — <https://stellar-freelance-frontend.vercel.app> | ✅ Live, built with the contract ids below |
| Contracts | Stellar **testnet** (`Test SDF Network ; September 2015`) | ✅ Deployed and initialized |
| Backend API | Render (config committed, service not created yet) | ❌ Not deployed — job list needs `VITE_API_URL` |

The deployed frontend has all `VITE_*` contract variables set for Production and Preview, and deployment protection is off so the demo is reachable without a Vercel login. It is **not** connected to GitHub, so `git push` does not redeploy it:

```bash
cd frontend && vercel deploy --prod
```

## Why Stellar?

- **~5 second finality** — payments confirm faster than a bank transfer clears
- **~$0.00001 per transaction** — fees are negligible even for small milestone payments
- **USDC on Stellar** — stablecoin payments via Circle's SAC-wrapped USDC, eliminating crypto volatility for both parties
- **Soroban smart contracts** — Rust/Wasm contracts with a rich SDK and local testing environment

## How it works

1. **Client posts a job** — defines milestones (amount + deadline each) and funds the escrow contract.
2. **Freelancer delivers work** — the client releases each milestone, fully or in part, as deliverables are approved.
3. **Dispute resolution** — either party can freeze the escrow and raise a dispute; an M-of-N arbitrator panel distributes funds. If the panel stalls, a configurable timelock (7 days by default) unlocks an escape hatch — but only the client can use it.
4. **Reputation** — both parties rate each other on-chain after completion; scores are permanent, verifiable, and weighted by job size.

## Project status

Honest snapshot of what works today (see [`docs/TESTNET.md`](./docs/TESTNET.md) for live ids):

| Area | Status |
|------|--------|
| `escrow` contract | ✅ Complete — milestones (editable before funding, partial releases), expiry refunds, validated inputs, TTL, events |
| `dispute` contract | ✅ Complete — verified raise, M-of-N arbitrator panel, resolution that calls back into escrow, dispute timelock |
| `reputation` contract | ✅ Complete — escrow-verified 1–5 ratings, amount-weighted aggregates, per-escrow anti-spam (`docs/REPUTATION.md`) |
| Contract tests | ✅ 206 tests: 203 unit tests (escrow 124, dispute 53, reputation 26) covering every state transition and failure path, plus 3 end-to-end tests in `contracts/dispute/tests/full_flow.rs` that drive escrow + dispute + reputation together |
| Backend tests | ✅ 910 tests |
| Frontend tests | ✅ 662 tests (Vitest + Testing Library) — pages, components and lib helpers |
| Testnet deployment | ✅ Deployed and initialized (ids in [`deployments/testnet.json`](./deployments/testnet.json)) |
| Frontend | 🟡 Functional MVP — connect Freighter or LOBSTR, create/fund a job, release milestones, view status, open a dispute, rate the counterparty, read reputation, browse a profile's job history and ratings, export an escrow receipt |
| Backend API | ✅ Routes + auth implemented; contract-event indexer syncs DB state from Soroban RPC, with a dead-letter table for events it cannot apply |
| Job discovery / filtering | ✅ Dashboard lists jobs with status + skill-tag filters and pagination (from the backend API) |
| Multi-arbitrator / timelocked disputes | ✅ Panel with a timelock escape hatch from `Disputed` (see [`docs/DISPUTES.md`](./docs/DISPUTES.md)) |
| Dispute resolution authorization | ✅ `POST /api/disputes/:id/resolve` requires membership in the on-chain arbitrator panel (read from the dispute contract; `ARBITRATOR_ADDRESSES` is only the fallback), and fails closed when the panel is empty |
| Assets | ✅ Explicit asset config (`docs/ASSETS.md`): canonical testnet USDC SAC is the default, canonical XLM SAC is the alternative; custom SACs are supported explicitly |
| Wallet auth | ✅ SEP-53 message signing verified server-side, with single-use nonces persisted in PostgreSQL |
| USDC configuration | ✅ Canonical testnet USDC SAC is configured by default in the manifest, backend, frontend and demo; startup/config validation fails fast when the default asset has no contract |
| Security audit | ❌ Not audited |

Scoped work is tracked in the [issue tracker](https://github.com/vatal-system/Decentralized-Freelance-Payment-Platform/issues); design notes for issues #2-#18 live in [`docs/wave-issues/`](./docs/wave-issues/).

## Architecture

Three Soroban contracts work together; the escrow contract holds the funds and is the only contract that can move them.

```
Client ── create / fund / release_milestone / release_partial / reclaim_* ──► EscrowContract
                                                                                 │  ▲
                                          arbitrate() ── resolve() ──┘  │ (dispute contract only)
DisputeContract ◄── Arbitrator                                        │
   raise(escrow_id, escrow_contract, raised_by, reason)               │
   (verifies escrow is Disputed; caller must be a party)              │
Client / Freelancer ── submit(rater, ratee, escrow_id, score) ──► ReputationContract
                      (verifies the job Completed + participants)
```

- **escrow** enforces the state machine `Created → Active → Completed`, with
  `Disputed → Completed` (via arbitration), `Active → Refunded` (expiry, or the
  last outstanding milestone reclaimed after its own deadline) and
  `Created → Cancelled` (the client closes an unfunded job).
- **dispute** can only change escrow funds through `escrow.resolve`, which
  independently checks that the shares sum to the funds held.
- **reputation** refuses any rating unless escrow reports the job `Completed`
  and the rater/ratee are the two participants.
- **backend** never holds funds or keys. It builds unsigned transactions for the
  frontend to sign, and mirrors on-chain state into PostgreSQL by indexing events.

The shared `interface` crate holds the types both contracts and clients agree on
(`Milestone`, `EscrowData`, `EscrowError`), so encodings cannot drift apart.
The events each contract emits are catalogued in [`docs/EVENTS.md`](./docs/EVENTS.md).
For the full design — each contract's responsibilities, the complete escrow
state machine, cross-contract calls, and the backend's role — see
[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md).

## Contract reference

### `escrow`

| Function | Purpose |
|----------|---------|
| `init(admin, dispute_contract)` | One-shot setup; records the only contract allowed to call `resolve` (must be a contract address — not the zero address, the admin, or the escrow itself) |
| `set_dispute_contract(dispute_contract)` | Admin-only; step 1 of a timelocked rotation — proposes a new dispute contract (takes effect after 2 days) |
| `apply_dispute_contract()` | Admin-only; step 2 — applies the pending dispute contract once the timelock has elapsed |
| `cancel_dispute_contract_change()` | Admin-only; cancels a pending dispute-contract rotation |
| `pending_dispute_contract()` | View: the pending dispute contract and its `effective_at`, if any |
| `set_dispute_timeout(timeout_seconds)` | Admin-only; configures the positive timeout for future disputes (default: 7 days) |
| `set_dispute_bond(bond_amount)` | Admin-only; sets the refundable dispute bond in token base units (0 disables; default 0) |
| `set_max_active_disputes(limit)` | Admin-only; sets the per-address concurrent open-dispute limit (0 disables; default 5) |
| `forfeit_dispute_bond(escrow_id, recipient)` | Admin-only; forfeits a `Disputed` escrow's refundable bond to `recipient` for a frivolous dispute |
| `create(client, freelancer, token, milestones, expiry)` | Creates an unfunded escrow and returns its id |
| `update_milestones(escrow_id, milestones)` | Client-only milestone editing, before funding |
| `cancel(escrow_id)` | Client-only; closes an unfunded `Created` escrow, which becomes `Cancelled` |
| `fund(escrow_id)` | Client-only; moves the asset into escrow before expiry and activates the job |
| `release_milestone(escrow_id, milestone_index)` | Releases a whole milestone to the freelancer |
| `release_partial(escrow_id, milestone_index, amount)` | Releases part of a milestone; tracks `released_amount` |
| `open_dispute(escrow_id, initiator)` | Either participant freezes the escrow, enforcing the active-dispute limit and collecting the refundable bond |
| `reclaim_after_dispute_timeout(escrow_id)` | Client-only escape hatch once the configured dispute timelock passes |
| `reclaim_milestone(escrow_id, milestone_index)` | Client-only; refunds one overdue milestone's unreleased remainder once that milestone's own `deadline` passes, without waiting for the escrow expiry. Earlier partial releases are not clawed back |
| `resolve(escrow_id, client_share, freelancer_share)` | Dispute-contract-only; splits the funds and returns the recorded dispute bond |
| `reclaim_expired(escrow_id)` | Client-only refund of the unreleased remainder after expiry; earlier partial releases are not clawed back |
| `get(escrow_id)` / `dispute_deadline(escrow_id)` / `dispute_contract()` / `dispute_timeout_seconds()` / `dispute_bond()` / `max_active_disputes()` / `active_dispute_count(address)` / `get_dispute_bond(escrow_id)` | Read-only views |

### `dispute`

| Function | Purpose |
|----------|---------|
| `init(arbitrators, threshold)` | One-shot setup; validates a non-empty panel of unique addresses and `1 <= threshold <= len` |
| `raise(escrow_id, escrow_contract, raised_by, reason)` | Records the dispute and returns its id; cross-checks that the escrow is `Disputed` and `raised_by` is a party |
| `approve(dispute_id, arbitrator, client_share, freelancer_share)` | Panel-only vote on a split; rejects negative shares only — the sum must equal the funds held, enforced later by `escrow.resolve` |
| `arbitrate(dispute_id, client_share, freelancer_share)` | Executes the split once approvals *for that exact split* reach the threshold; cross-calls `escrow.resolve` |
| `set_threshold(threshold)` / `set_panel(arbitrators, threshold)` / `add_arbitrator(arbitrator)` / `remove_arbitrator(arbitrator)` | Admin-only panel management; `set_panel` and `remove_arbitrator` bump `panel_version()` |
| `get(dispute_id)` / `dispute_for(escrow_contract, escrow_id)` / `arbitrators()` / `threshold()` / `panel_version()` | Read-only views |

### `reputation`

| Function | Purpose |
|----------|---------|
| `init(admin, escrow_contract)` | One-shot setup |
| `set_escrow_contract(escrow_contract)` | Admin-only, for rotating the trusted escrow contract |
| `submit(rater, ratee, escrow_id, score)` | 1–5 rating for a `Completed` job, one per pair per job |
| `get_aggregate(address)` | Amount-weighted `{ total_score, weight, count }` |
| `get_rating(rater, escrow_id)` | A single rating |

These tables are a summary; **the code is canonical** — `contracts/*/src/lib.rs`
is the source of truth, and this table set and the one in
[`CONTRIBUTING.md`](./CONTRIBUTING.md) must both match it. If a table and the
code ever disagree, trust the code and fix the table: the PR checklist
(`.github/pull_request_template.md`) asks every PR to re-verify both copies.

Full signatures and error codes are in
[`CONTRIBUTING.md`](./CONTRIBUTING.md).

## Backend API

Express + Prisma + PostgreSQL. Every `POST`/`PUT` below except `/api/users/auth`
requires `Authorization: Bearer <jwt>`; mutating routes that touch the chain
return an **unsigned XDR** for the client to sign, and never a key.

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| `GET` | `/health` | — | Liveness/readiness dependency probe (db, indexer, rpc, optional replication/reconciliation); inspect status/body, not only HTTP 200 |
| `GET` | `/api/users/challenge` | — | Issue a single-use nonce for SEP-53 signing |
| `POST` | `/api/users/auth` | — | Verify the signed message, return a JWT |
| `GET` | `/api/users/:address` | — | Public profile |
| `GET` | `/api/users/:address/transactions?page=1&limit=20` | — | Paginated indexed on-chain history for the address's escrows, with explorer links and totals |
| `GET` | `/api/users/:address/reminders` | — | Milestone deadlines that are overdue or due soon (`?withinHours=`) |
| `PUT` | `/api/users/me` | ✅ | Update your own profile |
| `GET` | `/api/jobs` | — | List jobs with status + `tag` filters and pagination. Returns `{ data, pagination: { total, page, limit, totalPages, hasMore } }` |
| `GET` | `/api/jobs/tags` | — | The curated skill-tag taxonomy |
| `GET` | `/api/jobs/saved` | ✅ | The caller's bookmarked jobs, newest first |
| `POST` | `/api/jobs/:id/save` | ✅ | Bookmark a job (idempotent) |
| `DELETE` | `/api/jobs/:id/save` | ✅ | Remove a bookmark |
| `POST` | `/api/jobs` | ✅ | Create the off-chain job record |
| `GET` | `/api/jobs/:id` | — | Job detail with milestones |
| `POST` | `/api/jobs/:id/cancel` | ✅ | Withdraw an unfunded `CREATED` job (client only) |
| `PUT` | `/api/jobs/:id/assign` | ✅ | Assign a freelancer |
| `POST` | `/api/escrow/build/create` | ✅ | Build `escrow.create` |
| `POST` | `/api/escrow/build/fund` | ✅ | Build `escrow.fund` |
| `POST` | `/api/escrow/build/cancel` | ✅ | Build `escrow.cancel` (client, closes an unfunded escrow) |
| `POST` | `/api/escrow/build/release` | ✅ | Build `escrow.release_milestone` |
| `POST` | `/api/escrow/build/reclaim` | ✅ | Build `escrow.reclaim_expired` |
| `POST` | `/api/escrow/build/reclaim-dispute` | ✅ | Build `escrow.reclaim_after_dispute_timeout` (client, after the configured dispute timelock) |
| `POST` | `/api/escrow/build/reclaim-milestone` | ✅ | Build `escrow.reclaim_milestone` (client, once that milestone's deadline has passed) |
| `POST` | `/api/escrow/build/update-milestones` | ✅ | Build `escrow.update_milestones` (client, before funding) |
| `PUT` | `/api/escrow/:escrowId/milestones` | ✅ | Record a confirmed milestone edit |
| `GET` | `/api/escrow/:escrowId/receipt` | — | Printable receipt: job, milestones, releases, transaction links |
| `POST` | `/api/escrow/sync/:jobId` | ✅ | Link an escrow id to a job |
| `POST` | `/api/disputes` | ✅ | Build `escrow.open_dispute` and record the dispute |
| `GET` | `/api/disputes/economics` | — | On-chain dispute bond amount and per-address active-dispute limit (`502` on RPC failure) |
| `GET` | `/api/disputes/:id` | — | Dispute detail |
| `GET` | `/api/disputes/:id/approvals` | — | Persisted panel approvals with panel version, split, ledger/tx identity, and live panel configuration (`502` on RPC failure) |
| `GET` | `/api/disputes/:id/evidence?limit=&cursor=` | ✅ parties/panel | Cursor-paginated evidence metadata with quotas and usage; inline payloads stripped |
| `GET` | `/api/disputes/:id/evidence/:evidenceId/content` | ✅ parties/panel | Raw bytes of one inline evidence attachment |
| `POST` | `/api/disputes/:id/evidence` | ✅ parties | Add a note and/or attachment while the dispute is `RAISED`, enforcing per-dispute quotas |
| `POST` | `/api/disputes/:id/resolve` | ✅ + arbitrator | Build `dispute.arbitrate` |
| `POST` | `/api/reputation` | ✅ | Build `reputation.submit` |
| `GET` | `/api/reputation/:address` | — | Weighted aggregate reputation, mirroring `reputation.get_aggregate` |
| `GET` | `/api/reputation/:address/ratings` | — | Individual ratings received (score, job, date) |

### Skills and categories

Jobs carry curated skill tags (issue #70). `backend/src/lib/tags.ts` holds the
canonical taxonomy — 16 slugs grouped across Development, Blockchain, Data,
Design, Content, Media and Business — and `createJobSchema` rejects anything
outside it, de-duplicates, and caps a job at 8 tags. `GET /api/jobs/tags`
serves the list, and `GET /api/jobs?tag=<slug>` filters with an indexed
containment query. The frontend keeps a mirror of the same list in
`frontend/src/lib/tags.ts` so the picker renders without a round-trip; the
backend copy is canonical, and `backend/src/__tests__/tags.test.ts` fails if the
two ever drift apart.

Rate limiting is 100 requests/minute per IP, and every request is logged as one
structured JSON line (method, path, status, duration) unless `NODE_ENV=test`.
The wallet-auth endpoints get a tighter, dedicated budget on top of that:
`GET /api/users/challenge` and `POST /api/users/auth` are each limited to
`AUTH_RATE_LIMIT_MAX` requests per IP per `AUTH_RATE_LIMIT_WINDOW_MS` (10 per
minute by default), with separate counters so one cannot lock out the other.
Exceeding it answers `429` with `{ "error": "Too many authentication attempts. Try again later." }`.
The **event indexer** runs in-process, polling Soroban RPC for the configured
contracts and applying events to the database. Failures are recorded in
`IndexerDeadLetter` rather than dropped, and the cursor is persisted so restarts
resume where they left off. `SIGTERM`/`SIGINT` stop the indexer, drain in-flight
requests, and disconnect Prisma before the process exits, so a deploy neither
cuts a response nor leaves the interval and connection dangling.

### OpenAPI spec

The routes are also described in OpenAPI 3.0, generated from the same Zod
schemas `validate()` enforces so the spec and the validation cannot drift.
Outside production the API serves the document and a Swagger UI explorer:

| Path | Purpose |
|------|---------|
| `GET /api/docs` | Swagger UI explorer |
| `GET /api/docs/openapi.json` | The raw OpenAPI 3.0 document |

Both are registered only when `NODE_ENV !== "production"`, so a deployed
instance exposes neither. Add a new route to `backend/src/openapi.ts`;
`backend/src/__tests__/openapi.test.ts` walks the routers and fails if one is
missing from the spec.

## Frontend

React + TypeScript + Vite. Connecting opens a wallet picker with Freighter and
LOBSTR adapters (`frontend/src/lib/wallets.ts`); both sign transactions and
SEP-53 messages, and adding another provider only means implementing the
adapter interface.

Network checks before signing depend on what the wallet exposes: Freighter
reports its active network passphrase and supports account/network/disconnect
events, while LOBSTR exposes neither, so the app asks for explicit confirmation
before every LOBSTR signature and documents that limitation in the adapter.
Transactions can also be signed on mobile through a SEP-0007
`web+stellar:tx` QR/link (`frontend/src/components/MobileSignModal.tsx`); the
URI includes the transaction XDR, signer public key, active network passphrase
and optional callback/return metadata that LOBSTR and Solar-compatible wallets
understand.

| Route | Page | Purpose |
|-------|------|---------|
| `/` | `Dashboard` | Filterable by status and skill tag, paginated job list, plus bookmarks and a saved-only view |
| `/post` | `PostJob` | Skill tags + milestones + asset picker → on-chain create/fund, then the off-chain record |
| `/activity` | `Activity` | Earnings at a glance: open escrows, completed jobs, and per-asset released/still-locked totals |
| `/jobs/:id` | `JobDetail` | Milestone state (incl. `released_amount`), release, dispute, rating, transaction links |
| `/profile/:address` | `Profile` | On-chain reputation aggregate (weighted average + rating count) |

Both of those are **public reads**: the escrow view and the reputation aggregate
are simulated from a read-only source account (`VITE_READONLY_SOURCE`, no wallet
required), so a shared link renders before Freighter is connected. Only writes —
create/fund, release, dispute, reclaim, rate — need a wallet. A read that fails
says whether the record does not exist or the network could not be reached,
rather than blaming the link.

A connected wallet can bookmark a job from the list and switch it to a
saved-only view (`frontend/src/hooks/useSavedJobs.ts`); bookmarks are personal
and off-chain, stored per user, and the toggle is idempotent on both sides.

`/activity` (issue #73) answers "how much has this address been paid, and how
much is still in escrow?" without opening each job: it reads `/api/jobs` twice
(`?client=` and `?freelancer=`), merges the two lists by id, and totals them with
`frontend/src/lib/activity.ts`. Totals are kept **per asset** — XLM and USDC are
never added together — and summed in integer base units (`bigint`), so a
total is exact rather than `0.30000000000000004`. "Released" deliberately spans
both roles (paid out as client, earned as freelancer), with the role counts
shown next to it, and the page states that its two reads are capped at the API's
100-job maximum per role.

`/activity` and every other screen that shows an amount also shows an
approximate fiat figure (`frontend/src/components/FiatEstimate.tsx`, issue
#76), sourced from CoinGecko's keyless `simple/price` feed and cached for five
minutes (`frontend/src/lib/prices.ts`). The figure is always labelled `est.`,
and when the feed is slow, rate-limited or down, nothing is shown at all — an
estimate never blocks or alters the amount it sits beside. `VITE_PRICE_API_URL`
and `VITE_PRICE_API_KEY` are optional overrides; the default needs no
configuration.

Every write shows the transaction hash and a stellar.expert link, contract errors
are mapped to readable messages (`frontend/src/lib/errors.ts`), and per-target
pending state stops double submits. Every address on screen is copyable in one
click and can be expanded into a QR code to scan into a wallet
(`frontend/src/components/AddressField.tsx`) — a `G…` address is 56 characters,
and selecting one by hand is how funds reach the wrong account. A top-level error
boundary wraps the routes, so a render error in one page shows a short fallback
with a reload control rather than blanking the app.

Every write also reports its lifecycle as a toast (`building → awaiting
signature → confirmed / failed`) that links the confirmed transaction on
stellar.expert and shows the mapped contract-error message on failure
(`frontend/src/components/Toaster.tsx`) — feedback that survives navigation,
unlike the inline messages alone. The job page carries the client↔freelancer
conversation (`frontend/src/components/Conversation.tsx`); opening a thread
records the read receipt, and unread counts appear next to each job and on the
nav. A milestone set can be saved as a template and re-applied from the
post-a-job form (`frontend/src/lib/templates.ts`, stored per wallet in the
browser).

## Stack

| Layer | Choice |
|-------|--------|
| Smart contracts | Rust (edition 2021) + Soroban SDK **29.0.0**, compiled to Wasm for `wasm32v1-none` |
| Frontend | React 18 + TypeScript + Vite 5, React Router 6, Vitest + Testing Library |
| Wallets | Freighter and LOBSTR browser extensions (SEP-53 message signing), selectable from an in-app picker |
| Backend | Express 4 + Prisma 5 + PostgreSQL, Zod validation, JWT (`jose`), Helmet, rate limiting |
| Chain access | `@stellar/stellar-sdk` 12 (Soroban RPC + Horizon) |
| CI | GitHub Actions — contracts (fmt, clippy, test, wasm build), frontend and backend (lint, typecheck, tests with coverage uploaded to Codecov, build; backend migrations applied against a Postgres service), **blocking** dependency vulnerability scan (`npm audit` + `cargo audit`), and Conventional Commits PR-title validation. Dependabot opens grouped weekly upgrade PRs |

## Repository layout

```
contracts/            Cargo workspace
  interface/          Shared types + error codes (Milestone, EscrowData, EscrowError)
  escrow/             Holds funds; create, fund, release, dispute, refund
  dispute/            Arbitrator panel; raise, approve, arbitrate
                      (tests/full_flow.rs drives all three contracts end to end)
  reputation/         Ratings and weighted aggregates
backend/              Express API, Prisma schema + migrations, event indexer
  src/lib/            Pure helpers (events, escrowArgs, assets, signature, authNonce, access, reminders, receipt)
  prisma/migrations/  Committed SQL migrations, applied on container start
frontend/             React app, Vitest config, vercel.json
deployments/          testnet.json — machine-readable record of the live contracts
scripts/              deploy_testnet.sh, verify_deployment.mjs, preflight.mjs, check_docs.mjs, smoke_test.sh, demo_testnet.sh
docs/                 EVENTS, ASSETS, DISPUTES, REPUTATION, TESTNET, DEPLOYMENT, CONTRACT_COVERAGE, LOAD_TESTING, SLO_MONITORING, wave-issues/
render.yaml           Render Blueprint for the backend API
docker-compose.yml    One-command local stack (Postgres + API + frontend)
```

## Getting started

### One command (Docker)

```bash
docker compose up --build
```

| Service | URL |
|---------|-----|
| Frontend | <http://localhost:5173> |
| Backend | <http://localhost:3000> (`GET /health`) |
| PostgreSQL | `localhost:5432` |

Pass any `VITE_*` value through the environment to bake it into the frontend
image — compose forwards the whole set (`VITE_NETWORK`, `VITE_API_URL`,
`VITE_ESCROW_CONTRACT_ID`, `VITE_DISPUTE_CONTRACT_ID`,
`VITE_REPUTATION_CONTRACT_ID`, `VITE_USDC_CONTRACT_ID`, `VITE_XLM_CONTRACT_ID`,
`VITE_READONLY_SOURCE`) as build args, so a containerised build is not stuck on
`http://localhost:3000`:

```bash
VITE_API_URL=https://api.example.com \
VITE_ESCROW_CONTRACT_ID=C... \
VITE_USDC_CONTRACT_ID=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA \
  VITE_XLM_CONTRACT_ID=CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  docker compose up --build
```

These are the same variables as the [Frontend configuration](#frontend-frontendenv)
table below; Vite inlines them, so changing one means rebuilding the image.

The backend service receives the three contract ids the indexer subscribes to —
`ESCROW_CONTRACT_ID`, `DISPUTE_CONTRACT_ID` and `REPUTATION_CONTRACT_ID` — plus
the canonical `USDC_CONTRACT_ID` / `XLM_CONTRACT_ID` SACs and
`DEFAULT_ASSET=USDC`. They default to the deployment recorded in
`deployments/testnet.json`, so the indexer runs in the local stack without extra
setup. To follow a redeploy, pass the ids printed by
`scripts/deploy_testnet.sh` through the environment:

```bash
ESCROW_CONTRACT_ID=C... \
DISPUTE_CONTRACT_ID=C... \
REPUTATION_CONTRACT_ID=C... \
  docker compose up --build
```

Changing one of these is a restart, not a rebuild: the backend reads them at
start-up. Without them the indexer logs `No contract IDs configured` and does
nothing.

### Manual

```bash
# Contracts
rustup target add wasm32v1-none
cd contracts && cargo test

# Backend (needs a running PostgreSQL)
cd backend && npm ci && npx prisma generate
cp .env.example .env          # then fill DATABASE_URL + JWT_SECRET (>= 32 chars)
npx prisma migrate deploy && npm run dev

# Frontend
cd frontend && npm ci
cp .env.example .env          # then fill the VITE_* contract ids
npm run dev
```

Deploy and exercise the contracts on testnet:

```bash
stellar keys generate deployer --network testnet --fund
scripts/deploy_testnet.sh         # builds, deploys, initializes, records ids
scripts/demo_testnet.sh           # create → fund → release → rate → aggregate
scripts/demo_dispute_testnet.sh   # open_dispute → raise → approve → arbitrate
```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for conventions and the manual setup in full.

## Configuration

Vite **inlines** `VITE_*` variables at build time, so changing one needs a rebuild,
not just a restart.

### Frontend (`frontend/.env`)

| Variable | Required | Notes |
|----------|----------|-------|
| `VITE_NETWORK` | ✅ | `testnet` (or `mainnet`, which is unsupported) |
| `VITE_ESCROW_CONTRACT_ID` | ✅ | Deployed escrow contract |
| `VITE_DISPUTE_CONTRACT_ID` | ✅ | Deployed dispute contract |
| `VITE_REPUTATION_CONTRACT_ID` | ✅ | Deployed reputation contract |
| `VITE_API_URL` | for hosted deploys | Backend origin; defaults to `http://localhost:3000` |
| `VITE_READONLY_SOURCE` | only if your RPC requires it | Funded public key used to simulate public reads; unset uses a built-in secret-less key, so `/jobs/:id` and `/profile/:address` need no account. See [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) |
| `VITE_XLM_CONTRACT_ID` | optional (XLM) | Canonical testnet XLM SAC: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`. Unset falls back to this on testnet; explicit `""` disables XLM |
| `VITE_USDC_CONTRACT_ID` | default asset | Canonical testnet USDC SAC: `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (symbol `USDC`, 7 decimals). Unset falls back to this on testnet; explicit `""` disables USDC and the post-job UI prompts for configuration |

### Backend (`backend/.env`)

| Variable | Required | Notes |
|----------|----------|-------|
| `DATABASE_URL` | ✅ | PostgreSQL connection string |
| `JWT_SECRET` | ✅ | **At least 32 characters** — the config schema exits the process otherwise. Production also rejects placeholder/dev secrets |
| `NODE_ENV` | ✅ | `development` \| `production` \| `test` |
| `STELLAR_NETWORK` | ✅ | `testnet` \| `mainnet` |
| `SOROBAN_RPC_URL` | ✅ | `https://soroban-testnet.stellar.org` |
| `ESCROW_CONTRACT_ID` | ✅ | Without it the indexer logs `No contract IDs configured` and does nothing. `docker compose` defaults it to the testnet deployment in `deployments/testnet.json` |
| `DISPUTE_CONTRACT_ID` | ✅ | As above |
| `REPUTATION_CONTRACT_ID` | ✅ | As above |
| `USDC_CONTRACT_ID` | ✅ (when `DEFAULT_ASSET=USDC`) | Canonical testnet USDC SAC. The default asset must have a valid contract id in every environment; all configured contract ids must be distinct |
| `XLM_CONTRACT_ID` | when using XLM | Canonical testnet XLM SAC (required when `DEFAULT_ASSET=XLM`) |
| `DEFAULT_ASSET` | — | `USDC` (default) or `XLM`; used when job creation omits `asset`. Startup and preflight fail fast if it has no contract id; job creation returns 400 for an unconfigured asset |
| `ARBITRATOR_ADDRESSES` | for dispute resolution | Fallback panel for `POST /api/disputes/:id/resolve`, used when no `DISPUTE_CONTRACT_ID` is set or the on-chain panel cannot be read (the on-chain `arbitrators()` list is authoritative otherwise). **An empty panel disables the route** — it fails closed |
| `CORS_ORIGIN` | for production | Comma-separated browser origins allowed to call the API. Production requires explicit `https://` origins (empty, `*`, `http://` and localhost are rejected at startup) |
| `INDEXER_POLL_INTERVAL_MS` | — | Defaults to `5000` |
| `CLEANUP_INTERVAL_MS` | — | How often expired `AuthNonce` and `UserSession` rows are deleted. Defaults to `900000` (15 minutes); `0` disables the job |
| `AUTH_RATE_LIMIT_MAX` | — | Per-IP budget for each wallet-auth route (`/api/users/challenge`, `/api/users/auth`), counted separately. Defaults to `10` |
| `AUTH_RATE_LIMIT_WINDOW_MS` | — | Window for those budgets, in milliseconds. Defaults to `60000` |
| `TRUST_PROXY` | — | Reverse proxy hop count (e.g. `1` behind Render/Heroku/Nginx) so rate limiting keys on real client IP. Defaults to `0` |
| `ENABLE_API_DOCS` | development/test | Defaults to `false`. Production rejects `ENABLE_API_DOCS=true`; API docs/explorer are not exposed in production |
| `PORT` | — | Defaults to `3000` |
| `METRICS_TOKEN` / `METRICS_USER` + `METRICS_PASSWORD` | ✅ in production | Protects `GET /metrics`. Production refuses to start without one of these; the endpoint also fails closed if unconfigured |
| `FRONTEND_URL` | production | Must be `https://` and non-localhost in production |
| `ALERT_WEBHOOK_URL` | — | Optional webhook for indexer and SLO breach alerts (must be `https://` in production) |
| `SLO_ALERT_COOLDOWN_MS` | — | Dedup window for repeated SLO alerts (default `900000`) |

**Fail-fast startup (issue #558):** `backend/src/config.ts` validates the whole
environment before serving and prints every problem (never secret values).
Run the same checks manually with `cd backend && npm run preflight` (add
`-- --on-chain` to compare contract pointers with the chain) or validate deploy
outputs with `node scripts/preflight.mjs --env-file backend/.env.contracts
--deployments deployments/testnet.json --require-network testnet --profile testnet`.
Manifest schema/evidence can be checked with
`node scripts/verify_deployment.mjs --manifest deployments/testnet.json`.
In production, stale contract IDs, missing default-asset contracts, mismatched
SAC metadata and on-chain configuration drift also stop startup.

## Testing

```bash
# Contracts — 206 tests (203 unit + 3 integration)
cd contracts
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
cargo test
stellar contract build          # requires stellar-cli v25.2.0+

# Backend — 910 tests
cd backend
npx prisma generate
npx tsc --noEmit
npm run test:coverage

# Frontend — 662 tests
cd frontend
npm run lint
npx tsc --noEmit
npm run test:coverage
npm run build
```

`test:coverage` writes an lcov report to `coverage/lcov.info`; CI uploads both
packages' reports to Codecov. Tests also run without coverage via `npm test`.

Contract bytecode coverage uses `cargo-llvm-cov` and enforces the documented
baseline in CI: see [`docs/CONTRACT_COVERAGE.md`](./docs/CONTRACT_COVERAGE.md).

Load/soak scenarios (API, SSE, indexer bursts, webhook fanout) are documented
in [`docs/LOAD_TESTING.md`](./docs/LOAD_TESTING.md) and the nightly
`.github/workflows/load-test.yml` workflow.

Web Vitals/API timing and SLO alerting are documented in
[`docs/SLO_MONITORING.md`](./docs/SLO_MONITORING.md).

CI runs all three on every push and pull request to `main`, and applies the
backend's Prisma migrations against a Postgres service so a broken or drifted
migration fails the build
([`.github/workflows/ci.yml`](./.github/workflows/ci.yml)). The dependency scan
is a blocking gate — a new high or critical advisory fails the run rather than
being reported and ignored. PR titles are validated separately against
Conventional Commits by
[`.github/workflows/pr-lint.yml`](./.github/workflows/pr-lint.yml).

## Deployment

Contract ids change on every deploy. `scripts/deploy_testnet.sh` regenerates
`frontend/.env` and `backend/.env.contracts` automatically (backing up the
previous frontend file) and prints the values the Render dashboard needs, so no
consumer keeps pointing at superseded contracts. The deployed backend also warns
at startup when its configured ids no longer match `deployments/testnet.json`
(issue #91), and `render.yaml` deliberately carries no contract ids.

| Piece | Host | Why there |
|-------|------|-----------|
| Contracts | Stellar testnet | Only supported network; unaudited |
| Frontend | Vercel (or any static host) | Static Vite build; `frontend/vercel.json` carries the SPA rewrite React Router needs |
| Backend | Render, via [`render.yaml`](./render.yaml) | Needs a long-running process: the indexer polls Soroban RPC in-process, so serverless is not an option |

`backend/Dockerfile` applies migrations on start. CORS must be set to the
frontend origin, and `ARBITRATOR_ADDRESSES` must list the dispute panel.

Two operational notes for the free tiers: the Render service spins down when
idle, which pauses the indexer until it wakes and catches up from its persisted
cursor, and the prepared `render.yaml` leaves `DATABASE_URL` for you to set
because it creates no database.

Full checklist, environment tables, and post-deploy verification queries:
[`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md).

### Pre-Launch Production Checklist & Smoke Tests

For mainnet launches, multi-sig admin governance, high-availability RPC failover, and live deployment verification:
- **Production Runbook:** Complete step-by-step launch and emergency recovery runbook in [`docs/PRODUCTION_RUNBOOK.md`](./docs/PRODUCTION_RUNBOOK.md).
- **Automated Smoke Tests:** Execute environment-aware post-deployment checks (health/readiness semantics, indexer freshness, manifest/contract readiness, SEP-53 auth with an ephemeral key, report-only build routes, docs exposure per environment, CORS/security headers):
  ```bash
  # production expects API docs disabled (404)
  ./scripts/smoke_test.sh --env production --url https://api.yourdomain.com \
    --cors https://app.yourdomain.com --manifest deployments/testnet.json \
    --env-file backend/.env.contracts
  ```
  The script is documented in `--help`, never prints secrets, and exits `0`
  (all required checks passed), `1` (failure), or `2` (usage/config error).

| Pre-Flight Area | Requirement | Status |
|---|---|---|
| **Contract Auditing** | Independent security audit on escrow, dispute, and reputation wasm | Mandatory |
| **Admin Multisig** | Master key weight set to 0; 2-of-3 threshold panel enabled | Mandatory |
| **Official SACs** | Mainnet Circle USDC (`CCW67...`) and Native XLM (`CAS3J...`) | Verified |
| **Database Encryption** | PostgreSQL at-rest encryption and 7-day PITR backups | Verified |
| **Contract Drift Sync** | Automated `verifyContractConfigurationSync()` assertion on boot | Automated |
| **Smoke Suite** | Automated assertion of `/health` + `/ready` semantics, indexer freshness, contract readiness, SEP-53 auth, report-only build routes, docs exposure, CORS and security headers | Automated |

## Documentation

| Document | Contents |
|----------|----------|
| [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) | Contracts, escrow state machine, interactions, and the backend's role |
| [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) | End-to-end deploy checklist and what is live today |
| [`docs/PRODUCTION_RUNBOOK.md`](./docs/PRODUCTION_RUNBOOK.md) | Mainnet launch runbook, multisig governance, and smoke testing |
| [`docs/TESTNET.md`](./docs/TESTNET.md) | Live contract ids, explorer links, reproduction steps |
| [`docs/EVENTS.md`](./docs/EVENTS.md) | Event catalogue for indexers and clients |
| [`docs/ASSETS.md`](./docs/ASSETS.md) | Payment-asset registry and how to add one |
| [`docs/DISPUTES.md`](./docs/DISPUTES.md) | Arbitrator panel, thresholds, and the dispute timelock |
| [`docs/REPUTATION.md`](./docs/REPUTATION.md) | Rating rules, weighting, and anti-spam |
| [`docs/API_INTEGRATION_GUIDE.md`](./docs/API_INTEGRATION_GUIDE.md) | Third-party developer guide with TypeScript and Python code samples |
| [`docs/TROUBLESHOOTING.md`](./docs/TROUBLESHOOTING.md) | Soroban contract error codes, Freighter wallet issues, and RPC diagnostics |
| [`docs/wave-issues/`](./docs/wave-issues/) | Design notes for issues #2-#18 (all implemented) |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | Setup, conventions, contract reference tables |
| [`SECURITY.md`](./SECURITY.md) | How to report a vulnerability |
| [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) | Community expectations |

## Security and limitations

- **Unaudited and testnet-only.** The escrow, dispute, and reputation contracts
  have not been reviewed by a third party. Never move real funds.
- **The backend holds no keys and cannot move funds.** It returns unsigned XDR
  for the client to sign, and mirrors chain state into PostgreSQL.
- **The indexer trusts Soroban RPC.** Events it cannot apply land in
  `IndexerDeadLetter` instead of being dropped, because its cursor advances
  regardless — check that table after a deploy that changes event payloads.
- **Soroban RPC retains a rolling window (~7 days).** A fresh indexer starts just
  behind the chain tip rather than at genesis; a cursor older than the window is
  clamped, and the events in between are unrecoverable.
- **Asset configuration is explicit, not inferred from the network.** The
  canonical testnet USDC SAC is the default and the canonical XLM SAC is
  available for an XLM-only/local profile; the backend verifies configured asset
  metadata on-chain at startup when RPC is reachable. Operators remain
  responsible for trusting operator-supplied SAC ids on non-testnet profiles.
- **Rating strength is not identity-aware.** Amount-weighting and per-escrow
  anti-spam raise the cost of farming, but a determined actor with many funded
  escrows can still inflate an aggregate.

## Inspiration

This project draws on patterns proven by:

- **Braintrust** (Ethereum/Polygon) — user-owned talent network, 0% freelancer fees
- **Canwork.io** (BNB Chain) — 1% fee, smart-contract escrow
- **.escrow** (Polkadot) — USDT-based escrow with configurable timelocks

Stellar's fee structure and finality speed make it a better fit for the global freelance market than any of these predecessors.

## License

MIT — see [`LICENSE`](./LICENSE). Copyright © 2026 Vatal System.
