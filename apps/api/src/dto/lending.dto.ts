import { z } from 'zod';
import { stellarAddressSchema, positiveAmountSchema } from '@akkuea/shared';

/** The contract stores risk parameters as i128 at PRECISION = 1e18. */
const PRECISION = 10n ** 18n;

/**
 * A Soroban token contract id, not an account address: create_pool calls
 * decimals() on the asset, which only a contract can answer.
 */
const contractIdSchema = z
  .string()
  .regex(/^C[A-Z2-7]{55}$/, 'assetAddress must be a Soroban contract id');

/**
 * Decimal fraction bounded by min and max. Either bound can be exclusive,
 * matching the risk limits (0 < collateralFactor < threshold <= 1).
 */
function riskFraction(options: {
  min: number;
  max: number;
  exclusiveMin?: boolean;
  exclusiveMax?: boolean;
  message: string;
}) {
  return z
    .string()
    .regex(/^\d+(\.\d+)?$/, 'Must be a decimal string')
    .refine((value) => {
      const number = Number(value);
      const aboveMin = options.exclusiveMin ? number > options.min : number >= options.min;
      const belowMax = options.exclusiveMax ? number < options.max : number <= options.max;
      return aboveMin && belowMax;
    }, options.message);
}

/**
 * Create lending pool request schema. Parameters are fractions, not raw
 * contract integers.
 */
export const CreatePoolDto = z
  .object({
    name: z.string().min(1, 'Pool name is required').max(255),
    asset: z.string().min(1, 'Asset symbol is required').max(20),
    assetAddress: contractIdSchema,
    collateralFactor: riskFraction({
      min: 0,
      max: 1,
      exclusiveMin: true,
      exclusiveMax: true,
      message: 'collateralFactor must be greater than 0 and less than 1',
    }),
    liquidationThreshold: riskFraction({
      min: 0,
      max: 1,
      exclusiveMin: true,
      message: 'liquidationThreshold must be greater than 0 and at most 1',
    }),
    liquidationPenalty: riskFraction({
      min: 0,
      max: 0.5,
      message: 'liquidationPenalty must be between 0 and 0.5',
    }),
    closeFactor: riskFraction({
      min: 0,
      max: 1,
      exclusiveMin: true,
      message: 'closeFactor must be greater than 0 and at most 1',
    }),
    reserveFactor: z.coerce.number().int().min(0).max(10000).default(1000),
  })
  .refine((data) => Number(data.collateralFactor) < Number(data.liquidationThreshold), {
    message: 'collateralFactor must be less than liquidationThreshold',
    path: ['collateralFactor'],
  });

/** Scales a validated fraction ("0.75") to the contract's PRECISION i128. */
function toPrecision(fraction: string): bigint {
  const [whole = '0', decimals = ''] = fraction.split('.');
  return BigInt(whole) * PRECISION + BigInt((decimals + '0'.repeat(18)).slice(0, 18));
}

export interface ConvertedPoolParameters {
  /** Values for the decimal(5,2) columns. */
  database: {
    collateralFactor: string;
    liquidationThreshold: string;
    liquidationPenalty: string;
    reserveFactor: number;
  };
  /** Values the contract's create_pool expects at PRECISION = 1e18. */
  chain: {
    collateralFactor: bigint;
    liquidationThreshold: bigint;
    liquidationPenalty: bigint;
    closeFactor: bigint;
    reserveFactor: number;
  };
}

/**
 * Converts validated fractions into the database columns and the contract
 * representation. close_factor has no column yet, only the contract uses it.
 */
export function convertPoolParameters(input: CreatePoolInput): ConvertedPoolParameters {
  const databaseDecimal = (value: string) => Number(value).toFixed(2);
  return {
    database: {
      collateralFactor: databaseDecimal(input.collateralFactor),
      liquidationThreshold: databaseDecimal(input.liquidationThreshold),
      liquidationPenalty: databaseDecimal(input.liquidationPenalty),
      reserveFactor: input.reserveFactor,
    },
    chain: {
      collateralFactor: toPrecision(input.collateralFactor),
      liquidationThreshold: toPrecision(input.liquidationThreshold),
      liquidationPenalty: toPrecision(input.liquidationPenalty),
      closeFactor: toPrecision(input.closeFactor),
      reserveFactor: input.reserveFactor,
    },
  };
}

/**
 * Deposit request schema
 */
export const DepositDto = z.object({
  amount: positiveAmountSchema,
});

/**
 * Withdraw request schema
 */
export const WithdrawDto = z.object({
  amount: positiveAmountSchema,
});

/**
 * Borrow request schema
 */
export const BorrowDto = z.object({
  borrowAmount: positiveAmountSchema,
  collateralAmount: positiveAmountSchema,
  collateralAsset: stellarAddressSchema,
});

/**
 * Repay request schema
 */
export const RepayDto = z.object({
  amount: positiveAmountSchema,
});

/**
 * Liquidate (chain-confirmed reconciliation) request schema.
 * Requires the hash of an already-submitted on-chain `liquidate` transaction.
 */
export const LiquidateDto = z.object({
  txHash: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'txHash must be a 64-character hex string'),
});

/**
 * Legacy pool link request schema.
 * Maps a database pool to an on-chain pool_id that differs from its UUID.
 */
export const ContractPoolLinkDto = z.object({
  contractPoolId: z.string().min(1, 'contractPoolId is required').max(255),
});

export type CreatePoolInput = z.infer<typeof CreatePoolDto>;
export type DepositInput = z.infer<typeof DepositDto>;
export type WithdrawInput = z.infer<typeof WithdrawDto>;
export type BorrowInput = z.infer<typeof BorrowDto>;
export type RepayInput = z.infer<typeof RepayDto>;
export type LiquidateInput = z.infer<typeof LiquidateDto>;
export type ContractPoolLinkInput = z.infer<typeof ContractPoolLinkDto>;