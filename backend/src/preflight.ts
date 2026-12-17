import "dotenv/config";
import { formatConfigErrors, parseConfig } from "./lib/configSchema";
import {
  compareContractIds,
  describeFreshness,
  expectedContractSettingsFromConfig,
  loadDeploymentRecord,
  resolveDeploymentsFile,
  verifyContractConfigurationSync,
} from "./lib/contractFreshness";

/**
 * Preflight configuration validator (issue #558).
 *
 * Usage:
 *   npm run preflight                 # validate current environment
 *   npm run preflight -- --on-chain   # also compare env with on-chain settings
 *
 * Exit codes: 0 valid, 1 invalid configuration or drift. Secret values are
 * never printed; only field names and messages appear.
 */
async function main(): Promise<number> {
  const result = parseConfig(process.env);
  if (!result.success) {
    console.error(formatConfigErrors(result));
    return 1;
  }
  const config = result.data;

  const file = resolveDeploymentsFile(process.env);
  const record = file ? loadDeploymentRecord(file) : null;
  const freshness = compareContractIds(
    {
      escrow: config.ESCROW_CONTRACT_ID,
      dispute: config.DISPUTE_CONTRACT_ID,
      reputation: config.REPUTATION_CONTRACT_ID,
    },
    record,
  );
  const warning = describeFreshness(freshness);
  if (warning) console.error(warning);

  if (config.NODE_ENV === "production" && freshness.status === "stale") {
    return 1;
  }

  if (process.argv.includes("--on-chain")) {
    const sync = await verifyContractConfigurationSync({
      ...expectedContractSettingsFromConfig(config, record),
      log: (message) => console.error(message),
    });
    if (sync.status === "drifted") {
      console.error("On-chain contract configuration drift detected.");
      return 1;
    }
    if (sync.status === "unverifiable") {
      console.warn(`On-chain verification skipped: ${sync.reason}`);
    }
  }

  console.log(
    `Configuration valid [${config.NODE_ENV}] — contracts ${freshness.status}${
      freshness.status === "stale" ? " (allowed outside production)" : ""
    }`,
  );
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
