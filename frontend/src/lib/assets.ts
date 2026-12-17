/**
 * assets.ts
 *
 * Data-driven registry of the Stellar Asset Contracts (SACs) a job can be paid
 * in. Each entry maps a symbol to its contract id and decimal places, so adding
 * a new asset is a one-line change plus a `VITE_*_CONTRACT_ID`.
 *
 * Amounts are stored on-chain as integer "base units" (stroops for 7-decimal
 * assets); use `toBaseUnits`/`fromBaseUnits` rather than hardcoding 1e7.
 */

export interface Asset {
  symbol: string;
  /** Contract id of the SAC, injected at build time via Vite env. */
  contractId: string;
  /** Number of decimal places the asset uses, from canonical asset metadata. */
  decimals: number;
  /**
   * This asset's id in the fiat price feed (`lib/prices.ts`). Optional: an
   * asset without one still works everywhere, it just gets no fiat estimate.
   */
  priceId?: string;
}

/**
 * Parse a configured decimal count. Asset decimals are metadata, not a
 * hardcoded assumption: they come from `VITE_<SYMBOL>_DECIMALS` (falling back
 * to the canonical defaults below) and must be a non-negative integer.
 */
function parseDecimals(raw: string | undefined, fallback: number, symbol: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid decimals for ${symbol}: "${raw}" (expected a non-negative integer)`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value > 36) {
    throw new Error(`Invalid decimals for ${symbol}: "${raw}" (out of range)`);
  }
  return value;
}

export const ASSETS: Asset[] = [
  {
    symbol: "USDC",
    contractId: import.meta.env.VITE_USDC_CONTRACT_ID ?? "",
    decimals: parseDecimals(import.meta.env.VITE_USDC_DECIMALS, 7, "USDC"),
    priceId: "usd-coin",
  },
  {
    symbol: "XLM",
    contractId: import.meta.env.VITE_XLM_CONTRACT_ID ?? "",
    decimals: parseDecimals(import.meta.env.VITE_XLM_DECIMALS, 7, "XLM"),
    priceId: "stellar",
  },
];

export class UnknownAssetError extends Error {
  constructor(symbol: string) {
    super(`Unknown asset: ${symbol}`);
    this.name = "UnknownAssetError";
  }
}

/** Look up an asset by symbol (case-insensitive). Throws if unknown. */
export function getAsset(symbol: string): Asset {
  const key = symbol.trim().toUpperCase();
  const asset = ASSETS.find((a) => a.symbol === key);
  if (!asset) throw new UnknownAssetError(symbol);
  return asset;
}

/** Find the registered asset for an on-chain token contract id, if any. */
export function assetForContractId(contractId: string): Asset | null {
  return ASSETS.find((a) => a.contractId && a.contractId === contractId) ?? null;
}

/** Largest magnitude representable by a signed 128-bit integer. */
export const MAX_I128 = (1n << 127n) - 1n;
/** Smallest (most negative) value representable by a signed 128-bit integer. */
export const MIN_I128 = -(1n << 127n);

export class AmountParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmountParseError";
  }
}

const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * Strictly parse a human decimal amount (e.g. `"1.5"`) into integer base units.
 *
 * - Accepts decimal strings only; JS numbers are rejected because they cannot
 *   represent large or high-precision amounts exactly.
 * - Rejects scientific notation (`1e7`), empty input, and malformed decimals.
 * - Rejects inputs with more fractional digits than the asset supports instead
 *   of silently truncating them.
 * - Rejects values outside the signed 128-bit contract range.
 */
export function toBaseUnits(amount: string, decimals: number): bigint {
  if (typeof amount !== "string") {
    throw new AmountParseError("Amount must be provided as a decimal string");
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new AmountParseError(`Invalid asset decimals: ${decimals}`);
  }
  const value = amount.trim();
  if (value === "") {
    throw new AmountParseError("Amount is required");
  }
  if (/[eE]/.test(value)) {
    throw new AmountParseError("Scientific notation is not supported for amounts");
  }
  if (!DECIMAL_RE.test(value)) {
    throw new AmountParseError(`Invalid amount: "${amount}"`);
  }
  const negative = value.startsWith("-");
  const unsigned = value.replace(/^[+-]/, "");
  const [wholeRaw = "", fracRaw = ""] = unsigned.split(".");
  const whole = wholeRaw === "" ? "0" : wholeRaw;
  if (fracRaw.length > decimals) {
    throw new AmountParseError(
      `Amount "${amount}" has ${fracRaw.length} fractional digits; asset supports at most ${decimals}`,
    );
  }
  const padded = fracRaw.padEnd(decimals, "0");
  const raw = BigInt(`${whole}${padded}`);
  const signed = negative ? -raw : raw;
  if (signed > MAX_I128 || signed < MIN_I128) {
    throw new AmountParseError(`Amount "${amount}" exceeds the contract i128 range`);
  }
  return signed;
}

/**
 * Convert integer base units back to a display number.
 *
 * @deprecated Lossy for large values or high-precision assets. Use
 * `formatAmount` (exact decimal string) instead.
 */
export function fromBaseUnits(base: bigint, decimals: number): number {
  return Number(base) / 10 ** decimals;
}

/**
 * Render integer base units as a plain decimal string, exactly.
 *
 * Preferred over `fromBaseUnits` wherever a total is displayed: summing money
 * as JavaScript numbers yields `0.1 + 0.2 = 0.30000000000000004`, and dividing a
 * large `bigint` through `Number` can lose digits. `3000000n` at 7 decimals
 * becomes `"0.3"`, matching the decimal string the API stores and returns.
 */
export function formatAmount(base: bigint, decimals: number): string {
  const negative = base < 0n;
  const digits = (negative ? -base : base).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction =
    decimals > 0 ? digits.slice(digits.length - decimals).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
