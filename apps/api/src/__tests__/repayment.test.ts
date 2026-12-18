import { describe, expect, it } from 'bun:test';
import { computeRepayment } from '../utils/repayment';

// Health factor as the contract computes it: collateral * threshold / debt.
const health = (collateral: number, debt: number, threshold = 0.8) =>
  (collateral * threshold) / debt;

describe('computeRepayment', () => {
  const position = { principal: 900, accruedInterest: 100, collateralAmount: 2000 };

  it('keeps all the collateral on a partial repayment', () => {
    const result = computeRepayment(position, 500);

    expect(result.collateralReleased).toBe(0);
    expect(result.remainingCollateral).toBe(2000);
    expect(result.remainingDebt).toBe(500);
  });

  it('raises the health factor on a partial repayment', () => {
    const before = health(position.collateralAmount, 1000);
    const result = computeRepayment(position, 500);
    const after = health(result.remainingCollateral, result.remainingDebt);

    expect(after).toBeGreaterThan(before);
    // Half the debt against the same collateral doubles the health factor.
    expect(after).toBeCloseTo(2 * before);
  });

  it('repays interest before principal', () => {
    const result = computeRepayment(position, 150);

    expect(result.remainingInterest).toBe(0);
    expect(result.principalRepaid).toBe(50);
    expect(result.remainingPrincipal).toBe(850);
  });

  it('releases all the collateral on a full repayment', () => {
    const result = computeRepayment(position, 1000);

    expect(result.remainingDebt).toBe(0);
    expect(result.collateralReleased).toBe(2000);
    expect(result.remainingCollateral).toBe(0);
  });

  it('clamps an overpayment to the debt and still releases all the collateral', () => {
    const result = computeRepayment(position, 5000);

    expect(result.repaidAmount).toBe(1000);
    expect(result.collateralReleased).toBe(2000);
  });

  it('releases nothing for a one-unit-short repayment', () => {
    const result = computeRepayment(position, 999);

    expect(result.remainingDebt).toBe(1);
    expect(result.collateralReleased).toBe(0);
    expect(result.remainingCollateral).toBe(2000);
  });
});
