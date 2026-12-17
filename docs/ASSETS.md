# Payment assets

The escrow contract is asset-agnostic: `create` takes a token address per escrow
and moves that Stellar Asset Contract (SAC). The symbol → SAC mapping lives in
two small registries, one per app:

- `frontend/src/lib/assets.ts` — symbol, contract id (from `VITE_*`, with
  canonical testnet fallbacks), decimals, and the asset's id in the fiat price
  feed (`priceId`, optional).
- `backend/src/lib/assets.ts` — symbol, decimals, and the config key holding the
  contract id.

Both registries declare the same two **supported symbols**, **USDC** and **XLM**.
Both assets use 7 decimals; amounts are always converted with the asset's
`decimals` (never a hardcoded `1e7`).

## Canonical testnet configuration

The testnet profile has an explicit, populated asset story — the default asset
is **USDC**, backed by Circle's canonical testnet SAC, with the native XLM SAC as
the second configured asset:

| Symbol | Role | Canonical SAC (testnet) | Metadata |
|--------|------|----------------------|----------|
| USDC | `DEFAULT_ASSET` on testnet | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` | issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, asset code `USDC`, symbol `USDC`, decimals `7` |
| XLM | Alternative payment asset | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | native SAC, symbol `native`, decimals `7` |

The canonical ids are defined once in [`scripts/lib/canonical-assets.mjs`](../scripts/lib/canonical-assets.mjs)
and are used consistently by:

- [`deployments/testnet.json`](../deployments/testnet.json) (`default_asset`,
  `assets.USDC`, `assets.XLM`, top-level `usdc_contract_id` / `xlm_contract_id`);
- `backend/.env.example`, `docker-compose.yml`, `render.yaml` and
  `frontend/.env.example` / `frontend/Dockerfile` build defaults;
- [`scripts/deploy_testnet.sh`](../scripts/deploy_testnet.sh), which defaults to
  these ids, verifies their on-chain `symbol`/`decimals`, and refuses custom
  overrides unless `ALLOW_CUSTOM_ASSETS=1`;
- [`scripts/preflight.mjs`](../scripts/preflight.mjs) `--profile testnet` and
  [`scripts/verify_deployment.mjs`](../scripts/verify_deployment.mjs), which
  reject a testnet manifest/env that leaves the default asset unconfigured or
  points at a non-canonical testnet SAC.

## Configuration rules (fail fast)

Asset configuration is explicit. The apps do not silently fall back to an
unconfigured token:

- **Backend** (`backend/src/lib/configSchema.ts`) defaults `DEFAULT_ASSET` to
  `USDC`, normalizes it case-insensitively, and requires the matching contract id
  (`USDC_CONTRACT_ID` for `USDC`, `XLM_CONTRACT_ID` for `XLM`) in **every**
  environment. `DEFAULT_ASSET` must be a supported registry symbol, and every
  configured contract id (`ESCROW`, `DISPUTE`, `REPUTATION`, `USDC`, `XLM`) must
  be a valid, distinct `C...` strkey. Invalid config exits at startup before the
  server listens; `npm run preflight` runs the same validation offline.
- **Backend API** rejects writes that reference an asset with no contract id:
  `POST /api/jobs` and the escrow build routes return `400 No contract configured
  for asset <SYMBOL> (<KEY> is empty)`; record-only routes still reject unknown
  symbols.
- **Backend startup / preflight** can also compare on-chain asset metadata:
  `npm run preflight -- --on-chain` (and startup when a deployment record is
  present) simulates the SAC `symbol()`/`decimals()` views and checks them
  against the manifest/env metadata. Drift is fatal in production and warned
  outside it.
- **Frontend** (`frontend/src/lib/assets.ts`) inlines `VITE_*` at build time.
  On the testnet profile (`VITE_NETWORK` unset or `testnet`), an entirely
  unset `VITE_USDC_CONTRACT_ID` / `VITE_XLM_CONTRACT_ID` uses the canonical
  testnet id above; an explicit empty string `VITE_USDC_CONTRACT_ID=` means
  *unconfigured*, and mainnet builds never inherit testnet defaults. `PostJob`
  disables unconfigured options and shows `No contract configured for <SYMBOL>`.
- **Multi-asset consistency**: job creation records the chosen symbol and
  validates it has a contract; escrow build/receipt/activity paths resolve the
  same registry entry and contract id; unknown symbols are rejected with `400`.

## Profiles

### Testnet profile (default)

`STELLAR_NETWORK=testnet`, `DEFAULT_ASSET=USDC`, canonical USDC and XLM SACs (or
at least USDC for the default). This is what `deployments/testnet.json`,
`backend/.env.example`, `docker-compose.yml` and the testnet deploy script
produce. `scripts/deploy_testnet.sh` verifies both SACs' metadata and the full
contract configuration before writing the manifest or env files atomically.

A fresh testnet deployment works with the default asset configured (USDC); no
manual "mock USDC" step is required.

### Local / custom profile

For a local or custom network, configure the asset ids explicitly and select the
profile you intend:

```bash
# Example: XLM-only local/custom deployment
DEFAULT_ASSET=XLM
XLM_CONTRACT_ID=<native SAC for that network>
USDC_CONTRACT_ID=
STELLAR_NETWORK=testnet   # or another supported network name

node scripts/preflight.mjs --env-file backend/.env --profile local
cd backend && npm run preflight
```

With `DEFAULT_ASSET=XLM` the backend requires `XLM_CONTRACT_ID` and leaves USDC
unconfigured; the frontend disables USDC unless `VITE_USDC_CONTRACT_ID` is set.
For a non-canonical testnet deployment, an operator may pass custom SAC ids with
`ALLOW_CUSTOM_ASSETS=1 scripts/deploy_testnet.sh` (the script still verifies the
SACs' on-chain symbol/decimals and the resulting manifest is not treated as the
canonical testnet profile). Mock or newly issued assets are for local/testnet
experiments only — never point a mainnet deployment at them.

## Adding an asset

1. **Frontend** — append an entry to `ASSETS` in `frontend/src/lib/assets.ts`:

   ```ts
   { symbol: "AQUA", contractId: import.meta.env.VITE_AQUA_CONTRACT_ID ?? "", decimals: 7 }
   ```

   and add `VITE_AQUA_CONTRACT_ID=` to `frontend/.env.example` and `.env`.
   Add `priceId` if it should get an approximate fiat figure beside its amounts
   — omit it and the UI shows no estimate, which is fine (see
   `frontend/src/lib/prices.ts`).

2. **Backend** — append an entry to `ASSETS` in `backend/src/lib/assets.ts`:

   ```ts
   AQUA: { symbol: "AQUA", decimals: 7, configKey: "AQUA_CONTRACT_ID" }
   ```

   add the key to the config schema in `backend/src/lib/configSchema.ts`
   (validated as a contract id) and `backend/.env.example`, then configure it in
   the environment. Add it to the deployment manifest assets map and verifier's
   expected metadata if it should be deployable/verified.

3. **Jobs** — `POST /api/jobs` accepts an `asset` symbol (defaults to
   `DEFAULT_ASSET`, `USDC` unless overridden). `GET /api/jobs` returns it, and
   the Dashboard shows the symbol. The `/api/escrow/build/create` route pays in
   the job's asset and rejects any symbol not in the registry or without a
   configured contract id.

## Notes

- Use only well-known SACs; do not add project- or company-specific assets.
- A job's asset is fixed when the job is created; the on-chain escrow token is
  chosen when the transaction is built.
- Receipts and transaction history resolve the asset symbol per job/escrow from
  the stored job asset, and display base-unit amounts using that asset's
  decimals.
- Fiat figures are always estimates: they are rounded, priced from a cached
  public feed, and are never used in any transaction or record.
