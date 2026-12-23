import { describe, test, expect, beforeEach } from 'bun:test';
import { RiskMonitoringService } from '../services/RiskMonitoringService';
import type { BorrowPositionWithPool } from '../repositories/LendingRepository';

describe('RiskMonitoringService', () => {
  let service: RiskMonitoringService;

  beforeEach(() => {
    service = new RiskMonitoringService();
  });

  const prices = new Map([
    ['GDEF456', { price: 1000n * 10n ** 18n }],
    ['GPOOL123', { price: 10n ** 18n }],
  ]);

  function position(overrides: Partial<BorrowPositionWithPool> = {}): BorrowPositionWithPool {
    return {
      id: 'pos-1',
      poolId: 'pool-1',
      borrowerId: 'borrower-1',
      principal: '50000',
      accruedInterest: '2500',
      collateralAmount: '100',
      collateralAsset: 'GDEF456',
      healthFactor: '1.9',
      borrowedAt: new Date(),
      lastAccrualAt: new Date(),
      poolAssetAddress: 'GPOOL123',
      liquidationThreshold: '0.80',
      ...overrides,
    };
  }

  test('Healthy positions are assessed as safe', async () => {
    const results = await service.assessPositions([position()], prices);

    expect(results).toHaveLength(1);
    expect(results[0]?.riskLevel).toBe('safe');
    expect(results[0]?.healthFactor).toBeCloseTo(1.5238, 4);
    expect(results[0]?.collateralValue).toBeCloseTo(100000, 8);
    expect(results[0]?.borrowValue).toBeCloseTo(52500, 8);
  });

  test('Warning threshold breached', async () => {
    const results = await service.assessPositions(
      [position({ principal: '64000', accruedInterest: '0' })],
      prices,
    );

    expect(results[0]?.riskLevel).toBe('warning');
    expect(results[0]?.healthFactor).toBeLessThanOrEqual(1.25);
    expect(results[0]?.healthFactor).toBeGreaterThan(1.1);
  });

  test('Critical threshold breached', async () => {
    const results = await service.assessPositions(
      [position({ principal: '75000', accruedInterest: '0' })],
      prices,
    );

    expect(results[0]?.riskLevel).toBe('critical');
    expect(results[0]?.healthFactor).toBeLessThanOrEqual(1.1);
  });

  test('Applies the pool liquidation threshold before assessing liquidation risk', async () => {
    const results = await service.assessPositions(
      [
        position({
          principal: '100',
          accruedInterest: '0',
          collateralAmount: '120',
          liquidationThreshold: '0.80',
        }),
      ],
      new Map([
        ['GDEF456', { price: 10n ** 18n }],
        ['GPOOL123', { price: 10n ** 18n }],
      ]),
    );

    expect(results[0]?.healthFactor).toBeCloseTo(0.96, 8);
    expect(results[0]?.riskLevel).toBe('critical');
    expect(service.prepareLiquidation(results[0]!)).toMatchObject({ isLiquidatable: true });
  });

  test('Keeps liquidation eligibility precise just above the threshold', async () => {
    const results = await service.assessPositions(
      [
        position({
          principal: '1',
          accruedInterest: '0',
          collateralAmount: '1',
          liquidationThreshold: '1',
        }),
      ],
      new Map([
        ['GDEF456', { price: 10n ** 18n + 1n }],
        ['GPOOL123', { price: 10n ** 18n }],
      ]),
    );

    expect(results[0]?.healthFactor).toBe(1);
    expect(service.prepareLiquidation(results[0]!).isLiquidatable).toBe(false);
  });

  test('Missing collateral or pool asset prices are unpriced and not liquidatable', async () => {
    const results = await service.assessPositions(
      [position()],
      new Map([['GDEF456', { reason: 'Oracle price is stale' }]]),
    );

    expect(results[0]?.riskLevel).toBe('unpriced');
    expect(results[0]?.healthFactor).toBeNull();
    expect(results[0]?.reason).toContain('stale');
    expect(service.prepareLiquidation(results[0]!)).toMatchObject({
      isLiquidatable: false,
      reason: 'Oracle price is stale',
    });
  });

  test('Zero debt is safe even when prices are unavailable', async () => {
    const results = await service.assessPositions(
      [position({ principal: '0', accruedInterest: '0' })],
      new Map(),
    );

    expect(results[0]?.riskLevel).toBe('safe');
    expect(results[0]?.healthFactor).toBe(Infinity);
    expect(service.prepareLiquidation(results[0]!).isLiquidatable).toBe(false);
  });

  test('No positions exist - empty result returned safely', async () => {
    const results = await service.assessPositions([], new Map());

    expect(results).toHaveLength(0);
  });

  test('Liquidation readiness for critical position', () => {
    const health = {
      positionId: 'pos-1',
      borrower: 'borrower-1',
      poolId: 'pool-1',
      healthFactor: 0.95,
      riskLevel: 'critical' as const,
      collateralValue: 100000,
      borrowValue: 105000,
      liquidationThreshold: 1.0,
    };

    const readiness = service.prepareLiquidation(health);

    expect(readiness.isLiquidatable).toBe(true);
    expect(readiness.collateralToSeize).toBe(100000);
    expect(readiness.debtToCover).toBe(105000);
    expect(readiness.estimatedProceeds).toBe(95000);
  });

  test('Liquidation readiness for safe position', () => {
    const health = {
      positionId: 'pos-1',
      borrower: 'borrower-1',
      poolId: 'pool-1',
      healthFactor: 2.0,
      riskLevel: 'safe' as const,
      collateralValue: 100000,
      borrowValue: 50000,
      liquidationThreshold: 1.0,
    };

    const readiness = service.prepareLiquidation(health);

    expect(readiness.isLiquidatable).toBe(false);
    expect(readiness.collateralToSeize).toBe(0);
    expect(readiness.debtToCover).toBe(0);
  });
});
