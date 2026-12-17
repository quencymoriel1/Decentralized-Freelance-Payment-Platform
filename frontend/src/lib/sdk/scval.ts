import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { MilestoneArg } from "./types";

export const scAddress = (address: string): xdr.ScVal =>
  Address.fromString(address).toScVal();

export const scU32 = (n: number): xdr.ScVal =>
  nativeToScVal(n, { type: "u32" });

const U64_MAX = (1n << 64n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

/** Coerce a non-negative integer input to bigint, rejecting JS Number monetary values. */
function toUnsignedBigInt(value: number | bigint, label: string): bigint {
  if (typeof value === "number") {
    throw new TypeError(
      `${label} must be provided as a bigint base-unit value, not a JS number`,
    );
  }
  if (value < 0n) {
    throw new RangeError(`${label} must be non-negative`);
  }
  return value;
}

export const scU64 = (n: number | bigint): xdr.ScVal => {
  const value = toUnsignedBigInt(n, "u64");
  if (value > U64_MAX) {
    throw new RangeError(`u64 value ${value.toString()} exceeds maximum ${U64_MAX.toString()}`);
  }
  return nativeToScVal(value, { type: "u64" });
};

export const scI128 = (n: number | bigint): xdr.ScVal => {
  if (typeof n === "number") {
    throw new TypeError(
      "i128 amount must be provided as a bigint base-unit value, not a JS number",
    );
  }
  if (n < I128_MIN || n > I128_MAX) {
    throw new RangeError(
      `i128 value ${n.toString()} is outside the representable range [${I128_MIN.toString()}, ${I128_MAX.toString()}]`,
    );
  }
  return nativeToScVal(n, { type: "i128" });
};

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
export function milestoneToScVal(m: MilestoneArg): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("amount"),
      val: scI128(m.amount),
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
      val: scI128(m.releasedAmount ?? 0n),
    }),
  ]);
}

/** Encode a list of milestones as the contract's `Vec<Milestone>`. */
export function milestonesToScVal(milestones: MilestoneArg[]): xdr.ScVal {
  return xdr.ScVal.scvVec(milestones.map(milestoneToScVal));
}
