/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import { StrKey } from "@stellar/stellar-sdk";
import {
  collateralAssetSchema,
  contractIdSchema,
  stellarAddressSchema,
  positiveAmountSchema,
  nonNegativeAmountSchema,
  percentageSchema,
  basisPointsSchema,
  isoDateSchema,
  unixTimestampSchema,
  transactionHashSchema,
} from "../../src/schemas";

const validContractId = StrKey.encodeContract(Buffer.alloc(32).fill(1));
const validAddress = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

describe("common schemas", () => {
  it("accepts valid Stellar addresses and contract IDs", () => {
    expect(stellarAddressSchema.safeParse(validAddress).success).toBe(true);
    expect(contractIdSchema.safeParse(validContractId).success).toBe(true);
  });

  it("rejects G accounts and malformed contract IDs", () => {
    expect(contractIdSchema.safeParse(validAddress).success).toBe(false);
    expect(
      contractIdSchema.safeParse(validContractId.slice(0, -1)).success,
    ).toBe(false);
  });

  it("validates collateral asset objects", () => {
    expect(
      collateralAssetSchema.safeParse({
        symbol: "USDC",
        contractId: validContractId,
      }).success,
    ).toBe(true);
    expect(
      collateralAssetSchema.safeParse({
        symbol: "",
        contractId: validContractId,
      }).success,
    ).toBe(false);
  });

  it("validates amounts, percentages, dates, timestamps, and hashes", () => {
    expect(positiveAmountSchema.safeParse("1.25").success).toBe(true);
    expect(positiveAmountSchema.safeParse("0").success).toBe(false);
    expect(nonNegativeAmountSchema.safeParse("0").success).toBe(true);
    expect(nonNegativeAmountSchema.safeParse("-1").success).toBe(false);
    expect(percentageSchema.safeParse(50).success).toBe(true);
    expect(percentageSchema.safeParse(101).success).toBe(false);
    expect(basisPointsSchema.safeParse(500).success).toBe(true);
    expect(basisPointsSchema.safeParse(10001).success).toBe(false);
    expect(isoDateSchema.safeParse("2026-12-20T12:00:00Z").success).toBe(true);
    expect(isoDateSchema.safeParse("not-a-date").success).toBe(false);
    expect(unixTimestampSchema.safeParse(1735689600).success).toBe(true);
    expect(unixTimestampSchema.safeParse(-1).success).toBe(false);
    expect(transactionHashSchema.safeParse("a".repeat(64)).success).toBe(true);
    expect(transactionHashSchema.safeParse("G".repeat(64)).success).toBe(false);
  });
});
