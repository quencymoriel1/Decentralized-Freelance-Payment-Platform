import { describe, expect, it } from "vitest";
import { Keypair, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  buildArbitrateArgs,
  buildCancelArgs,
  buildFundArgs,
  buildOpenDisputeArgs,
  buildRaiseArgs,
  buildReclaimArgs,
  buildReclaimDisputeArgs,
  buildReclaimMilestoneArgs,
  buildReleaseMilestoneArgs,
  buildReputationSubmitArgs,
  scAddress,
  scI128,
  scString,
  scU32,
  scU64,
} from "../lib/scval";

/**
 * The ScVal union tag ("scvU32", "scvI128", …). Soroban decodes an entry-point
 * argument against the contract spec by this tag, so a test that only checks the
 * decoded *value* would not catch the bug these helpers exist to prevent.
 */
const tag = (val: xdr.ScVal): string => val.switch().name;

describe("typed ScVal encoders", () => {
  it("names the type explicitly instead of letting the SDK infer it", () => {
    expect(tag(scU32(5))).toBe("scvU32");
    expect(tag(scU64(5n))).toBe("scvU64");
    expect(tag(scI128(5n))).toBe("scvI128");
    // A negative share must stay i128, not become i64.
    expect(tag(scI128(-1n))).toBe("scvI128");
    expect(tag(scAddress(Keypair.random().publicKey()))).toBe("scvAddress");
  });

  it("documents the inference that shipped the bug", () => {
    // `nativeToScVal` picks u64/i64 for plain numbers and bigints — never u32
    // or i128 — which is why every argument goes through the encoders above.
    expect(tag(nativeToScVal(5))).toBe("scvU64");
    expect(tag(nativeToScVal(5n))).toBe("scvU64");
    expect(tag(nativeToScVal(-1))).toBe("scvI64");
  });
});

describe("route argument builders", () => {
  it("buildFundArgs: escrow_id is u64", () => {
    const args = buildFundArgs(7n);
    expect(args.map(tag)).toEqual(["scvU64"]);
    expect(scValToNative(args[0])).toBe(7n);
  });

  it("buildReleaseMilestoneArgs: milestone_index is u32, not the inferred u64", () => {
    const args = buildReleaseMilestoneArgs(7n, 2);
    expect(args.map(tag)).toEqual(["scvU64", "scvU32"]);
    expect(scValToNative(args[0])).toBe(7n);
    expect(scValToNative(args[1])).toBe(2);
    // The same index through the raw helper is a u64, which the contract rejects.
    expect(tag(nativeToScVal(2))).toBe("scvU64");
  });

  it("buildReclaimArgs: escrow_id is u64", () => {
    expect(buildReclaimArgs(7n).map(tag)).toEqual(["scvU64"]);
  });

  it("buildReclaimDisputeArgs: escrow_id is u64 for the dispute-timelock path", () => {
    const args = buildReclaimDisputeArgs(7n);
    expect(args.map(tag)).toEqual(["scvU64"]);
    expect(scValToNative(args[0])).toBe(7n);
  });

  it("buildReclaimMilestoneArgs: milestone_index is u32", () => {
    const args = buildReclaimMilestoneArgs(7n, 1);
    expect(args.map(tag)).toEqual(["scvU64", "scvU32"]);
    expect(scValToNative(args[0])).toBe(7n);
    expect(scValToNative(args[1])).toBe(1);
  });

  it("buildCancelArgs: escrow_id is u64", () => {
    const args = buildCancelArgs(7n);
    expect(args.map(tag)).toEqual(["scvU64"]);
    expect(scValToNative(args[0])).toBe(7n);
  });

  it("buildOpenDisputeArgs: escrow_id is u64 and initiator is an address", () => {
    const initiator = Keypair.random().publicKey();
    const args = buildOpenDisputeArgs(7n, initiator);
    expect(args.map(tag)).toEqual(["scvU64", "scvAddress"]);
    expect(scValToNative(args[1])).toBe(initiator);
  });

  it("buildReputationSubmitArgs: score is u32", () => {
    const rater = Keypair.random().publicKey();
    const ratee = Keypair.random().publicKey();

    const args = buildReputationSubmitArgs(rater, ratee, 7n, 5);

    expect(args.map(tag)).toEqual(["scvAddress", "scvAddress", "scvU64", "scvU32"]);
    expect(scValToNative(args[0])).toBe(rater);
    expect(scValToNative(args[1])).toBe(ratee);
    expect(scValToNative(args[2])).toBe(7n);
    expect(scValToNative(args[3])).toBe(5);
  });

  it("buildRaiseArgs: escrow u64, escrow contract and raiser addresses, reason string", () => {
    const escrowContract = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
    const raisedBy = Keypair.random().publicKey();

    const args = buildRaiseArgs(7n, escrowContract, raisedBy, "Milestone never delivered");

    expect(args.map(tag)).toEqual([
      "scvU64",
      "scvAddress",
      "scvAddress",
      "scvString",
    ]);
    expect(scValToNative(args[0])).toBe(7n);
    // The escrow contract address, not the escrow id: dispute.raise cross-calls
    // it to confirm the escrow is Disputed.
    expect(scValToNative(args[1])).toBe(escrowContract);
    expect(scValToNative(args[2])).toBe(raisedBy);
    expect(scValToNative(args[3])).toBe("Milestone never delivered");
    // A bare string would encode as the same type today, which is exactly why
    // the type is asserted: Symbol would silently decode as a different String.
    expect(tag(scString("x"))).toBe("scvString");
  });

  it("buildArbitrateArgs: both shares are i128", () => {
    const args = buildArbitrateArgs(3n, 25_000_000n, 0n);

    expect(args.map(tag)).toEqual(["scvU64", "scvI128", "scvI128"]);
    expect(scValToNative(args[1])).toBe(25_000_000n);
    expect(scValToNative(args[2])).toBe(0n);
    // A share through the raw helper is a u64, which the contract rejects.
    expect(tag(nativeToScVal(25_000_000n))).toBe("scvU64");
  });
});

describe("monetary ScVal arguments are exact base units", () => {
  const I128_MAX = (1n << 127n) - 1n;
  const I128_MIN = -(1n << 127n);

  it("preserves exact base-unit values at precision boundaries", () => {
    // 0/6/7/8/18-decimal tokens all land on the same i128 path; the encoder
    // must never round-trip through a JS number.
    const boundaries = [
      0n,
      1n,
      10n ** 6n,
      10n ** 7n,
      10n ** 8n,
      10n ** 18n,
      // Beyond Number.MAX_SAFE_INTEGER (2^53 - 1): a float path would corrupt it.
      (1n << 53n) + 1n,
      I128_MAX,
    ];

    for (const amount of boundaries) {
      const args = buildArbitrateArgs(1n, amount, 0n);
      expect(tag(args[1])).toBe("scvI128");
      expect(scValToNative(args[1])).toBe(amount);
    }
  });

  it("encodes the full i128 range without loss", () => {
    expect(scValToNative(scI128(I128_MAX))).toBe(I128_MAX);
    expect(scValToNative(scI128(I128_MIN))).toBe(I128_MIN);
    expect(tag(scI128(I128_MAX))).toBe("scvI128");
    expect(tag(scI128(I128_MIN))).toBe("scvI128");
  });

  it("rejects values outside i128 bounds", () => {
    expect(() => scI128(I128_MAX + 1n)).toThrow(/i128/i);
    expect(() => scI128(I128_MIN - 1n)).toThrow(/i128/i);
    expect(() => buildArbitrateArgs(1n, I128_MAX + 1n, 0n)).toThrow(/i128/i);
  });

  it("rejects non-bigint (Number float) monetary inputs", () => {
    // A JS number cannot represent base units exactly past 2^53 and would
    // silently truncate fractional precision, so it must be refused outright.
    expect(() => scI128(25_000_000 as unknown as bigint)).toThrow();
    expect(() => scI128(1.5 as unknown as bigint)).toThrow();
    expect(() => buildArbitrateArgs(1n, 1.5 as unknown as bigint, 0n)).toThrow();
  });

  it("rejects fractional bigint amounts (invalid precision)", () => {
    // Base units are integers; a fractional bigint is unrepresentable.
    expect(() => scI128(1.5 as unknown as bigint)).toThrow();
    expect(() => scI128(Number.NaN as unknown as bigint)).toThrow();
  });
});
