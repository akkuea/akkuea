import { describe, expect, it } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import { ValidationService } from "./validation.js";

const VALID_ACCOUNT = Keypair.random().publicKey();
const VALID_CONTRACT =
  "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const validValuation = () => ({
  propertyId: "prop-1",
  price: 250000,
  currency: "USD",
  sourceId: "src-1",
  sourceName: "Appraisal Co",
  timestamp: new Date().toISOString(),
  confidence: 95,
  methodology: "comparable_sales" as const,
  provenance: {
    dataProvider: "Appraisal Co",
  },
});

describe("ValidationService", () => {
  describe("validatePropertyInfo", () => {
    it("accepts a valid property and rejects missing or non-finite values", () => {
      expect(
        ValidationService.validatePropertyInfo({
          id: "prop-1",
          owner: VALID_ACCOUNT,
          totalShares: 100,
          pricePerShare: "50.5",
          availableShares: 50,
        }),
      ).toEqual({ isValid: true, errors: [] });

      expect(
        ValidationService.validatePropertyInfo({
          id: "prop-1",
          owner: VALID_ACCOUNT,
          totalShares: 100,
          pricePerShare: "abc",
        }).isValid,
      ).toBe(false);

      expect(
        ValidationService.validatePropertyInfo({
          id: "prop-1",
          owner: VALID_ACCOUNT,
          totalShares: Number.NaN,
          pricePerShare: "50",
        }).isValid,
      ).toBe(false);

      expect(
        ValidationService.validatePropertyInfo({}).errors.length,
      ).toBeGreaterThanOrEqual(4);
    });
  });

  describe("validateShareOwnership", () => {
    it("accepts valid ownership and rejects NaN or missing fields", () => {
      expect(
        ValidationService.validateShareOwnership({
          propertyId: "prop-1",
          owner: VALID_ACCOUNT,
          shares: 10,
          purchasePrice: "100",
        }),
      ).toEqual({ isValid: true, errors: [] });

      expect(
        ValidationService.validateShareOwnership({
          propertyId: "prop-1",
          owner: VALID_ACCOUNT,
          shares: Number.NaN,
          purchasePrice: "abc",
        }).isValid,
      ).toBe(false);
    });
  });

  describe("validateLendingPool", () => {
    it("accepts both G... account and C... Soroban contract asset addresses", () => {
      expect(
        ValidationService.validateLendingPool({
          id: "pool-1",
          asset: "USDC",
          assetAddress: VALID_CONTRACT,
          collateralFactor: 7500,
          totalDeposits: "1000",
          totalBorrows: "250",
        }),
      ).toEqual({ isValid: true, errors: [] });

      expect(
        ValidationService.validateLendingPool({
          id: "pool-1",
          asset: "USDC",
          assetAddress: "not-a-stellar-address",
          collateralFactor: 7500,
        }).isValid,
      ).toBe(false);

      expect(
        ValidationService.validateLendingPool({
          id: "pool-1",
          asset: "USDC",
          assetAddress: VALID_CONTRACT,
          collateralFactor: Number.NaN,
          totalDeposits: "abc",
          totalBorrows: "Infinity",
        }).isValid,
      ).toBe(false);
    });
  });

  describe("validateTransaction", () => {
    it("accepts valid transactions and rejects NaN/Infinity/non-numeric amounts", () => {
      expect(
        ValidationService.validateTransaction({
          id: "tx-1",
          type: "deposit",
          amount: "125.5",
          from: VALID_ACCOUNT,
        }),
      ).toEqual({ isValid: true, errors: [] });

      expect(
        ValidationService.validateTransaction({
          id: "tx-1",
          type: "deposit",
          amount: "abc",
          from: VALID_ACCOUNT,
        }).isValid,
      ).toBe(false);

      expect(
        ValidationService.validateTransaction({
          id: "tx-1",
          type: "deposit",
          amount: "Infinity",
          from: VALID_ACCOUNT,
        }).isValid,
      ).toBe(false);
    });
  });

  describe("validateStellarAddress and validateContractAddress", () => {
    it("keeps owner/sender validation G-only and validates C... contract addresses separately", () => {
      expect(ValidationService.validateStellarAddress(VALID_ACCOUNT)).toBe(
        true,
      );
      expect(ValidationService.validateStellarAddress(VALID_CONTRACT)).toBe(
        false,
      );
      expect(ValidationService.validateContractAddress(VALID_CONTRACT)).toBe(
        true,
      );
      expect(ValidationService.validateContractAddress(VALID_ACCOUNT)).toBe(
        false,
      );
    });
  });

  describe("validateEmail and validateKYCDocument", () => {
    it("validates email addresses and KYC document types", () => {
      expect(ValidationService.validateEmail("user@example.com")).toBe(true);
      expect(ValidationService.validateEmail("bad-email")).toBe(false);
      expect(ValidationService.validateKYCDocument("passport")).toBe(true);
      expect(ValidationService.validateKYCDocument("unknown")).toBe(false);
    });
  });

  describe("validateValuationPayload", () => {
    it("accepts valid payloads and rejects invalid timestamps, NaN/non-numeric price, and NaN confidence", () => {
      expect(
        ValidationService.validateValuationPayload(validValuation()),
      ).toEqual({
        isValid: true,
        errors: [],
      });

      const badDate = ValidationService.validateValuationPayload({
        ...validValuation(),
        timestamp: "not-a-date",
      });
      expect(badDate.isValid).toBe(false);
      expect(badDate.errors).toContain("Timestamp must be a valid date");

      expect(
        ValidationService.validateValuationPayload({
          ...validValuation(),
          price: Number.NaN,
        }).isValid,
      ).toBe(false);

      expect(
        ValidationService.validateValuationPayload({
          ...validValuation(),
          price: "abc" as unknown as number,
        }).isValid,
      ).toBe(false);

      expect(
        ValidationService.validateValuationPayload({
          ...validValuation(),
          confidence: Number.NaN,
        }).isValid,
      ).toBe(false);
    });
  });

  describe("sanitizeString", () => {
    it("trims whitespace and strips angle brackets", () => {
      expect(
        ValidationService.sanitizeString("  <script>hello</script>  "),
      ).toBe("scripthello/script");
    });
  });
});
