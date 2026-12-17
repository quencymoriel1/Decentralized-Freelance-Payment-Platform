/**
 * assets.ts
 *
 * Data-driven registry of the Stellar Asset Contracts (SACs) a job can be paid
 * in. Mirrors `frontend/src/lib/assets.ts`; the contract id is read from config
 * via `configKey`, so adding a new asset is a config entry plus a line here.
 *
 * Kept free of any `config` import so the conversion/registry logic is unit
 * testable without environment variables.
 */

export interface AssetInfo {
  symbol: string;
  /** Number of decimal places the asset uses (from canonical metadata). */
  decimals: number;
  /** Config key holding the SAC contract id. */
  configKey: "USDC_CONTRACT_ID" | "XLM_CONTRACT_ID";
}

/**
 * Canonical asset metadata. Decimals are declared here (and can be overridden
 * via `registerAsset`) rather than being assumed to be 7 everywhere, so tokens
 * with 0/6/8/18 decimals are handled correctly.
 */
export const ASSETS: Record<string, AssetInfo> = {
  USDC: { symbol: "USDC", decimals: 7, configKey: "USDC_CONTRACT_ID" },
  XLM: { symbol: "XLM", decimals: 7, configKey: "XLM_CONTRACT_ID" },
};

/** Maximum number of decimal places we accept for any asset. */
export const MAX_ASSET_DECIMALS = 18;

/** Signed 128-bit integer bounds (Soroban `i128`). */
export const I128_MIN = -(2n ** 127n);
export const I128_MAX = 2n ** 127n - 1n;

export class UnknownAssetError extends Error {
  constructor(symbol: string) {
    super(`Unknown asset: ${symbol}`);
    this.name = "UnknownAssetError";
  }
}

export class AmountValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmountValidationError";
  }
}

/**
 * Register (or override) canonical metadata for an asset. Useful for tests and
 * for assets whose decimals are not 7.
 */
export function registerAsset(info: AssetInfo): void {
  if (!Number.isInteger(info.decimals) || info.decimals < 0 || info.decimals > MAX_ASSET_DECIMALS) {
    throw new AmountValidationError(
      `Invalid decimals for ${info.symbol}: must be an integer between 0 and ${MAX_ASSET_DECIMALS}`,
    );
  }
  ASSETS[info.symbol.trim().toUpperCase()] = { ...info, symbol: info.symbol.trim().toUpperCase() };
}

/** Look up an asset by symbol (case-insensitive). Throws if unknown. */
export function getAsset(symbol: string): AssetInfo {
  const key = symbol.trim().toUpperCase();
  const asset = ASSETS[key];
  if (!asset) throw new UnknownAssetError(symbol);
  return asset;
}

export interface ParseAmountOptions {
  /** Reject zero amounts (default: false). */
  allowZero?: boolean;
  /** Reject negative amounts (default: true). */
  allowNegative?: boolean;
  /** Enforce i128 bounds on the resulting base units (default: true). */
  enforceI128?: boolean;
}

const DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * Strictly parse a decimal string into integer base units for the given number
 * of decimals. Never routes the value through JS floating point.
 *
 * Rejects scientific notation, malformed strings, excess fractional precision
 * (instead of truncating), and (optionally) i128 overflow.
 */
export function parseDecimalToBaseUnits(
  input: string,
  decimals: number,
  options: ParseAmountOptions = {},
): bigint {
  const { allowZero = false, allowNegative = true, enforceI128 = true } = options;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_ASSET_DECIMALS) {
    throw new AmountValidationError(
      `Invalid decimals: must be an integer between 0 and ${MAX_ASSET_DECIMALS}`,
    );
  }
  if (typeof input !== "string") {
    throw new AmountValidationError("Amount must be provided as a decimal string");
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new AmountValidationError("Amount must not be empty");
  }
  if (/[eE]/.test(trimmed)) {
    throw new AmountValidationError("Scientific notation is not allowed for amounts");
  }
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new AmountValidationError(`Invalid amount: ${input}`);
  }

  const negative = trimmed.startsWith("-");
  if (negative && !allowNegative) {
    throw new AmountValidationError("Amount must not be negative");
  }
  const unsigned = trimmed.replace(/^[+-]/, "");
  const [wholeRaw = "", fracRaw = ""] = unsigned.split(".");
  const whole = wholeRaw === "" ? "0" : wholeRaw;
  if (fracRaw.length > decimals) {
    throw new AmountValidationError(
      `Amount has ${fracRaw.length} fractional digits but asset supports at most ${decimals}`,
    );
  }
  const padded = fracRaw + "0".repeat(decimals - fracRaw.length);
  const raw = BigInt(`${whole}${padded}`);
  const value = negative ? -raw : raw;

  if (!allowZero && value === 0n) {
    throw new AmountValidationError("Amount must be greater than zero");
  }
  if (enforceI128 && (value < I128_MIN || value > I128_MAX)) {
    throw new AmountValidationError("Amount exceeds i128 bounds");
  }
  return value;
}

/**
 * Convert a decimal amount into integer base units. Accepts a decimal string
 * or an already-integer base-unit `bigint`. JS `number` inputs are rejected
 * because they cannot represent monetary values without precision loss.
 */
export function toBaseUnits(
  amount: string | bigint,
  decimals: number,
  options: ParseAmountOptions = {},
): bigint {
  if (typeof amount === "bigint") {
    if (!options.allowZero && amount === 0n) {
      throw new AmountValidationError("Amount must be greater than zero");
    }
    if (options.allowNegative === false && amount < 0n) {
      throw new AmountValidationError("Amount must not be negative");
    }
    if (options.enforceI128 !== false && (amount < I128_MIN || amount > I128_MAX)) {
      throw new AmountValidationError("Amount exceeds i128 bounds");
    }
    return amount;
  }
  if (typeof amount === "number") {
    throw new AmountValidationError(
      "Numeric amounts are not supported; pass a decimal string or bigint base units",
    );
  }
  return parseDecimalToBaseUnits(amount, decimals, options);
}

/**
 * The inverse of `toBaseUnits`, as a string for `Decimal` columns (Prisma
 * accepts a numeric string for a `Decimal` field, and a string cannot lose
 * precision the way a JS number can). Trailing zeros are trimmed, so
 * `10_000_000n` at 7 decimals is `"1"`, not `"1.0000000"`.
 */
export function fromBaseUnits(base: bigint, decimals: number): string {
  const negative = base < 0n;
  const digits = (negative ? -base : base).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals) || "0";
  const fraction =
    decimals > 0 ? digits.slice(digits.length - decimals).replace(/0+$/, "") : "";
  const value = fraction ? `${whole}.${fraction}` : whole;
  return negative ? `-${value}` : value;
}

/**
 * Sum decimal amounts exactly, returning the total in the asset's integer base
 * units.
 *
 * Money must never be added as JavaScript numbers: `0.1 + 0.2` is
 * `0.30000000000000004`, and because `Job.totalAmount` is a `DECIMAL(65,30)`
 * column that error is stored verbatim and returned to every client. Converting
 * each amount to base units first — an exact `bigint` — makes the sum exact.
 */
export function sumAmounts(
  amounts: Array<string | bigint>,
  decimals: number,
  options: ParseAmountOptions = {},
): bigint {
  const total = amounts.reduce<bigint>(
    (acc, amount) => acc + toBaseUnits(amount, decimals, options),
    0n,
  );
  if (options.enforceI128 !== false && (total < I128_MIN || total > I128_MAX)) {
    throw new AmountValidationError("Total amount exceeds i128 bounds");
  }
  return total;
}

/**
 * Render an integer base-unit amount as whole units for an asset symbol.
 *
 * Event amounts are stored in base units (stroops) because that is what the
 * contracts emit; a client shows whole units. An unregistered symbol falls back
 * to the raw value rather than guessing decimal places.
 */
export function formatBaseUnitsForAsset(
  base: string | bigint,
  symbol: string | null | undefined,
): string {
  if (!symbol) return String(base);
  let decimals: number;
  try {
    decimals = getAsset(symbol).decimals;
  } catch {
    return String(base);
  }
  try {
    return formatAmount(typeof base === "bigint" ? base : BigInt(base), decimals);
  } catch {
    return String(base);
  }
}

/**
 * Render integer base units as a plain decimal string — the exact form to store
 * in a Prisma `Decimal` column or return to a client. `3000000` at 7 decimals
 * becomes `"0.3"`; trailing fractional zeros are trimmed.
 */
export function formatAmount(base: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_ASSET_DECIMALS) {
    throw new AmountValidationError(
      `Invalid decimals: must be an integer between 0 and ${MAX_ASSET_DECIMALS}`,
    );
  }
  const negative = base < 0n;
  const digits = (negative ? -base : base).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction =
    decimals > 0 ? digits.slice(digits.length - decimals).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
