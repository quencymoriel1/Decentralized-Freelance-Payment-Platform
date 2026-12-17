import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { MilestoneArg } from "./types";

/** Signed 128-bit integer bounds used by Soroban `i128` values. */
export const I128_MIN = -(2n ** 127n);
export const I128_MAX = 2n ** 127n - 1n;

/** Unsigned 64-bit integer bounds used by Soroban `u64` values. */
export const U64_MAX = 2n ** 64n - 1n;

const DECIMAL_PATTERN = /^[+-]?(?:\d+)(?:\.\d+)?$/;

export type AmountInput = bigint | string;

/**
 * Strictly parse a decimal string into base units for an asset with `decimals`
 * fractional digits. Rejects scientific notation, extra fractional precision,
 * and values outside the i128 range. Never uses JS Number arithmetic.
 */
export function parseDecimalToBaseUnits(
  value: string,
  decimals: number,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`Invalid asset decimals: ${decimals}`);
  }
  if (typeof value !== "string") {
    throw new Error("Amount must be provided as a decimal string");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error("Amount is required");
  }
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid amount "${value}": expected a plain decimal string (no scientific notation)`,
    );
  }
  const negative = trimmed.startsWith("-");
  const unsigned = trimmed.replace(/^[+-]/, "");
  const [wholePart, fracPart = ""] = unsigned.split(".");
  if (fracPart.length > decimals) {
    throw new Error(
      `Amount "${value}" has ${fracPart.length} fractional digits but asset supports ${decimals}`,
    );
  }
  const paddedFrac = fracPart.padEnd(decimals, "0");
  const digits = `${wholePart}${paddedFrac}`.replace(/^0+(?=\d)/, "");
  let baseUnits = BigInt(digits || "0");
  if (negative) {
    baseUnits = -baseUnits;
  }
  if (baseUnits === 0n && options.allowZero === false) {
    throw new Error("Amount must be greater than zero");
  }
  if (baseUnits < 0n && options.allowNegative !== true) {
    throw new Error("Amount must not be negative");
  }
  if (baseUnits < I128_MIN || baseUnits > I128_MAX) {
    throw new Error(`Amount "${value}" exceeds i128 bounds`);
  }
  return baseUnits;
}

/**
 * Resolve a monetary amount to bigint base units. Accepts bigint base units or
 * a strict decimal string parsed with the asset's configured decimals.
 */
export function toBaseUnits(
  amount: AmountInput,
  decimals: number,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): bigint {
  if (typeof amount === "bigint") {
    if (amount === 0n && options.allowZero === false) {
      throw new Error("Amount must be greater than zero");
    }
    if (amount < 0n && options.allowNegative !== true) {
      throw new Error("Amount must not be negative");
    }
    if (amount < I128_MIN || amount > I128_MAX) {
      throw new Error("Amount exceeds i128 bounds");
    }
    return amount;
  }
  return parseDecimalToBaseUnits(amount, decimals, options);
}

export const scAddress = (address: string): xdr.ScVal =>
  Address.fromString(address).toScVal();

export const scU32 = (n: number): xdr.ScVal => {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new Error(`Invalid u32 value: ${n}`);
  }
  return nativeToScVal(n, { type: "u32" });
};

export const scU64 = (n: number | bigint): xdr.ScVal => {
  const value = typeof n === "bigint" ? n : BigInt(n);
  if (value < 0n || value > U64_MAX) {
    throw new Error(`Invalid u64 value: ${n}`);
  }
  return nativeToScVal(value, { type: "u64" });
};

export const scI128 = (n: number | bigint): xdr.ScVal => {
  if (typeof n === "number") {
    throw new Error(
      "scI128 requires bigint base units; JS numbers are not allowed for monetary values",
    );
  }
  if (n < I128_MIN || n > I128_MAX) {
    throw new Error("i128 value out of bounds");
  }
  return nativeToScVal(n, { type: "i128" });
};

/** Encode a monetary amount (bigint base units or strict decimal string) as i128. */
export const scAmount = (
  amount: AmountInput,
  decimals: number,
  options: { allowZero?: boolean; allowNegative?: boolean } = {},
): xdr.ScVal => scI128(toBaseUnits(amount, decimals, options));

export const scString = (value: string): xdr.ScVal =>
  nativeToScVal(value, { type: "string" });

export const scSymbol = (name: string): xdr.ScVal =>
  nativeToScVal(name, { type: "symbol" });

export const scBool = (val: boolean): xdr.ScVal =>
  nativeToScVal(val, { type: "bool" });

/**
 * Encode one milestone as the contract's `Milestone` struct.
 *
 * Map entries are emitted in ascending key order (amount, deadline, released, released_amount)
 * to strictly adhere to the Soroban runtime canonical struct serialization.
 */
export function milestoneToScVal(m: MilestoneArg, decimals: number): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("amount"),
      val: scAmount(m.amount, decimals, { allowZero: false }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("deadline"),
      val: scU64(m.deadline),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("released"),
      val: xdr.ScVal.scvBool(m.released ?? false),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("released_amount"),
      val: scAmount(m.releasedAmount ?? 0n, decimals, { allowZero: true }),
    }),
  ]);
}

/** Encode a list of milestones as the contract's `Vec<Milestone>`. */
export function milestonesToScVal(
  milestones: MilestoneArg[],
  decimals: number,
): xdr.ScVal {
  return xdr.ScVal.scvVec(
    milestones.map((m) => milestoneToScVal(m, decimals)),
  );
}

/** Encode a partial release amount as i128 base units. */
export function releasePartialToScVal(
  amount: AmountInput,
  decimals: number,
): xdr.ScVal {
  return scAmount(amount, decimals, { allowZero: false });
}

/** Encode a dispute share amount as i128 base units. */
export function disputeShareToScVal(
  amount: AmountInput,
  decimals: number,
): xdr.ScVal {
  return scAmount(amount, decimals, { allowZero: true });
}
