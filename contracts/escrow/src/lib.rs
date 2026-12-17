//! Escrow Contract
//!
//! Holds funds in escrow for a job between a client and freelancer.
//! Supports milestone-based releases and integrates with the dispute contract.
//!
//! # State Machine
//!
//!   Created → Active → Completed
//!         ↘ Cancelled (via cancel, before funding)
//!                  ↘ Disputed → Completed (via dispute contract)
//!                  ↘ Refunded (via reclaim_expired)
//!                  ↘ Refunded (via reclaim_milestone, once the last
//!                              outstanding milestone has been reclaimed)
//!
//! # Contributor Notes
//! - All token transfers use the Stellar Asset Contract (SAC) interface.
//! - Checks-Effects-Interactions pattern is preserved in every state transition:
//!   storage is updated *before* any token transfer.
//! - `resolve` is callable only by the dispute contract registered in `init`.
//! - Rotating the dispute contract is two-step and timelocked: `set_dispute_contract`
//!   proposes, `apply_dispute_contract` applies after the timelock.
//! - The admin can upgrade the contract bytecode in place with `set_code`; the
//!   contract address and all storage (escrows, balances held) are preserved.
//! - Persistent and instance storage entries are TTL-extended on every mutation
//!   and on reads, so live escrows do not fall out of the ledger.
//! - Errors are returned as [`EscrowError`]; no `assert!`/`unwrap` in production paths.

#![no_std]

use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, token, Address, BytesN,
    ContractExecutable, Env, Vec,
};

// Shared with the dispute and reputation contracts via the `interface` crate.
pub use interface::{EscrowData, EscrowError, EscrowStatus, Milestone};

// ---------------------------------------------------------------------------
// TTL constants (in ledgers; ~5s per ledger)
// ---------------------------------------------------------------------------

/// Approximate number of ledgers in a day (24h * 60m * 60s / 5s).
const DAY_IN_LEDGERS: u32 = 17_280;
/// Extend a storage entry when its remaining TTL drops below this.
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
/// Extend a storage entry out to this many ledgers from now.
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;
/// Default seconds after a dispute is opened before the client can reclaim.
const DEFAULT_DISPUTE_TIMEOUT_SECONDS: u64 = 7 * 24 * 60 * 60;
/// Longest accepted escrow lifetime, measured from creation: 365 days.
///
/// `reclaim_expired` is the client's only way back to the funds without a
/// dispute, and it only works once `expiry` has passed. An unbounded `expiry`
/// (a unit-confused millisecond value, or `u64::MAX`) would therefore lock
/// deposited funds until a dispute is raised, so `create` caps the distance
/// between the current ledger time and the requested deadline.
pub const MAX_ESCROW_DURATION_SECONDS: u64 = 365 * 24 * 60 * 60;
/// Maximum number of milestones per escrow. Keeps every loop within the
/// Soroban CPU budget and prevents `resolve`/`remaining` from being blocked
/// by an unbounded list. Must match the cap enforced by the frontend.
pub const MAX_MILESTONES: u32 = 20;
/// Strkey of the all-zero contract address (the contract "null address"). It
/// can never be deployed, so a dispute contract set to it would brick `resolve`.
const ZERO_CONTRACT_STRKEY: &str = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
/// Length of a Stellar account or contract strkey.
const STRKEY_LEN: u32 = 56;
/// Seconds a proposed dispute-contract rotation must wait before it can be
/// applied. Gives participants notice to inspect the new contract or exit.
pub const DISPUTE_CONTRACT_TIMELOCK_SECONDS: u64 = 2 * 24 * 60 * 60;
/// Default anti-griefing bond withheld from the dispute initiator (0 = off).
pub const DEFAULT_DISPUTE_BOND: i128 = 0;
/// Default maximum number of concurrently open disputes per address
/// (0 = unlimited). Existing deployments keep this default until the admin
/// changes it with `set_max_active_disputes`.
pub const DEFAULT_MAX_ACTIVE_DISPUTES: u32 = 5;

// ---------------------------------------------------------------------------
// Data types
// ---------------------------------------------------------------------------

#[contracttype]
pub enum DataKey {
    Escrow(u64),
    Counter,
    Admin,
    Paused,
    DisputeContract,
    DisputeTimeoutSeconds,
    /// Timestamp after which a `Disputed` escrow may be reclaimed by the client.
    DisputeDeadline(u64),
    /// A proposed dispute contract and the timestamp it becomes applicable.
    PendingDisputeContract,
    /// Refundable bond (token base units) required to open a dispute.
    DisputeBondAmount,
    /// Maximum concurrently open disputes per initiator address (0 = unlimited).
    MaxActiveDisputes,
    /// Number of currently open disputes initiated by an address.
    ActiveDisputeCount(Address),
    /// Address that paid the dispute bond for an escrow.
    DisputeInitiator(u64),
    /// Bond amount currently escrowed for an escrow (0 when none/forfeited).
    DisputeBond(u64),
}

/// A queued dispute-contract rotation awaiting its timelock.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingDisputeContract {
    pub new_contract: Address,
    /// Unix timestamp at (or after) which the rotation may be applied.
    pub effective_at: u64,
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Created {
    #[topic]
    pub client: Address,
    pub escrow_id: u64,
    pub freelancer: Address,
    pub total_amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Funded {
    #[topic]
    pub client: Address,
    pub escrow_id: u64,
    pub amount: i128,
    pub freelancer: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReleased {
    #[topic]
    pub escrow_id: u64,
    pub index: u32,
    pub amount: i128,
}

/// The client reclaimed the unreleased remainder of one overdue milestone.
///
/// `amount` is the remainder refunded by this call (the milestone's `amount`
/// minus whatever had already been released), not the milestone's full amount.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReclaimed {
    #[topic]
    pub escrow_id: u64,
    pub index: u32,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeOpened {
    #[topic]
    pub escrow_id: u64,
    pub initiator: Address,
    pub bond_amount: i128,
}

/// Admin changed the dispute bond requirement.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeBondUpdated {
    #[topic]
    pub admin: Address,
    pub old_bond: i128,
    pub new_bond: i128,
}

/// Admin changed the per-address active-dispute limit.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeLimitUpdated {
    #[topic]
    pub admin: Address,
    pub old_limit: u32,
    pub new_limit: u32,
}

/// A dispute bond was returned to its initiator on resolution or timeout.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeBondRefunded {
    #[topic]
    pub escrow_id: u64,
    pub initiator: Address,
    pub amount: i128,
}

/// A dispute bond was forfeited to an admin-chosen recipient (frivolous dispute).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeBondForfeited {
    #[topic]
    pub escrow_id: u64,
    pub recipient: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Resolved {
    #[topic]
    pub escrow_id: u64,
    pub client_share: i128,
    pub freelancer_share: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refunded {
    #[topic]
    pub escrow_id: u64,
    pub client: Address,
    pub amount: i128,
}

/// A single milestone's outstanding remainder was refunded to the client as
/// part of a terminal escrow refund (`reclaim_expired` or
/// `reclaim_after_dispute_timeout`).
///
/// Emitted once per unreleased milestone, before the aggregate [`Refunded`]
/// event, so indexers can mirror per-milestone settlement without inferring it
/// from the job-level status. `amount` is the remainder refunded for this
/// milestone (`amount - released_amount`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneRefunded {
    #[topic]
    pub escrow_id: u64,
    pub index: u32,
    pub amount: i128,
}

/// An unfunded `Created` escrow was closed by its client. Terminal state, and
/// the signal for indexers to stop mirroring a job that will never be funded.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cancelled {
    #[topic]
    pub escrow_id: u64,
    pub client: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestonesUpdated {
    #[topic]
    pub escrow_id: u64,
    pub count: u32,
    pub total_amount: i128,
}

/// Admin rotation of the dispute contract — the address authorised to call
/// [`resolve`](EscrowContract::resolve). Emitted so a change of fund-motion
/// authority is observable on-chain (see `docs/EVENTS.md`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeContractUpdated {
    #[topic]
    pub admin: Address,
    pub old_contract: Address,
    pub new_contract: Address,
}

/// Admin proposed a new dispute contract; it takes effect only after the
/// timelock, via `apply_dispute_contract`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeContractProposed {
    #[topic]
    pub admin: Address,
    pub new_contract: Address,
    pub effective_at: u64,
}

/// Admin cancelled a pending dispute-contract rotation.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeContractCancelled {
    #[topic]
    pub admin: Address,
    pub cancelled_contract: Address,
}

/// Admin upgraded the contract bytecode in place (see `docs/EVENTS.md`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeUpdated {
    #[topic]
    pub admin: Address,
    pub new_wasm_hash: BytesN<32>,
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

#[contract]
pub struct EscrowContract;

#[contractimpl]
impl EscrowContract {
    /// One-time initialization.
    ///
    /// - `admin`            – address allowed to rotate the dispute contract.
    /// - `dispute_contract` – the only address permitted to call [`resolve`]. Must
    ///   be a contract address, not the zero address, and distinct from `admin`
    ///   and from this contract; otherwise `InvalidDisputeContract`.
    pub fn init(env: Env, admin: Address, dispute_contract: Address) -> Result<(), EscrowError> {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(EscrowError::AlreadyInitialized);
        }
        Self::validate_dispute_contract(&env, &admin, &dispute_contract)?;
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::DisputeContract, &dispute_contract);
        env.storage().instance().set(
            &DataKey::DisputeTimeoutSeconds,
            &DEFAULT_DISPUTE_TIMEOUT_SECONDS,
        );
        Self::extend_instance(&env);
        Ok(())
    }

    /// Set the dispute timeout in seconds. Admin only; the value must be positive.
    pub fn set_dispute_timeout(env: Env, timeout_seconds: u64) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        if timeout_seconds == 0 {
            return Err(EscrowError::InvalidDisputeTimeout);
        }
        env.storage()
            .instance()
            .set(&DataKey::DisputeTimeoutSeconds, &timeout_seconds);
        Self::extend_instance(&env);
        Ok(())
    }

    /// Set the refundable dispute bond in token base units. Admin only.
    /// A zero bond disables the bond requirement.
    pub fn set_dispute_bond(env: Env, bond_amount: i128) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        if bond_amount < 0 {
            return Err(EscrowError::InvalidDisputeBond);
        }
        let old_bond: i128 = env
            .storage()
            .instance()
            .get(&DataKey::DisputeBondAmount)
            .unwrap_or(DEFAULT_DISPUTE_BOND);
        env.storage()
            .instance()
            .set(&DataKey::DisputeBondAmount, &bond_amount);
        Self::extend_instance(&env);
        DisputeBondUpdated {
            admin,
            old_bond,
            new_bond: bond_amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Set the maximum number of concurrently open disputes per address.
    /// Admin only. Zero disables the limit.
    pub fn set_max_active_disputes(env: Env, limit: u32) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        let old_limit: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxActiveDisputes)
            .unwrap_or(DEFAULT_MAX_ACTIVE_DISPUTES);
        env.storage()
            .instance()
            .set(&DataKey::MaxActiveDisputes, &limit);
        Self::extend_instance(&env);
        DisputeLimitUpdated {
            admin,
            old_limit,
            new_limit: limit,
        }
        .publish(&env);
        Ok(())
    }

    /// Forfeit the dispute bond of a `Disputed` escrow to `recipient` (admin
    /// only). Used when a dispute is deemed frivolous: the bond is distributed
    /// instead of refunded, and the later resolve/timeout still decrements the
    /// initiator's active-dispute count without paying the bond twice.
    pub fn forfeit_dispute_bond(
        env: Env,
        escrow_id: u64,
        recipient: Address,
    ) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        let escrow = Self::load(&env, escrow_id)?;
        if escrow.status != EscrowStatus::Disputed {
            return Err(EscrowError::InvalidStatus);
        }
        let bond = Self::load_dispute_bond(&env, escrow_id);
        if bond <= 0 {
            return Err(EscrowError::NoDisputeBond);
        }
        // Effect before interaction: zero the recorded bond.
        let bond_key = DataKey::DisputeBond(escrow_id);
        env.storage().persistent().remove(&bond_key);
        Self::extend_instance(&env);
        token::Client::new(&env, &escrow.token).transfer(
            &env.current_contract_address(),
            &recipient,
            &bond,
        );
        DisputeBondForfeited {
            escrow_id,
            recipient,
            amount: bond,
        }
        .publish(&env);
        Ok(())
    }

    /// Step 1 of a two-step rotation: propose a new dispute contract. Admin only.
    ///
    /// The change does not take effect immediately. It can be applied with
    /// [`apply_dispute_contract`] once [`DISPUTE_CONTRACT_TIMELOCK_SECONDS`]
    /// have passed, and cancelled any time before then with
    /// [`cancel_dispute_contract_change`]. Proposing again replaces any pending
    /// proposal and restarts the timelock.
    pub fn set_dispute_contract(env: Env, dispute_contract: Address) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        Self::validate_dispute_contract(&env, &admin, &dispute_contract)?;
        let effective_at = env
            .ledger()
            .timestamp()
            .checked_add(DISPUTE_CONTRACT_TIMELOCK_SECONDS)
            .ok_or(EscrowError::Overflow)?;
        env.storage().instance().set(
            &DataKey::PendingDisputeContract,
            &PendingDisputeContract {
                new_contract: dispute_contract.clone(),
                effective_at,
            },
        );
        Self::extend_instance(&env);

        DisputeContractProposed {
            admin,
            new_contract: dispute_contract,
            effective_at,
        }
        .publish(&env);
        Ok(())
    }

    /// Step 2 of a two-step rotation: apply the pending dispute contract once
    /// the timelock has elapsed. Admin only.
    pub fn apply_dispute_contract(env: Env) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        let pending: PendingDisputeContract = env
            .storage()
            .instance()
            .get(&DataKey::PendingDisputeContract)
            .ok_or(EscrowError::NoPendingDisputeContract)?;
        if env.ledger().timestamp() < pending.effective_at {
            return Err(EscrowError::DisputeContractTimelockActive);
        }
        let old_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::DisputeContract)
            .ok_or(EscrowError::NotInitialized)?;
        env.storage()
            .instance()
            .set(&DataKey::DisputeContract, &pending.new_contract);
        env.storage()
            .instance()
            .remove(&DataKey::PendingDisputeContract);
        Self::extend_instance(&env);

        DisputeContractUpdated {
            admin,
            old_contract,
            new_contract: pending.new_contract,
        }
        .publish(&env);
        Ok(())
    }

    /// Cancel a pending dispute-contract rotation. Admin only.
    pub fn cancel_dispute_contract_change(env: Env) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        let pending: PendingDisputeContract = env
            .storage()
            .instance()
            .get(&DataKey::PendingDisputeContract)
            .ok_or(EscrowError::NoPendingDisputeContract)?;
        env.storage()
            .instance()
            .remove(&DataKey::PendingDisputeContract);
        Self::extend_instance(&env);

        DisputeContractCancelled {
            admin,
            cancelled_contract: pending.new_contract,
        }
        .publish(&env);
        Ok(())
    }

    /// Upgrade the contract to a new WASM binary. Admin only.
    ///
    /// `new_wasm_hash` must be the hash of bytecode already installed on the
    /// network (`stellar contract install`); the host traps if it is unknown. The
    /// contract address, instance and persistent storage are kept, so active
    /// escrows and the funds they hold survive the upgrade. The new code takes
    /// effect from the next invocation, not within this call.
    ///
    /// The admin should be a multisig account: this entry point controls all
    /// held funds. Pausing first (`pause`) is advisable for a non-trivial upgrade.
    pub fn set_code(env: Env, new_wasm_hash: BytesN<32>) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(new_wasm_hash.clone()));
        Self::extend_instance(&env);

        CodeUpdated {
            admin,
            new_wasm_hash,
        }
        .publish(&env);
        Ok(())
    }

    /// Pause or resume escrow operations. Admin only.
    pub fn pause(env: Env) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
        Self::extend_instance(&env);
        Ok(())
    }

    pub fn unpause(env: Env) -> Result<(), EscrowError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)?;
        admin.require_auth();
        env.storage().instance().set(&DataKey::Paused, &false);
        Self::extend_instance(&env);
        Ok(())
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Create a new escrow job.
    ///
    /// # Arguments
    /// - `client`     – party funding the job
    /// - `freelancer` – party delivering the work
    /// - `token`      – SAC-compatible token address (e.g. USDC)
    /// - `milestones` – ordered list of milestones; each amount must be > 0
    /// - `expiry`     – unix timestamp safety deadline, must be in the future and
    ///   no more than [`MAX_ESCROW_DURATION_SECONDS`] (365 days) ahead. Both
    ///   bounds fail with `InvalidExpiry`.
    ///
    /// Returns the new escrow ID.
    pub fn create(
        env: Env,
        client: Address,
        freelancer: Address,
        token: Address,
        milestones: Vec<Milestone>,
        expiry: u64,
    ) -> Result<u64, EscrowError> {
        Self::require_not_paused(&env)?;
        client.require_auth();

        if milestones.is_empty() {
            return Err(EscrowError::InvalidMilestones);
        }
        if milestones.len() > MAX_MILESTONES {
            return Err(EscrowError::TooManyMilestones);
        }
        if client == freelancer {
            return Err(EscrowError::InvalidCounterparty);
        }
        let now = env.ledger().timestamp();
        if expiry <= now {
            return Err(EscrowError::InvalidExpiry);
        }
        // Upper bound: a deadline far enough out that `reclaim_expired` can
        // never realistically run would defeat the expiry safety net.
        let max_expiry = now
            .checked_add(MAX_ESCROW_DURATION_SECONDS)
            .ok_or(EscrowError::Overflow)?;
        if expiry > max_expiry {
            return Err(EscrowError::InvalidExpiry);
        }

        let mut total_amount: i128 = 0;
        for m in milestones.iter() {
            if m.amount <= 0 {
                return Err(EscrowError::ZeroAmount);
            }
            total_amount = total_amount
                .checked_add(m.amount)
                .ok_or(EscrowError::Overflow)?;
        }

        let id = Self::next_id(&env)?;
        let escrow = EscrowData {
            client,
            freelancer,
            token,
            total_amount,
            milestones,
            status: EscrowStatus::Created,
            created_at: env.ledger().timestamp(),
            expiry,
        };
        Self::save(&env, id, &escrow);

        Created {
            client: escrow.client.clone(),
            escrow_id: id,
            freelancer: escrow.freelancer.clone(),
            total_amount: escrow.total_amount,
        }
        .publish(&env);
        Ok(id)
    }

    /// Replace the milestone breakdown while the escrow is still unfunded.
    ///
    /// Only allowed in `Created` state (before any money moves) and only for the
    /// client. Re-runs the same validation as [`create`] and recomputes the
    /// stored `total_amount`.
    pub fn update_milestones(
        env: Env,
        escrow_id: u64,
        milestones: Vec<Milestone>,
    ) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        // Funds are already committed once the escrow is Active.
        if escrow.status != EscrowStatus::Created {
            return Err(EscrowError::InvalidStatus);
        }
        // An expired escrow can never be funded (see `fund`), so refuse to
        // mutate its milestones either. Same `>=` boundary as the fund check.
        if env.ledger().timestamp() >= escrow.expiry {
            return Err(EscrowError::InvalidExpiry);
        }
        if milestones.is_empty() {
            return Err(EscrowError::InvalidMilestones);
        }
        if milestones.len() > MAX_MILESTONES {
            return Err(EscrowError::TooManyMilestones);
        }

        let mut total_amount: i128 = 0;
        for m in milestones.iter() {
            if m.amount <= 0 {
                return Err(EscrowError::ZeroAmount);
            }
            total_amount = total_amount
                .checked_add(m.amount)
                .ok_or(EscrowError::Overflow)?;
        }

        let count = milestones.len();
        escrow.milestones = milestones;
        escrow.total_amount = total_amount;
        Self::save(&env, escrow_id, &escrow);

        MilestonesUpdated {
            escrow_id,
            count,
            total_amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Close an unfunded escrow before any money moves.
    ///
    /// Client-only, and only while the escrow is still `Created`. Funded
    /// (`Active`), `Disputed`, `Completed`, `Refunded` and already `Cancelled`
    /// escrows are rejected with [`EscrowError::InvalidStatus`], so this can
    /// never strand or move funds.
    ///
    /// The entry is kept with `status = Cancelled` rather than deleted, so the
    /// escrow id stays resolvable through `get` and off-chain mirrors can
    /// reconcile the closing event against the row they already created. An
    /// expired-but-unfunded escrow can still be cancelled: `fund` refuses it
    /// (`InvalidExpiry`), so cancelling is the only way to close it cleanly.
    pub fn cancel(env: Env, escrow_id: u64) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        if escrow.status != EscrowStatus::Created {
            return Err(EscrowError::InvalidStatus);
        }

        // Effects only: a `Created` escrow holds no funds, so there is no
        // interaction to follow.
        escrow.status = EscrowStatus::Cancelled;
        Self::save(&env, escrow_id, &escrow);

        Cancelled {
            escrow_id,
            client: escrow.client.clone(),
        }
        .publish(&env);
        Ok(())
    }

    /// Client deposits funds, moving escrow from Created to Active.
    pub fn fund(env: Env, escrow_id: u64) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        if escrow.status != EscrowStatus::Created {
            return Err(EscrowError::InvalidStatus);
        }
        if env.ledger().timestamp() >= escrow.expiry {
            return Err(EscrowError::InvalidExpiry);
        }

        // Effects before interaction.
        escrow.status = EscrowStatus::Active;
        Self::save(&env, escrow_id, &escrow);

        // Interaction: move the full amount into this contract.
        let contract = env.current_contract_address();
        token::Client::new(&env, &escrow.token).transfer(
            &escrow.client,
            &contract,
            &escrow.total_amount,
        );

        Funded {
            client: escrow.client.clone(),
            escrow_id,
            amount: escrow.total_amount,
            freelancer: escrow.freelancer.clone(),
        }
        .publish(&env);
        Ok(())
    }

    /// Client approves release of a specific milestone to the freelancer.
    pub fn release_milestone(
        env: Env,
        escrow_id: u64,
        milestone_index: u32,
    ) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        if escrow.status != EscrowStatus::Active {
            return Err(EscrowError::InvalidStatus);
        }
        if milestone_index >= escrow.milestones.len() {
            return Err(EscrowError::MilestoneIndexOutOfBounds);
        }

        let mut milestone = escrow
            .milestones
            .get(milestone_index)
            .ok_or(EscrowError::MilestoneIndexOutOfBounds)?;
        if milestone.released {
            return Err(EscrowError::MilestoneAlreadyReleased);
        }

        // Release whatever is still outstanding on this milestone.
        let amount = milestone
            .amount
            .checked_sub(milestone.released_amount)
            .ok_or(EscrowError::Overflow)?;

        // Effects before interaction.
        milestone.released_amount = milestone.amount;
        milestone.released = true;
        escrow.milestones.set(milestone_index, milestone.clone());

        let all_done = escrow.milestones.iter().all(|m| m.released);
        if all_done {
            escrow.status = EscrowStatus::Completed;
        }
        Self::save(&env, escrow_id, &escrow);

        // Interaction: pay freelancer the remaining amount.
        let contract = env.current_contract_address();
        token::Client::new(&env, &escrow.token).transfer(&contract, &escrow.freelancer, &amount);

        MilestoneReleased {
            escrow_id,
            index: milestone_index,
            amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Release part of a milestone to the freelancer.
    ///
    /// Mirrors [`release_milestone`] (client auth, `Active` only) but pays only
    /// `amount`. The milestone is marked released once its full amount has been
    /// paid; the escrow completes when every milestone is released.
    pub fn release_partial(
        env: Env,
        escrow_id: u64,
        milestone_index: u32,
        amount: i128,
    ) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        if escrow.status != EscrowStatus::Active {
            return Err(EscrowError::InvalidStatus);
        }
        if milestone_index >= escrow.milestones.len() {
            return Err(EscrowError::MilestoneIndexOutOfBounds);
        }
        if amount <= 0 {
            return Err(EscrowError::ZeroAmount);
        }

        let mut milestone = escrow
            .milestones
            .get(milestone_index)
            .ok_or(EscrowError::MilestoneIndexOutOfBounds)?;
        if milestone.released {
            return Err(EscrowError::MilestoneAlreadyReleased);
        }

        let remaining_on_milestone = milestone
            .amount
            .checked_sub(milestone.released_amount)
            .ok_or(EscrowError::Overflow)?;
        if amount > remaining_on_milestone {
            return Err(EscrowError::AmountExceedsMilestone);
        }

        // Effects before interaction.
        milestone.released_amount = milestone
            .released_amount
            .checked_add(amount)
            .ok_or(EscrowError::Overflow)?;
        if milestone.released_amount == milestone.amount {
            milestone.released = true;
        }
        escrow.milestones.set(milestone_index, milestone);

        let all_done = escrow.milestones.iter().all(|m| m.released);
        if all_done {
            escrow.status = EscrowStatus::Completed;
        }
        Self::save(&env, escrow_id, &escrow);

        // Interaction: pay the freelancer.
        let contract = env.current_contract_address();
        token::Client::new(&env, &escrow.token).transfer(&contract, &escrow.freelancer, &amount);

        MilestoneReleased {
            escrow_id,
            index: milestone_index,
            amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Either party can open a dispute, freezing the escrow.
    /// Resolution is handled by the dispute contract registered in `init`.
    pub fn open_dispute(env: Env, escrow_id: u64, initiator: Address) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        initiator.require_auth();

        if escrow.status != EscrowStatus::Active {
            return Err(EscrowError::InvalidStatus);
        }
        if initiator != escrow.client && initiator != escrow.freelancer {
            return Err(EscrowError::Unauthorized);
        }

        // Anti-griefing limit (#520): count currently open disputes initiated by
        // this address (0 = unlimited). Checked before any state change.
        let limit: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxActiveDisputes)
            .unwrap_or(DEFAULT_MAX_ACTIVE_DISPUTES);
        let active = Self::load_active_count(&env, &initiator);
        if limit > 0 && active >= limit {
            return Err(EscrowError::DisputeLimitReached);
        }

        // Refundable bond (#520): check balance before effects, then move the
        // bond into escrow alongside the frozen milestone funds.
        let bond: i128 = env
            .storage()
            .instance()
            .get(&DataKey::DisputeBondAmount)
            .unwrap_or(DEFAULT_DISPUTE_BOND);
        let token = token::Client::new(&env, &escrow.token);
        if bond > 0 && token.balance(&initiator) < bond {
            return Err(EscrowError::InsufficientDisputeBond);
        }

        // Effects before interactions.
        escrow.status = EscrowStatus::Disputed;
        Self::save(&env, escrow_id, &escrow);

        // Timelock: if the panel never rules, the client can reclaim after this.
        // The fallback preserves the default for instances initialized before
        // this setting was added.
        let timeout_seconds: u64 = env
            .storage()
            .instance()
            .get(&DataKey::DisputeTimeoutSeconds)
            .unwrap_or(DEFAULT_DISPUTE_TIMEOUT_SECONDS);
        let deadline = env
            .ledger()
            .timestamp()
            .checked_add(timeout_seconds)
            .ok_or(EscrowError::Overflow)?;
        let deadline_key = DataKey::DisputeDeadline(escrow_id);
        env.storage().persistent().set(&deadline_key, &deadline);
        env.storage()
            .persistent()
            .extend_ttl(&deadline_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        Self::store_dispute_bond(&env, escrow_id, &initiator, bond);
        Self::set_active_count(&env, &initiator, active + 1)?;

        if bond > 0 {
            token.transfer(&initiator, env.current_contract_address(), &bond);
        }

        DisputeOpened {
            escrow_id,
            initiator,
            bond_amount: bond,
        }
        .publish(&env);
        Ok(())
    }

    /// Refund the client from a `Disputed` escrow once the dispute timelock has
    /// passed with no ruling. Only unreleased milestones are refunded.
    ///
    /// This is an escape hatch for an unavailable or malicious panel. Since it
    /// moves the escrow to `Refunded`, a late `resolve` is rejected (status is no
    /// longer `Disputed`), so funds cannot be paid out twice.
    pub fn reclaim_after_dispute_timeout(env: Env, escrow_id: u64) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        if escrow.status != EscrowStatus::Disputed {
            return Err(EscrowError::InvalidStatus);
        }

        let deadline =
            Self::load_dispute_deadline(&env, escrow_id).ok_or(EscrowError::NotInitialized)?;
        if env.ledger().timestamp() <= deadline {
            return Err(EscrowError::DisputeTimeoutNotReached);
        }

        let unreleased = Self::remaining(&escrow)?;
        let (initiator, bond) = Self::take_dispute_bond(&env, escrow_id);
        Self::release_active_count(&env, &initiator);

        // Effects before interaction: settle every unreleased milestone so no
        // milestone looks payable after the terminal refund.
        let refunded_milestones = Self::settle_refunded_milestones(&mut escrow)?;
        escrow.status = EscrowStatus::Refunded;
        Self::save(&env, escrow_id, &escrow);

        let contract = env.current_contract_address();
        let token = token::Client::new(&env, &escrow.token);
        if unreleased > 0 {
            token.transfer(&contract, &escrow.client, &unreleased);
        }
        if bond > 0 {
            token.transfer(&contract, &initiator, &bond);
            DisputeBondRefunded {
                escrow_id,
                initiator,
                amount: bond,
            }
            .publish(&env);
        }

        for (index, amount) in refunded_milestones.iter() {
            MilestoneRefunded {
                escrow_id,
                index: *index,
                amount: *amount,
            }
            .publish(&env);
        }

        Refunded {
            escrow_id,
            client: escrow.client.clone(),
            amount: unreleased,
        }
        .publish(&env);
        Ok(())
    }

    /// Called by the dispute contract to distribute the frozen funds.
    ///
    /// Both shares must be non-negative and sum exactly to the amount still held
    /// in escrow (the sum of unreleased milestones); otherwise the call fails with
    /// [`EscrowError::InvalidShares`]. This prevents both over-payment and funds
    /// being stranded in the contract.
    pub fn resolve(
        env: Env,
        escrow_id: u64,
        client_share: i128,
        freelancer_share: i128,
    ) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        // Only the registered dispute contract may resolve.
        let dispute_contract: Address = env
            .storage()
            .instance()
            .get(&DataKey::DisputeContract)
            .ok_or(EscrowError::NotInitialized)?;
        dispute_contract.require_auth();

        let mut escrow = Self::load(&env, escrow_id)?;
        if escrow.status != EscrowStatus::Disputed {
            return Err(EscrowError::InvalidStatus);
        }
        validate_resolution_split(Self::remaining(&escrow)?, client_share, freelancer_share)?;
        let (initiator, bond) = Self::take_dispute_bond(&env, escrow_id);
        Self::release_active_count(&env, &initiator);

        // Effects before interaction: mark every milestone fully released and complete.
        for i in 0..escrow.milestones.len() {
            let mut m = escrow
                .milestones
                .get(i)
                .ok_or(EscrowError::MilestoneIndexOutOfBounds)?;
            m.released = true;
            m.released_amount = m.amount;
            escrow.milestones.set(i, m);
        }
        escrow.status = EscrowStatus::Completed;
        Self::save(&env, escrow_id, &escrow);

        // Interaction: distribute the milestone funds plus any refundable bond.
        let token = token::Client::new(&env, &escrow.token);
        let contract = env.current_contract_address();
        if client_share > 0 {
            token.transfer(&contract, &escrow.client, &client_share);
        }
        if freelancer_share > 0 {
            token.transfer(&contract, &escrow.freelancer, &freelancer_share);
        }
        if bond > 0 {
            token.transfer(&contract, &initiator, &bond);
            DisputeBondRefunded {
                escrow_id,
                initiator,
                amount: bond,
            }
            .publish(&env);
        }

        Resolved {
            escrow_id,
            client_share,
            freelancer_share,
        }
        .publish(&env);
        Ok(())
    }

    /// Refund the client if the escrow has passed its safety expiry with no
    /// completion. Only unreleased milestones are refunded.
    pub fn reclaim_expired(env: Env, escrow_id: u64) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        if escrow.status != EscrowStatus::Active {
            return Err(EscrowError::InvalidStatus);
        }
        if env.ledger().timestamp() <= escrow.expiry {
            return Err(EscrowError::NotExpired);
        }

        let unreleased = Self::remaining(&escrow)?;

        // Effects before interaction: settle every unreleased milestone so no
        // milestone looks payable after the terminal refund.
        let refunded_milestones = Self::settle_refunded_milestones(&mut escrow)?;
        escrow.status = EscrowStatus::Refunded;
        Self::save(&env, escrow_id, &escrow);

        if unreleased > 0 {
            let contract = env.current_contract_address();
            token::Client::new(&env, &escrow.token).transfer(
                &contract,
                &escrow.client,
                &unreleased,
            );
        }

        for (index, amount) in refunded_milestones.iter() {
            MilestoneRefunded {
                escrow_id,
                index: *index,
                amount: *amount,
            }
            .publish(&env);
        }

        Refunded {
            escrow_id,
            client: escrow.client.clone(),
            amount: unreleased,
        }
        .publish(&env);
        Ok(())
    }

    /// Client reclaims the unreleased remainder of a single overdue milestone.
    ///
    /// A milestone carries its own `deadline` (unix seconds). Once that has
    /// passed with the milestone still unpaid, the client can take back just
    /// that milestone's remainder and leave the rest of the escrow running —
    /// the per-milestone counterpart to [`reclaim_expired`], which cannot be
    /// used while the escrow-level `expiry` is still in the future.
    ///
    /// Only `Active` escrows are eligible: `Created` holds no funds and
    /// `Disputed` is frozen for the panel. The milestone must not already be
    /// released, and its `deadline` must be a real one (`> 0`): a milestone
    /// without a deadline can never be overdue, so `NotExpired` is returned for
    /// that case too.
    ///
    /// # Partial-release protection
    /// Only `amount - released_amount` is refunded, and the milestone is then
    /// marked fully released, so the remainder can neither be paid out to the
    /// freelancer later nor refunded a second time. If this settles the last
    /// outstanding milestone the escrow moves to `Refunded` — the same terminal
    /// state `reclaim_expired` uses — while funds already released stay with the
    /// freelancer.
    ///
    /// [`reclaim_expired`]: EscrowContract::reclaim_expired
    pub fn reclaim_milestone(
        env: Env,
        escrow_id: u64,
        milestone_index: u32,
    ) -> Result<(), EscrowError> {
        Self::require_not_paused(&env)?;
        let mut escrow = Self::load(&env, escrow_id)?;
        escrow.client.require_auth();

        if escrow.status != EscrowStatus::Active {
            return Err(EscrowError::InvalidStatus);
        }
        if milestone_index >= escrow.milestones.len() {
            return Err(EscrowError::MilestoneIndexOutOfBounds);
        }

        let mut milestone = escrow
            .milestones
            .get(milestone_index)
            .ok_or(EscrowError::MilestoneIndexOutOfBounds)?;
        if milestone.released {
            return Err(EscrowError::MilestoneAlreadyReleased);
        }
        // A milestone with no deadline is never overdue; neither is one whose
        // deadline has not passed yet (`ledger.timestamp() > deadline`, the same
        // strict comparison `reclaim_expired` uses for the escrow expiry).
        if milestone.deadline == 0 || env.ledger().timestamp() <= milestone.deadline {
            return Err(EscrowError::NotExpired);
        }

        let amount = milestone
            .amount
            .checked_sub(milestone.released_amount)
            .ok_or(EscrowError::Overflow)?;

        // Effects before interaction: refund the remainder and retire the
        // milestone, so neither the release nor a second reclaim can move this
        // portion of the funds again.
        milestone.released_amount = milestone.amount;
        milestone.released = true;
        escrow.milestones.set(milestone_index, milestone);

        let all_settled = escrow.milestones.iter().all(|m| m.released);
        if all_settled {
            escrow.status = EscrowStatus::Refunded;
        }
        Self::save(&env, escrow_id, &escrow);

        if amount > 0 {
            let contract = env.current_contract_address();
            token::Client::new(&env, &escrow.token).transfer(&contract, &escrow.client, &amount);
        }

        MilestoneReclaimed {
            escrow_id,
            index: milestone_index,
            amount,
        }
        .publish(&env);
        Ok(())
    }

    /// Read escrow state (view).
    pub fn get(env: Env, escrow_id: u64) -> Result<EscrowData, EscrowError> {
        Self::load(&env, escrow_id)
    }

    /// Read the dispute timelock deadline for an escrow (view).
    ///
    /// Refreshes the entry's TTL as it reads it: the deadline is written only
    /// once, in `open_dispute`, so a dispute that stays open while it is only
    /// queried would let the entry archive and strand the client's timelock
    /// escape hatch (`reclaim_after_dispute_timeout`).
    pub fn dispute_deadline(env: Env, escrow_id: u64) -> Result<u64, EscrowError> {
        Self::load_dispute_deadline(&env, escrow_id).ok_or(EscrowError::NotFound)
    }

    /// Read the configured admin address (view).
    pub fn get_admin(env: Env) -> Result<Address, EscrowError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(EscrowError::NotInitialized)
    }

    /// Read the configured dispute contract (view).
    pub fn dispute_contract(env: Env) -> Result<Address, EscrowError> {
        env.storage()
            .instance()
            .get(&DataKey::DisputeContract)
            .ok_or(EscrowError::NotInitialized)
    }

    /// Read the pending dispute-contract rotation, if any (view).
    pub fn pending_dispute_contract(env: Env) -> Option<PendingDisputeContract> {
        env.storage()
            .instance()
            .get(&DataKey::PendingDisputeContract)
    }

    /// Read the configured dispute timeout in seconds (view).
    pub fn dispute_timeout_seconds(env: Env) -> Result<u64, EscrowError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(EscrowError::NotInitialized);
        }
        Ok(env
            .storage()
            .instance()
            .get(&DataKey::DisputeTimeoutSeconds)
            .unwrap_or(DEFAULT_DISPUTE_TIMEOUT_SECONDS))
    }

    /// Read the configured refundable dispute bond in token base units (view).
    pub fn dispute_bond(env: Env) -> Result<i128, EscrowError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(EscrowError::NotInitialized);
        }
        Ok(env
            .storage()
            .instance()
            .get(&DataKey::DisputeBondAmount)
            .unwrap_or(DEFAULT_DISPUTE_BOND))
    }

    /// Read the configured max concurrently open disputes per address (view).
    pub fn max_active_disputes(env: Env) -> Result<u32, EscrowError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(EscrowError::NotInitialized);
        }
        Ok(env
            .storage()
            .instance()
            .get(&DataKey::MaxActiveDisputes)
            .unwrap_or(DEFAULT_MAX_ACTIVE_DISPUTES))
    }

    /// Read how many disputes an address currently has open (view).
    pub fn active_dispute_count(env: Env, address: Address) -> Result<u32, EscrowError> {
        if !env.storage().instance().has(&DataKey::Admin) {
            return Err(EscrowError::NotInitialized);
        }
        Ok(Self::load_active_count(&env, &address))
    }

    /// Read the bond currently held for an escrow (view).
    pub fn get_dispute_bond(env: Env, escrow_id: u64) -> Result<i128, EscrowError> {
        Self::load(&env, escrow_id)?;
        Ok(Self::load_dispute_bond(&env, escrow_id))
    }

    // -----------------------------------------------------------------------
    // Internal helpers
    // -----------------------------------------------------------------------

    /// Reject dispute-contract addresses that could never authorise `resolve`
    /// (accounts, the zero contract address) or that are privileged/self
    /// addresses (the admin, this escrow contract).
    fn validate_dispute_contract(
        env: &Env,
        admin: &Address,
        dispute_contract: &Address,
    ) -> Result<(), EscrowError> {
        if dispute_contract == admin || *dispute_contract == env.current_contract_address() {
            return Err(EscrowError::InvalidDisputeContract);
        }
        let strkey = dispute_contract.to_string();
        if strkey.len() != STRKEY_LEN {
            return Err(EscrowError::InvalidDisputeContract);
        }
        let mut buf = [0u8; STRKEY_LEN as usize];
        strkey.copy_into_slice(&mut buf);
        // Contract strkeys start with 'C'; account strkeys ('G') cannot be a
        // contract and so can never be a dispute contract.
        if buf[0] != b'C' {
            return Err(EscrowError::InvalidDisputeContract);
        }
        if *dispute_contract == Address::from_str(env, ZERO_CONTRACT_STRKEY) {
            return Err(EscrowError::InvalidDisputeContract);
        }
        Ok(())
    }

    /// Mark every unreleased milestone as settled (fully released) and return
    /// the `(index, refunded_amount)` pairs for the milestones that were
    /// settled by this refund, so callers can emit per-milestone events.
    ///
    /// Mirrors `reclaim_milestone`: the milestone's `released_amount` is set to
    /// its full `amount` and `released` is set to `true`, so the remainder can
    /// neither be released to the freelancer nor reclaimed a second time.
    fn settle_refunded_milestones(
        escrow: &mut EscrowData,
    ) -> Result<Vec<(u32, i128)>, EscrowError> {
        let mut refunded: Vec<(u32, i128)> = Vec::new(&escrow.milestones.env());
        for i in 0..escrow.milestones.len() {
            let mut m = escrow
                .milestones
                .get(i)
                .ok_or(EscrowError::MilestoneIndexOutOfBounds)?;
            if m.released {
                continue;
            }
            let remainder = m
                .amount
                .checked_sub(m.released_amount)
                .ok_or(EscrowError::Overflow)?;
            m.released_amount = m.amount;
            m.released = true;
            escrow.milestones.set(i, m);
            refunded.push_back((i, remainder));
        }
        Ok(refunded)
    }

    /// Sum of amounts still unpaid across all milestones (funds still held).
    fn remaining(escrow: &EscrowData) -> Result<i128, EscrowError> {
        let mut total: i128 = 0;
        for m in escrow.milestones.iter() {
            let unpaid = m
                .amount
                .checked_sub(m.released_amount)
                .ok_or(EscrowError::Overflow)?;
            total = total.checked_add(unpaid).ok_or(EscrowError::Overflow)?;
        }
        Ok(total)
    }

    fn load_active_count(env: &Env, address: &Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::ActiveDisputeCount(address.clone()))
            .unwrap_or(0)
    }

    fn set_active_count(env: &Env, address: &Address, count: u32) -> Result<(), EscrowError> {
        let key = DataKey::ActiveDisputeCount(address.clone());
        if count == 0 {
            env.storage().persistent().remove(&key);
        } else {
            env.storage().persistent().set(&key, &count);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        Ok(())
    }

    fn release_active_count(env: &Env, address: &Address) {
        let current = Self::load_active_count(env, address);
        let next = current.saturating_sub(1);
        let key = DataKey::ActiveDisputeCount(address.clone());
        if next == 0 {
            env.storage().persistent().remove(&key);
        } else {
            env.storage().persistent().set(&key, &next);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
    }

    fn store_dispute_bond(env: &Env, escrow_id: u64, initiator: &Address, bond: i128) {
        let initiator_key = DataKey::DisputeInitiator(escrow_id);
        env.storage().persistent().set(&initiator_key, initiator);
        env.storage()
            .persistent()
            .extend_ttl(&initiator_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        let bond_key = DataKey::DisputeBond(escrow_id);
        env.storage().persistent().set(&bond_key, &bond);
        env.storage()
            .persistent()
            .extend_ttl(&bond_key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn load_dispute_bond(env: &Env, escrow_id: u64) -> i128 {
        let key = DataKey::DisputeBond(escrow_id);
        let bond: Option<i128> = env.storage().persistent().get(&key);
        if bond.is_some() {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        bond.unwrap_or(0)
    }

    /// Remove and return the initiator/bond for an escrow leaving `Disputed`.
    fn take_dispute_bond(env: &Env, escrow_id: u64) -> (Address, i128) {
        let bond = Self::load_dispute_bond(env, escrow_id);
        let initiator_key = DataKey::DisputeInitiator(escrow_id);
        let initiator: Option<Address> = env.storage().persistent().get(&initiator_key);
        env.storage().persistent().remove(&initiator_key);
        let bond_key = DataKey::DisputeBond(escrow_id);
        env.storage().persistent().remove(&bond_key);
        // Instances initialized before this feature have no stored initiator;
        // fall back to the client (historically the default dispute opener).
        let escrow: Option<EscrowData> =
            env.storage().persistent().get(&DataKey::Escrow(escrow_id));
        let fallback = escrow
            .map(|e| e.client)
            .unwrap_or_else(|| env.current_contract_address());
        (initiator.unwrap_or(fallback), bond)
    }

    /// Read `DataKey::DisputeDeadline(id)`, refreshing its TTL when present.
    ///
    /// `extend_ttl` is skipped for missing entries instead of being called
    /// blindly, so callers may read before a dispute is ever opened.
    fn load_dispute_deadline(env: &Env, id: u64) -> Option<u64> {
        let key = DataKey::DisputeDeadline(id);
        let deadline: Option<u64> = env.storage().persistent().get(&key);
        if deadline.is_some() {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        deadline
    }

    fn load(env: &Env, id: u64) -> Result<EscrowData, EscrowError> {
        let escrow: EscrowData = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(id))
            .ok_or(EscrowError::NotFound)?;
        // Keep live escrows from expiring when they are read.
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Escrow(id), TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(escrow)
    }

    fn save(env: &Env, id: u64, escrow: &EscrowData) {
        let key = DataKey::Escrow(id);
        env.storage().persistent().set(&key, escrow);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::extend_instance(env);
    }

    fn extend_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn require_not_paused(env: &Env) -> Result<(), EscrowError> {
        if env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
        {
            return Err(EscrowError::Paused);
        }
        Ok(())
    }

    fn next_id(env: &Env) -> Result<u64, EscrowError> {
        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::Counter)
            .unwrap_or(0u64);
        let next = id.checked_add(1).ok_or(EscrowError::Overflow)?;
        env.storage().instance().set(&DataKey::Counter, &next);
        Ok(id)
    }
}

#[cfg(test)]
mod test;

/// Validate the two payout amounts against the remaining escrow balance.
pub fn validate_resolution_split(
    remaining: i128,
    client_share: i128,
    freelancer_share: i128,
) -> Result<(), EscrowError> {
    if client_share < 0 || freelancer_share < 0 {
        return Err(EscrowError::InvalidShares);
    }
    let total_share = client_share
        .checked_add(freelancer_share)
        .ok_or(EscrowError::Overflow)?;
    if total_share != remaining {
        return Err(EscrowError::InvalidShares);
    }
    Ok(())
}
