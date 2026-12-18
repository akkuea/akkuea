/**
 * Repayment rule for borrow positions, shared by `LendingRepository.repay` and
 * its tests. It mirrors the `defi-rwa` contract (`PositionStorage::apply_repayment`)
 * so the database never disagrees with the chain.
 *
 * Interest is repaid before principal. A partial repayment keeps ALL of the
 * position's collateral, so the debt falls while the collateral stays and the
 * health factor improves. Only a full repayment releases collateral, and then all
 * of it. Releasing collateral pro rata would shrink debt and collateral together
 * and leave the health factor where it was.
 */
export interface RepaymentInput {
  principal: number;
  accruedInterest: number;
  collateralAmount: number;
}

export interface RepaymentResult {
  /** Debt actually repaid: the request, capped at the total debt. */
  repaidAmount: number;
  principalRepaid: number;
  remainingPrincipal: number;
  remainingInterest: number;
  remainingDebt: number;
  /** Collateral returned to the borrower: 0 unless the debt is fully repaid. */
  collateralReleased: number;
  /** Collateral left in the position after the repayment. */
  remainingCollateral: number;
}

export function computeRepayment(
  position: RepaymentInput,
  requestedRepayment: number,
): RepaymentResult {
  const { principal, accruedInterest, collateralAmount } = position;
  const totalDebt = principal + accruedInterest;
  const repaidAmount = Math.min(requestedRepayment, totalDebt);
  const interestRepaid = Math.min(repaidAmount, accruedInterest);
  const principalRepaid = repaidAmount - interestRepaid;
  const remainingInterest = Math.max(0, accruedInterest - interestRepaid);
  const remainingPrincipal = Math.max(0, principal - principalRepaid);
  const remainingDebt = remainingPrincipal + remainingInterest;
  const collateralReleased = remainingDebt === 0 ? collateralAmount : 0;

  return {
    repaidAmount,
    principalRepaid,
    remainingPrincipal,
    remainingInterest,
    remainingDebt,
    collateralReleased,
    remainingCollateral: Math.max(0, collateralAmount - collateralReleased),
  };
}
