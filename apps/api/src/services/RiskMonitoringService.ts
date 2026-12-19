import type {
  PositionHealth,
  RiskLevel,
  RiskStateTransition,
  LiquidationReadiness,
} from '@akkuea/shared';
import type { BorrowPositionWithPool } from '../repositories/LendingRepository';
import { RiskMonitoringRepository } from '../repositories/RiskMonitoringRepository';

const AMOUNT_SCALE = 10n ** 7n;
const PRICE_PRECISION = 18;
const PRICE_SCALE = 10n ** 18n;
const WARNING_THRESHOLD = 125n * 10n ** 16n;
const CRITICAL_THRESHOLD = 11n * 10n ** 17n;
const LIQUIDATION_THRESHOLD = PRICE_SCALE;

export type RiskPriceResult = { price: bigint } | { reason: string };

export class RiskMonitoringService {
  private repository: RiskMonitoringRepository;
  private previousStates = new Map<string, RiskLevel>();
  private liquidationEligibility = new WeakMap<PositionHealth, boolean>();

  constructor(repository?: RiskMonitoringRepository) {
    this.repository = repository || new RiskMonitoringRepository();
  }

  async assessPositions(
    positions: BorrowPositionWithPool[],
    assetPrices: Map<string, RiskPriceResult>,
  ): Promise<PositionHealth[]> {
    const healthResults: PositionHealth[] = [];

    for (const position of positions) {
      const health = this.calculateHealth(position, assetPrices);
      healthResults.push(health);

      await this.checkAndRecordTransition(health);
    }

    return healthResults;
  }

  private calculateHealth(
    position: BorrowPositionWithPool,
    assetPrices: Map<string, RiskPriceResult>,
  ): PositionHealth {
    const collateralAmount = parseAmount(position.collateralAmount);
    const debtAmount = parseAmount(position.principal) + parseAmount(position.accruedInterest);
    const threshold = parseThreshold(position.liquidationThreshold);
    const collateralPrice = assetPrices.get(position.collateralAsset);
    const collateralValue =
      collateralPrice && 'price' in collateralPrice
        ? mulDivDown(collateralAmount, collateralPrice.price, AMOUNT_SCALE)
        : null;

    if (debtAmount === 0n) {
      return this.healthResult(position, threshold, Infinity, 'safe', collateralValue, 0n);
    }

    const debtPrice = assetPrices.get(position.poolAssetAddress);
    if (!collateralPrice || 'reason' in collateralPrice) {
      return this.unpricedResult(
        position,
        threshold,
        collateralValue,
        null,
        this.priceReason(
          collateralPrice,
          `No fresh price is available for collateral asset ${position.collateralAsset}`,
        ),
      );
    }
    if (!debtPrice || 'reason' in debtPrice) {
      return this.unpricedResult(
        position,
        threshold,
        collateralValue,
        null,
        this.priceReason(
          debtPrice,
          `No fresh price is available for pool asset ${position.poolAssetAddress}`,
        ),
      );
    }

    const borrowValue = mulDivUp(debtAmount, debtPrice.price, AMOUNT_SCALE);
    if (borrowValue === 0n) {
      return this.unpricedResult(
        position,
        threshold,
        collateralValue,
        0n,
        'Priced debt value rounded to zero',
      );
    }

    const healthFactorScaled = mulDivDown(collateralValue ?? 0n, threshold, borrowValue);
    const health = this.healthResult(
      position,
      threshold,
      Number(healthFactorScaled) / Number(PRICE_SCALE),
      this.determineRiskLevel(healthFactorScaled),
      collateralValue,
      borrowValue,
    );
    this.liquidationEligibility.set(health, healthFactorScaled <= LIQUIDATION_THRESHOLD);
    return health;
  }

  private healthResult(
    position: BorrowPositionWithPool,
    threshold: bigint,
    healthFactor: number | null,
    riskLevel: RiskLevel,
    collateralValue: bigint | null,
    borrowValue: bigint | null,
    reason?: string,
  ): PositionHealth {
    return {
      positionId: `${position.poolId}-${position.borrowerId}`,
      borrower: position.borrowerId,
      poolId: position.poolId,
      healthFactor,
      riskLevel,
      collateralValue: collateralValue === null ? null : toDisplayValue(collateralValue),
      borrowValue: borrowValue === null ? null : toDisplayValue(borrowValue),
      liquidationThreshold: Number(threshold) / Number(PRICE_SCALE),
      ...(reason ? { reason } : {}),
    };
  }

  private unpricedResult(
    position: BorrowPositionWithPool,
    threshold: bigint,
    collateralValue: bigint | null,
    borrowValue: bigint | null,
    reason: string,
  ): PositionHealth {
    return this.healthResult(
      position,
      threshold,
      null,
      'unpriced',
      collateralValue,
      borrowValue,
      reason,
    );
  }

  private priceReason(result: RiskPriceResult | undefined, fallback: string): string {
    return result && 'reason' in result ? result.reason : fallback;
  }

  private determineRiskLevel(healthFactorScaled: bigint): RiskLevel {
    if (healthFactorScaled <= CRITICAL_THRESHOLD) return 'critical';
    if (healthFactorScaled <= WARNING_THRESHOLD) return 'warning';
    return 'safe';
  }

  private async checkAndRecordTransition(health: PositionHealth): Promise<void> {
    const previousRisk = this.previousStates.get(health.positionId);

    if (previousRisk && previousRisk !== health.riskLevel) {
      const transition: RiskStateTransition = {
        id: `${health.positionId}-${Date.now()}`,
        positionId: health.positionId,
        fromRiskLevel: previousRisk,
        toRiskLevel: health.riskLevel,
        healthFactor: health.healthFactor,
        timestamp: new Date(),
        reason: health.reason ?? `Health factor: ${health.healthFactor?.toFixed(4)}`,
      };

      await this.repository.saveTransition(transition);
    }

    this.previousStates.set(health.positionId, health.riskLevel);
  }

  prepareLiquidation(health: PositionHealth): LiquidationReadiness {
    const isLiquidatable =
      this.liquidationEligibility.get(health) ??
      (health.riskLevel !== 'unpriced' &&
        health.healthFactor !== null &&
        health.healthFactor <= Number(LIQUIDATION_THRESHOLD) / Number(PRICE_SCALE));
    const collateralToSeize = isLiquidatable ? (health.collateralValue ?? 0) : 0;
    const debtToCover = isLiquidatable ? (health.borrowValue ?? 0) : 0;
    const estimatedProceeds = collateralToSeize * 0.95; // 5% liquidation penalty

    return {
      positionId: health.positionId,
      isLiquidatable,
      collateralToSeize,
      debtToCover,
      estimatedProceeds,
      ...(health.reason ? { reason: health.reason } : {}),
    };
  }

  async getTransitions(positionId?: string): Promise<RiskStateTransition[]> {
    if (positionId) {
      return this.repository.getTransitionsByPosition(positionId);
    }
    return this.repository.getRecentTransitions();
  }

  async getCollateralRatioHistory(
    positionId: string,
    startDate?: Date,
    endDate?: Date,
  ): Promise<{ timestamp: string; ratio: number }[]> {
    let transitions = await this.repository.getTransitionsByPosition(positionId);

    if (startDate) {
      transitions = transitions.filter((t) => new Date(t.timestamp) >= startDate);
    }
    if (endDate) {
      transitions = transitions.filter((t) => new Date(t.timestamp) <= endDate);
    }

    transitions.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    return transitions
      .filter(
        (transition): transition is typeof transition & { healthFactor: number } =>
          transition.healthFactor !== null,
      )
      .map((t) => ({
        timestamp: new Date(t.timestamp).toISOString(),
        ratio: t.healthFactor,
      }));
  }
}

function parseAmount(value: string): bigint {
  return parseFixedDecimal(value, 7, 'position amount');
}

function parseThreshold(value: string): bigint {
  const parsed = parseFixedDecimal(value, PRICE_PRECISION, 'liquidation threshold');
  return parsed > PRICE_SCALE ? parsed / 100n : parsed;
}

function parseFixedDecimal(value: string, decimals: number, field: string): bigint {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!match) {
    throw new Error(`Invalid ${field}: expected a non-negative decimal value`);
  }
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) {
    throw new Error(`Invalid ${field}: exceeds ${decimals} decimal places`);
  }
  return (
    BigInt(match[1]!) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0')
  );
}

function mulDivDown(a: bigint, b: bigint, divisor: bigint): bigint {
  return (a * b) / divisor;
}

function mulDivUp(a: bigint, b: bigint, divisor: bigint): bigint {
  const product = a * b;
  return product === 0n ? 0n : (product + divisor - 1n) / divisor;
}

function toDisplayValue(value: bigint): number {
  return Number(value) / Number(PRICE_SCALE);
}
