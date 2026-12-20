"use client";

import { z } from "zod";
import { contractIdSchema } from "@akkuea/shared";

export interface CollateralAsset {
  symbol: string;
  contractId: string;
}

const collateralAssetEntrySchema = z.object({
  symbol: z.string().min(1, "Asset symbol is required").max(20),
  contractId: contractIdSchema,
});

function parseCollateralAssets(value: string | undefined): CollateralAsset[] {
  if (!value) return [];
  try {
    return z.array(collateralAssetEntrySchema).parse(JSON.parse(value));
  } catch {
    return [];
  }
}

/**
 * Returns the collateral assets configured via `NEXT_PUBLIC_COLLATERAL_ASSETS`,
 * parsed with zod at load. Returns an empty list when the variable is unset or
 * invalid, so borrow mode gracefully degrades to "unavailable" instead of
 * crashing.
 */
export function getCollateralAssets(): CollateralAsset[] {
  return parseCollateralAssets(
    typeof process !== "undefined" && process.env
      ? (process.env.NEXT_PUBLIC_COLLATERAL_ASSETS as
          | string
          | undefined)
      : undefined,
  );
}
