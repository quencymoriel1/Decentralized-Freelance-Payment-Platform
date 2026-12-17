# Testnet deployment

The three contracts are deployed to Stellar **testnet** and initialized. These
are testnet-only deployments; never send real funds to them.

The source of truth is the machine-readable manifest
[`../deployments/testnet.json`](../deployments/testnet.json) (schema v2). The
table below is a snapshot of its current contract ids; re-run the deployment
script and verify the manifest instead of hand-editing these values.

| Contract | Contract ID | Explorer |
|----------|-------------|----------|
| escrow | `CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7` | https://lab.stellar.org/r/testnet/contract/CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7 |
| dispute | `CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF` | https://lab.stellar.org/r/testnet/contract/CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF |
| reputation | `CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET` | https://lab.stellar.org/r/testnet/contract/CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET |

- **Network:** testnet (`Test SDF Network ; September 2015`), RPC
  `https://soroban-testnet.stellar.org`, Horizon
  `https://horizon-testnet.stellar.org`.
- **Admin / arbitrator:** `GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B`
  (the panel is `init(admin=admin, arbitrators=[admin], threshold=1)`).
- **Default asset:** USDC. The deployment configures the canonical testnet USDC
  SAC (`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`, symbol
  `USDC`, 7 decimals, issuer
  `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`). The canonical
  native XLM SAC (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`,
  symbol `native`, 7 decimals) is also recorded for XLM-only / local profiles.
  See [`ASSETS.md`](./ASSETS.md) for the full asset configuration story.

The deploy script rejects custom asset ids unless `ALLOW_CUSTOM_ASSETS=1`, so a
fresh testnet deployment always points at the canonical assets above. The
committed manifest records the deployment ids and configuration; the actual
toolchain, wasm path/hash, and transaction/ledger evidence for a given deploy is
captured under its `evidence` section (see [`testnet.example.json`](../deployments/testnet.example.json)
for a complete sample). Whenever `deployments/testnet.json` changes, re-run
`node scripts/verify_deployment.mjs --manifest deployments/testnet.json` and
update the snapshot table above.

## Reproduce a fresh deployment

Prerequisites: Rust stable with the `wasm32v1-none` target, `stellar-cli`
(v25+), Node.js 20+, and a funded testnet identity.

```bash
rustup target add wasm32v1-none
stellar keys generate deployer --network testnet --fund

# Builds, deploys and initializes escrow/dispute/reputation on the canonical
# testnet network + assets, verifies on-chain state, and atomically writes
# deployments/testnet.json, frontend/.env and backend/.env.contracts.
scripts/deploy_testnet.sh
```

The script:

1. Pins the testnet RPC/Horizon endpoints and network passphrase instead of
   relying on the ambient `stellar` network configuration.
2. Captures the source commit, whether the working tree is dirty, the Rust and
   `stellar-cli` versions, wasm paths, and wasm SHA-256 hashes.
3. Deploys the contracts, initializes them
   (`escrow.init(admin, dispute)`,
   `dispute.init(admin, arbitrators=[admin], threshold=1)`,
   `reputation.init(admin, escrow)`), then configures and reads back the
   on-chain state.
4. Records the deploy/init/configure transaction hashes and ledgers, the full
   contract configuration (admin, panel, threshold, dispute timeout, bond,
   active-dispute limit, pause state), and the canonical asset metadata in the
   manifest.
5. Writes outputs atomically (temporary files + rename) and prints a redeploy
   checklist and explorer links.

### Verify the manifest and evidence

```bash
# Offline schema/consistency check of the committed manifest (and complete sample)
node scripts/verify_deployment.mjs --manifest deployments/testnet.json
node scripts/verify_deployment.mjs \
  --manifest deployments/testnet.example.json --profile testnet --require-evidence

# Local preflight against the generated env file and manifest
node scripts/preflight.mjs \
  --env-file backend/.env.contracts \
  --deployments deployments/testnet.json \
  --require-network testnet --profile testnet
```

`verify_deployment.mjs` validates schema version, deterministic network fields,
valid/distinct contract addresses, asset/default-asset consistency, and the
deployment evidence (toolchain, source commit/dirty flag, wasm hashes,
transaction hashes and ledgers). `preflight.mjs` checks the backend contract
ids and network against the manifest; the backend startup preflight additionally
verifies on-chain contract configuration and asset metadata when RPC is
available.

## Exercise the deployment

```bash
scripts/demo_testnet.sh          # pays in the manifest DEFAULT_ASSET (USDC)
scripts/demo_testnet.sh --xlm    # or pay with the native XLM SAC
```

The demo runs `create → fund → release all milestones → status Completed →
submit rating → get_aggregate`, printing transaction results. It uses the
manifest's default asset (`USDC`) and canonical testnet USDC SAC unless told
otherwise; make sure the demo client account holds testnet USDC (or pass
`--xlm` / `TOKEN_CONTRACT_ID=<sac>`).

The dispute path (`open_dispute → raise → approve → arbitrate`) has its own
demo, which asserts the escrow ends `Completed` and the dispute `Resolved`:

```bash
scripts/demo_dispute_testnet.sh
```

## Custom/local assets (not for the committed testnet profile)

The canonical testnet USDC SAC is the default everywhere. If you intentionally
want a different SAC for local experimentation, set `ALLOW_CUSTOM_ASSETS=1` and
pass the contract id explicitly (for example `TOKEN_CONTRACT_ID` to the demo, or
`USDC_CONTRACT_ID` / `XLM_CONTRACT_ID` to the deploy/preflight flow). Configure
the matching ids in both `frontend/.env` (`VITE_USDC_CONTRACT_ID` /
`VITE_XLM_CONTRACT_ID`) and the backend (`USDC_CONTRACT_ID` / `XLM_CONTRACT_ID`,
`DEFAULT_ASSET`). Do not commit custom asset overrides as the testnet profile.

## A note on builds (Soroban SDK v28+)

Soroban SDK v28+ requires:

- the **`wasm32v1-none`** target (not `wasm32-unknown-unknown`), and
- building via **`stellar contract build`** (the SDK build script refuses a
  plain `cargo build` for the wasm target).

Wasm artifacts land in `contracts/target/wasm32v1-none/release/`.
