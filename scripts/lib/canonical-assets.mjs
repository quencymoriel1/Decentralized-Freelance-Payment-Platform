/**
 * Canonical Stellar testnet asset/profile constants shared by deployment,
 * preflight, verification and smoke scripts (issue #552).
 */
export const CANONICAL_TESTNET = {
  network: "testnet",
  networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  defaultAsset: "USDC",
  assets: {
    USDC: {
      contractId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      assetCode: "USDC",
      symbol: "USDC",
      decimals: 7,
      kind: "canonical-testnet-sac",
    },
    XLM: {
      contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      symbol: "native",
      decimals: 7,
      kind: "native-sac",
    },
  },
};

export const ASSET_ENV_KEYS = {
  USDC: "USDC_CONTRACT_ID",
  XLM: "XLM_CONTRACT_ID",
};

export const DEPLOYMENT_ASSET_FIELDS = {
  USDC: "usdc_contract_id",
  XLM: "xlm_contract_id",
};
