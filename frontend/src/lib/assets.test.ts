import { describe, expect, it } from "vitest";
import {
  CANONICAL_TESTNET_USDC_CONTRACT_ID,
  CANONICAL_TESTNET_XLM_CONTRACT_ID,
  configuredContractId,
  formatAmount,
  fromBaseUnits,
  getAsset,
  toBaseUnits,
  UnknownAssetError,
} from "./assets";

describe("asset registry", () => {
  it("converts amounts using each asset's decimals", () => {
    expect(toBaseUnits("1.5", getAsset("USDC").decimals)).toBe(15_000_000n);
    expect(toBaseUnits("0.1", getAsset("XLM").decimals)).toBe(1_000_000n);
    expect(toBaseUnits(2, getAsset("USDC").decimals)).toBe(20_000_000n);
  });

  it("round-trips base units back to a display amount", () => {
    expect(fromBaseUnits(15_000_000n, 7)).toBeCloseTo(1.5);
  });

  it("looks up assets case-insensitively", () => {
    expect(getAsset("usdc").symbol).toBe("USDC");
  });

  it("rejects an unknown asset", () => {
    expect(() => getAsset("DOGE")).toThrow(UnknownAssetError);
  });
});

describe("exact money arithmetic", () => {
  const decimals = getAsset("USDC").decimals;

  it("sums in base units so the display matches the stored total", () => {
    // Three 0.1 milestones: the float sum is 0.30000000000000004, the exact sum 0.3.
    expect([0.1, 0.1, 0.1].reduce((sum, n) => sum + n, 0)).not.toBe(0.3);
    const total = ["0.1", "0.1", "0.1"].reduce(
      (sum, amount) => sum + toBaseUnits(amount, decimals),
      0n,
    );
    expect(total).toBe(3_000_000n);
    expect(formatAmount(total, decimals)).toBe("0.3");
  });

  it("formats base units without trailing zeros", () => {
    expect(formatAmount(3_000_000n, 7)).toBe("0.3");
    expect(formatAmount(20_000_000n, 7)).toBe("2");
    expect(formatAmount(0n, 7)).toBe("0");
  });
});

describe("strict decimal parsing", () => {
  const MAX_I128 = (1n << 127n) - 1n;

  it("parses amounts for 0, 6, 7, 8 and 18 decimals", () => {
    expect(toBaseUnits("42", 0)).toBe(42n);
    expect(toBaseUnits("1.5", 6)).toBe(1_500_000n);
    expect(toBaseUnits("1.5", 7)).toBe(15_000_000n);
    expect(toBaseUnits("1.5", 8)).toBe(150_000_000n);
    expect(toBaseUnits("1.5", 18)).toBe(1_500_000_000_000_000_000n);
    expect(toBaseUnits("0.000000000000000001", 18)).toBe(1n);
  });

  it("handles leading and trailing zeros exactly", () => {
    expect(toBaseUnits("0001.5000", 7)).toBe(15_000_000n);
    expect(toBaseUnits("0.0000000", 7)).toBe(0n);
    expect(toBaseUnits("000.0000001", 7)).toBe(1n);
    expect(toBaseUnits("100", 7)).toBe(1_000_000_000n);
  });

  it("accepts the maximum i128 boundary and rejects one unit above it", () => {
    const max = MAX_I128.toString();
    expect(toBaseUnits(max, 0)).toBe(MAX_I128);
    expect(() => toBaseUnits((MAX_I128 + 1n).toString(), 0)).toThrow();
    expect(() => toBaseUnits("170141183460469231731687303715884105728", 0)).toThrow();
  });

  it("rejects inputs with more fractional digits than the asset supports", () => {
    expect(() => toBaseUnits("1.00000001", 7)).toThrow();
    expect(() => toBaseUnits("0.0000001", 6)).toThrow();
    expect(() => toBaseUnits("1.1", 0)).toThrow();
    expect(() => toBaseUnits("0.0000000000000000001", 18)).toThrow();
  });

  it("rejects scientific notation and malformed input", () => {
    expect(() => toBaseUnits("1e7", 7)).toThrow();
    expect(() => toBaseUnits("1E-7", 7)).toThrow();
    expect(() => toBaseUnits("1.5e2", 7)).toThrow();
    expect(() => toBaseUnits("", 7)).toThrow();
    expect(() => toBaseUnits(".", 7)).toThrow();
    expect(() => toBaseUnits("1.2.3", 7)).toThrow();
    expect(() => toBaseUnits("abc", 7)).toThrow();
    expect(() => toBaseUnits("-1", 7)).toThrow();
  });

  it("rejects negative amounts", () => {
    expect(() => toBaseUnits("-0.1", 7)).toThrow();
    expect(() => toBaseUnits("-1", 0)).toThrow();
  });

  it("rejects non-finite numbers passed as amounts", () => {
    expect(() => toBaseUnits(Number.NaN, 7)).toThrow();
    expect(() => toBaseUnits(Number.POSITIVE_INFINITY, 7)).toThrow();
  });
});
