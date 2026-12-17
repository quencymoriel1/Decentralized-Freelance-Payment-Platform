# Contract event catalogue

Every event emitted by the three Soroban contracts, for indexers and clients.
This is verified against the `#[contractevent]` structs in
`contracts/{escrow,dispute,reputation}/src/lib.rs` by
[`scripts/check_docs.mjs`](../scripts/check_docs.mjs); run it with
`node scripts/check_docs.mjs` (also part of backend CI) so the catalogue cannot
drift from the contracts.

## How events are shaped

Each event is a struct annotated with `#[contractevent]`, which Soroban encodes
as:

- **topic0** — the event name as a `Symbol`, the struct name in `snake_case`
  (e.g. `MilestoneReleased` → `milestone_released`). A subscriber filters on
  this symbol.
- **topic1** — the single field annotated `#[topic]`, serialized with its
  declared type (`Address` or `u64`). Every event in the three contracts has
  exactly one `#[topic]` field. It is **not** duplicated in the data map.
- **data** — a `ScMap` of the remaining fields, keyed by field-name symbols.

So an RPC `getEvents` filter can match `contractId` + `topics: [[<event symbol>]]`
and, if desired, a second topic for the id/address in the `#[topic]` field.

### Reading the topic field

Which field is in `topic[1]` varies by event and is a real decoding trap:

- `created` and `funded` (escrow) carry the **client address** (`Address`) in
  `topic[1]`; their `escrow_id` is an ordinary data field.
- `approved` (dispute) carries the **dispute id** (`u64`) in `topic[1]`; its
  `escrow_id` is in the data map.
- Admin/configuration events carry the **admin address** (`Address`) in
  `topic[1]`; they have no `escrow_id`.
- Every other event carries `escrow_id` (`u64`) in `topic[1]`.

`backend/src/lib/events.ts` exposes `eventEscrowId` / `decodeEventFields` and
`backend/src/indexer.ts` declares `EVENT_TOPIC_FIELDS` for the exact topic-name
mapping; `scripts/check_docs.mjs` asserts those mappings agree with the Rust
definitions and this document.

The backend indexer applies these events to the mirrored state *and* stores every
recognised one in the `ChainEvent` table — the escrow id, the event name, the
amount it moved (in base units), the ledger, and the transaction hash. That table
is what a per-user transaction history (`GET /api/users/:address/transactions`)
and an escrow receipt (`GET /api/escrow/:escrowId/receipt`) read from, since none
of the state tables keeps a transaction hash. Discovery/configuration events are
also audited in `ContractConfigEvent` and mirrored into `DisputeConfigState`
where applicable.

## State enums and transitions

### Escrow — `EscrowStatus`

The shared enum lives in `contracts/interface/src/lib.rs`:

```text
Created → Active → Completed
   │         │  ├─→ Refunded
   │         │  └─→ Disputed → Completed (resolve)
   │         └──────→ Disputed → Refunded (reclaim_after_dispute_timeout)
   └─→ Cancelled
```

`Completed`, `Refunded`, and `Cancelled` are terminal. `resolve` moves the escrow
to **`Completed`**, not a `Resolved` status (the `Resolved` event name reflects
the dispute outcome; `DisputeStatus` is the enum with `Resolved`).

Silent methods (no event emitted):

| Method | Effect |
|--------|--------|
| `init(admin, dispute_contract)` | One-shot setup of admin and the only allowed dispute contract. |
| `set_dispute_timeout(timeout_seconds)` | Admin updates the dispute timelock; must be `> 0`; emits no event. |
| `pause()` / `unpause()` | Admin toggles the pause flag. No event is emitted; read `is_paused()` (or the backend readiness check) to observe it. |

All other mutating escrow methods emit exactly one event from the table below,
with two documented exceptions listed in the notes after the table.

### Dispute — `DisputeStatus`

Defined in `contracts/dispute/src/lib.rs`:

```text
Raised ──first approve()──→ UnderReview ──threshold approve()s + arbitrate()──→ Resolved
   └─────────────────────── approve() allowed ───────────────────────────────────┘
```

`approve` is accepted while a dispute is `Raised` or `UnderReview`: the first
accepted approval moves `Raised → UnderReview`; later approvals leave the status
`UnderReview` and may replace the same arbitrator's earlier vote. `arbitrate`
requires `Raised` or `UnderReview`, sets the dispute to `Resolved`, and
cross-calls `escrow.resolve`, which moves the escrow to `Completed` and emits the
escrow's `Resolved` (and optional `DisputeBondRefunded`) in addition to the
dispute's `DisputeResolved`.

Silent methods (no event emitted):

| Method | Effect |
|--------|--------|
| `init(admin, arbitrators, threshold)` | One-shot setup; initializes `panel_version = 0`. |
| `set_panel(arbitrators, threshold)` | Admin replaces the whole panel + threshold and bumps `panel_version`; emits no event of its own. |
| `pause()` / `unpause()` | Admin toggles the pause flag; read `is_paused()`. |

### Reputation — state and configuration

`contracts/reputation` defines `Rating`, `Aggregate`, and `ReputationError` but no
status enum. `submit(rater, ratee, escrow_id, score)` records one rating per
`(rater, escrow_id)` for a `Completed` escrow and updates the ratee's weighted
aggregate. Silent methods: `init(admin, escrow_contract)` and
`set_escrow_contract(escrow_contract)` (admin-only; no event). Reputation has no
pause, no timelock, no upgrade/`CodeUpdated`, and no other configuration events.

## Escrow — `contracts/escrow`

Data fields are listed in declaration order (map keys are field-name symbols).
`topic1` is the `#[topic]` field.

| Rust type | topic0 (`Symbol`) | topic1 (`#[topic]`) | data fields | Trigger / state transition |
|-----------|-------------------|---------------------|-------------|----------------------------|
| `Created` | `created` | `client: Address` | `escrow_id: u64`, `freelancer: Address`, `total_amount: i128` | `create` — initializes a new escrow in `Created` state (requires `client != freelancer`, valid milestones, future expiry). |
| `Funded` | `funded` | `client: Address` | `escrow_id: u64`, `amount: i128`, `freelancer: Address` | `fund` — client transfers `amount` (the escrow's `total_amount`) into escrow; `Created` → `Active`. |
| `MilestonesUpdated` | `milestones_updated` | `escrow_id: u64` | `count: u32`, `total_amount: i128` | `update_milestones` — client replaces the breakdown while escrow is `Created` (unfunded and unexpired). |
| `Cancelled` | `cancelled` | `escrow_id: u64` | `client: Address` | `cancel` — client closes an unfunded `Created` escrow; `Created` → `Cancelled` (terminal). |
| `MilestoneReleased` | `milestone_released` | `escrow_id: u64` | `index: u32`, `amount: i128` | `release_milestone` or `release_partial` — pays `amount` to the freelancer; an escrow that is `Active` moves to `Completed` once all milestones are fully paid. |
| `MilestoneReclaimed` | `milestone_reclaimed` | `escrow_id: u64` | `index: u32`, `amount: i128` | `reclaim_milestone` — client refunds one overdue milestone's unreleased remainder once its own `deadline` (`> 0`) has passed; the milestone is marked settled in full and the escrow moves to `Refunded` when nothing remains outstanding, otherwise it stays `Active`. |
| `DisputeOpened` | `dispute_opened` | `escrow_id: u64` | `initiator: Address`, `bond_amount: i128` | `open_dispute` — client or freelancer freezes an `Active` escrow; `Active` → `Disputed`. `bond_amount` is the refundable bond transferred into escrow (`0` when bonds are disabled). Enforces the per-address active-dispute limit. |
| `DisputeBondRefunded` | `dispute_bond_refunded` | `escrow_id: u64` | `initiator: Address`, `amount: i128` | `resolve` or `reclaim_after_dispute_timeout` — returns the stored dispute bond to its initiator as a separate transfer from the job settlement/refund. Emitted only when the stored bond is `> 0`. |
| `DisputeBondForfeited` | `dispute_bond_forfeited` | `escrow_id: u64` | `recipient: Address`, `amount: i128` | `forfeit_dispute_bond` (admin only, while `Disputed` and bond `> 0`) — zeroes the bond and transfers it to `recipient` for a frivolous dispute. |
| `DisputeBondUpdated` | `dispute_bond_updated` | `admin: Address` | `old_bond: i128`, `new_bond: i128` | `set_dispute_bond` — admin changes the refundable dispute bond in token base units (`>= 0`; `0` disables bonds). |
| `DisputeLimitUpdated` | `dispute_limit_updated` | `admin: Address` | `old_limit: u32`, `new_limit: u32` | `set_max_active_disputes` — admin changes the per-address concurrent open-dispute limit (`0` disables the limit). |
| `Resolved` | `resolved` | `escrow_id: u64` | `client_share: i128`, `freelancer_share: i128` | `resolve` (callable only by the registered dispute contract) — distributes the unreleased balance between client and freelancer, marks every milestone fully released, and moves `Disputed` → `Completed`. Shares must be non-negative and sum to the remaining balance. |
| `Refunded` | `refunded` | `escrow_id: u64` | `client: Address`, `amount: i128` | `reclaim_expired` (`Active` past escrow `expiry`) or `reclaim_after_dispute_timeout` (`Disputed` past its dispute deadline, client auth) — returns unreleased balance to client; `Active`/`Disputed` → `Refunded`. `reclaim_milestone` does **not** emit this event even when it closes the escrow. |
| `DisputeContractProposed` | `dispute_contract_proposed` | `admin: Address` | `new_contract: Address`, `effective_at: u64` | `set_dispute_contract` — admin schedules a dispute-contract rotation with a timelock (`effective_at`). |
| `DisputeContractCancelled` | `dispute_contract_cancelled` | `admin: Address` | `cancelled_contract: Address` | `cancel_dispute_contract_change` — admin cancels a pending dispute-contract proposal. |
| `DisputeContractUpdated` | `dispute_contract_updated` | `admin: Address` | `old_contract: Address`, `new_contract: Address` | `apply_dispute_contract` — admin applies a proposed dispute-contract rotation after `effective_at`; only then does `resolve` authority change. |
| `CodeUpdated` | `code_updated` | `admin: Address` | `new_wasm_hash: BytesN<32>` | `set_code` — admin upgrades the escrow contract WASM bytecode in place. |

> **Partial release accounting.** `MilestoneReleased` is emitted by **both**
> `release_milestone` and `release_partial`, and its `amount` is the sum paid by
> *that* call — not the milestone's total. A consumer must accumulate the amounts
> for a milestone (and compare them against the milestone's amount) to tell a
> partial release from a complete one; the indexer stores that running total in
> `Milestone.releasedAmount`.
>
> **Reclaim accounting.** `MilestoneReclaimed` settles the milestone *in full*,
> even though `amount` is only the remainder refunded by that call — anything
> released earlier stays with the freelancer and is not clawed back. Do not
> accumulate it as a payment; the indexer sets `Milestone.releasedAmount` to the
> milestone's full amount.
>
> **What `resolve` emits.** `escrow.resolve` emits `resolved` (plus
> `dispute_bond_refunded` when a bond was recorded and is `> 0`), and sets every
> milestone's on-chain `released_amount` to its full `amount`; the indexer writes
> the same full amount to each milestone when it handles that event. Bond
> transfers are separate from job settlement shares:
> `client_share + freelancer_share` still equals the remaining job funds.
>
> **Dispute-contract rotation** is a two-step, timelocked flow:
> `set_dispute_contract` emits `dispute_contract_proposed`; after `effective_at`,
> `apply_dispute_contract` emits `dispute_contract_updated` and only then does
> `resolve` authority change. `cancel_dispute_contract_change` emits
> `dispute_contract_cancelled` and leaves the current pointer in place.
>
> **Bond events are separate from settlement.** `DisputeBondRefunded` and
> `DisputeBondForfeited` move only the bond amount; `Resolved`, `Refunded`, and
> `MilestoneReleased` amounts are independent job funds. `forfeit_dispute_bond`
> does not change escrow status; the escrow stays `Disputed` until resolved or
> reclaimed.
>
> **Pause and init.** `init`, `set_dispute_timeout`, `pause`, and `unpause`
> change state without emitting an event. Consumers that need pause state should
> call `is_paused()` (and update state they read from it); do not infer it from events.

## Dispute — `contracts/dispute`

| Rust type | topic0 (`Symbol`) | topic1 (`#[topic]`) | data fields | Trigger / state transition |
|-----------|-------------------|---------------------|-------------|----------------------------|
| `Raised` | `raised` | `escrow_id: u64` | `dispute_id: u64`, `raised_by: Address` | `raise` — party raises a dispute against an escrow whose status is `Disputed`; creates the dispute in `Raised` state and keys it by `(escrow_contract, escrow_id)` so the same escrow id in another escrow contract does not collide. |
| `Approved` | `approved` | `dispute_id: u64` | `escrow_id: u64`, `arbitrator: Address`, `panel_version: u32`, `client_share: i128`, `freelancer_share: i128` | `approve` — panel arbitrator records a vote for a proposed split under the current `panel_version` (re-voting replaces that arbitrator's vote for the same key). The first accepted approval moves the dispute `Raised` → `UnderReview`; later approvals keep it `UnderReview`. The indexer upserts it into `DisputeApproval`, deduplicated by `(dispute, panel_version, arbitrator)`. |
| `DisputeResolved` | `dispute_resolved` | `escrow_id: u64` | `dispute_id: u64`, `client_share: i128`, `freelancer_share: i128` | `arbitrate` — final threshold approval met and `escrow.resolve` succeeds; dispute `Raised`/`UnderReview` → `Resolved`, escrow `Disputed` → `Completed`. Held funds are distributed in `escrow.resolve` (emits escrow `Resolved` + optional `DisputeBondRefunded`). |
| `ThresholdUpdated` | `threshold_updated` | `admin: Address` | `old_threshold: u32`, `new_threshold: u32` | `set_threshold` — admin updates the panel approval threshold; validated to `1..=panel.len()`. |
| `ArbitratorAdded` | `arbitrator_added` | `admin: Address` | `arbitrator: Address`, `panel_size: u32` | `add_arbitrator` — admin adds an arbitrator seat to the panel. Does **not** bump `panel_version`, so existing votes stay valid. |
| `ArbitratorRemoved` | `arbitrator_removed` | `admin: Address` | `arbitrator: Address`, `panel_size: u32` | `remove_arbitrator` — admin removes an arbitrator seat (refuses to shrink the panel below the current threshold) and bumps `panel_version`, invalidating prior votes. |
| `CodeUpdated` | `code_updated` | `admin: Address` | `new_wasm_hash: BytesN<32>` | `set_code` — admin upgrades the dispute contract WASM bytecode in place. |

> `ThresholdUpdated` is emitted by `set_threshold` only, after the new value is
> validated and stored. `set_panel` also writes a threshold but emits no event of
> its own; it bumps `panel_version()` instead. `add_arbitrator` and
> `remove_arbitrator` change one seat at a time and emit the events above.
> `remove_arbitrator` bumps the panel version (like `set_panel`); `add_arbitrator`
> does not, so votes already cast stay valid when a seat is added.
>
> The backend mirrors `approved` events into `DisputeApproval` rows keyed by
> `(dispute_id, panel_version, arbitrator)` and exposes `approvalProgress` on
> `GET /api/disputes/:id`. `dispute_resolved` and `resolved` carry the exact
> `i128` base-unit shares; the indexer stores them alongside the human-unit
> decimals, preserves any prior `release_partial` history, and guarantees
> idempotent replay so a re-delivered event cannot double-release funds or
> duplicate notifications.
>
> Discovery and configuration events (`threshold_updated`, `arbitrator_added`,
> `arbitrator_removed`, `code_updated`, `dispute_contract_updated`,
> `dispute_contract_proposed`, `dispute_contract_cancelled`) are mirrored into
> `DisputeConfigState` where applicable and audited in `ContractConfigEvent`.
> `raised` and `approved` are stored in `ChainEvent` like every other recognised
> event.

## Reputation — `contracts/reputation`

| Rust type | topic0 (`Symbol`) | topic1 (`#[topic]`) | data fields | Trigger / state transition |
|-----------|-------------------|---------------------|-------------|----------------------------|
| `Rated` | `rated` | `escrow_id: u64` | `rater: Address`, `ratee: Address`, `score: u32`, `count: u64`, `total_score: u64` | `submit` — client or freelancer rates the counterparty on a `Completed` escrow; records one-time `(escrow_id, rater)` rating and updates the ratee's weighted aggregate. |

`count` and `total_score` are the ratee's **weighted** aggregate after this rating
(see [`REPUTATION.md`](./REPUTATION.md)); `total_score` is `sum(score * weight)`
and `count` the number of ratings that counted. Requires the escrow contract to
be initialized and the escrow to report `Completed`. `init` and
`set_escrow_contract` are admin-only and emit no events; there are no
configuration/upgrade events on this contract.

## Indexer/test references

- Event decoder and known-event list: `backend/src/lib/events.ts`
  (`KNOWN_EVENTS`); topic mapping: `EVENT_TOPIC_FIELDS` in
  `backend/src/indexer.ts`.
- Contract event assertions: `contracts/escrow/src/test.rs`,
  `contracts/dispute/src/test.rs`, and `contracts/reputation/src/test.rs` assert
  emitted topic/data payloads alongside state transitions.
- Documentation drift: `scripts/check_docs.mjs` compares every
  `#[contractevent]` in the three contracts with the tables above, checks the
  indexer topic mappings, and checks the contract test counts in `README.md`.

## Verifying this list against the source

```bash
node scripts/check_docs.mjs
# Underlying source inventory:
grep -rn "contractevent" contracts/*/src/lib.rs
```

Each struct listed above has exactly one corresponding `#[contractevent]`
declaration, and every emitted event is listed here. Run the script in CI/local
after changing contract events, the indexer mapping, or the tables above.
