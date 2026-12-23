import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";

/**
 * Schema for Stellar public address validation
 */
export const stellarAddressSchema = z
  .string()
  .length(56)
  .regex(/^G[A-Z2-7]{55}$/, "Invalid Stellar address format");

/**
 * Schema for a Soroban contract ID validation (C-prefixed, 56 chars).
 * Validated with StrKey.isValidContract.
 */
const isStellarContractId = (val: string): boolean => {
  try {
    return (
      typeof val === "string" &&
      val.startsWith("C") &&
      val.length === 56 &&
      StrKey.isValidContract(val)
    );
  } catch {
    return false;
  }
};

export const contractIdSchema = z
  .string({
    error:
      "Must be a valid Soroban contract ID (56 characters starting with C)",
  })
  .length(56)
  .regex(/^C[A-Z2-7]{55}$/, "Invalid Stellar contract ID format")
  .refine(isStellarContractId, {
    message:
      "Must be a valid Soroban contract ID (56 characters starting with C)",
  });

/**
 * A borrowable collateral asset offered through `NEXT_PUBLIC_COLLATERAL_ASSETS`.
 */
export const collateralAssetSchema = z.object({
  symbol: z.string().min(1, "Asset symbol is required").max(20),
  contractId: contractIdSchema,
});

export type CollateralAsset = z.infer<typeof collateralAssetSchema>;

/**
 * Schema for positive decimal amounts
 */
export const positiveAmountSchema = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "Must be a valid positive number")
  .refine(
    (val: string) => parseFloat(val) > 0,
    "Amount must be greater than 0",
  );

/**
 * Schema for non-negative decimal amounts (allows zero)
 */
export const nonNegativeAmountSchema = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "Must be a valid number")
  .refine((val: string) => parseFloat(val) >= 0, "Amount cannot be negative");

/**
 * Schema for percentage values (0-100)
 */
export const percentageSchema = z
  .number()
  .min(0, "Percentage cannot be negative")
  .max(100, "Percentage cannot exceed 100");

/**
 * Schema for basis points (0-10000)
 */
export const basisPointsSchema = z.number().int().min(0).max(10000);

/**
 * Schema for ISO date strings
 */
export const isoDateSchema = z.iso.datetime();

/**
 * Schema for Unix timestamps
 */
export const unixTimestampSchema = z.number().int().positive();

/**
 * Schema for transaction hash
 */
export const transactionHashSchema = z
  .string()
  .length(64)
  .regex(/^[a-f0-9]{64}$/i, "Invalid transaction hash");
