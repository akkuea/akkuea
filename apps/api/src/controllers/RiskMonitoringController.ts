import type { PositionHealth, LiquidationReadiness } from '@akkuea/shared';
import { RiskMonitoringService } from '../services/RiskMonitoringService';
import { lendingRepository, type BorrowPositionWithPool } from '../repositories/LendingRepository';
import { NotificationService } from '../services/NotificationService';
import { RiskMonitoringPriceService } from '../services/RiskMonitoringPriceService';
import { ApiError } from '../errors/ApiError';

export class RiskMonitoringController {
  private static service = new RiskMonitoringService();
  private static priceService = new RiskMonitoringPriceService();
  private static notificationService = new NotificationService();
  // Last risk level we notified about, per position. Used to notify only on transitions.
  private static lastNotifiedLevel = new Map<string, string>();

  /** Read-only: assesses positions. Sends NO notifications. */
  static async assessAllPositions(): Promise<PositionHealth[]> {
    let positions: BorrowPositionWithPool[];
    try {
      positions = await this.getAllBorrowPositions();
    } catch {
      // DB unavailable - return empty array so monitoring degrades gracefully
      return [];
    }

    const assetPrices = await this.getAssetPrices(positions);
    return await this.service.assessPositions(positions, assetPrices);
  }

  /** Used by the monitoring job / POST route. Notifies borrowers only on risk-level transitions. */
  static async notifyRiskTransitions(): Promise<PositionHealth[]> {
    const healthResults = await this.assessAllPositions();

    for (const health of healthResults) {
      const previous = this.lastNotifiedLevel.get(health.positionId);
      if (previous === health.riskLevel) continue;

      if (health.riskLevel === 'critical') {
        await this.notificationService.notifyLiquidationRisk(
          health.borrower,
          health.positionId,
          'IN_APP',
        );
      } else if (health.riskLevel === 'warning') {
        await this.notificationService.notifyRiskWarning(
          health.borrower,
          health.positionId,
          'warning',
          'IN_APP',
        );
      }

      this.lastNotifiedLevel.set(health.positionId, health.riskLevel);
    }

    return healthResults;
  }

  static async getPositionsByRisk(riskLevel?: string): Promise<PositionHealth[]> {
    const allHealth = await this.assessAllPositions();
    if (!riskLevel) return allHealth;
    return allHealth.filter((h) => h.riskLevel === riskLevel);
  }

  static async getLiquidationReadiness(positionId: string): Promise<LiquidationReadiness> {
    const allHealth = await this.assessAllPositions();
    const health = allHealth.find((h) => h.positionId === positionId);

    if (!health) {
      throw ApiError.notFound(`Position ${positionId} not found`);
    }

    return this.service.prepareLiquidation(health);
  }

  static async getRiskTransitions(positionId?: string) {
    return this.service.getTransitions(positionId);
  }

  static async getCollateralRatioHistory(
    positionId: string,
    startDateStr?: string,
    endDateStr?: string,
  ) {
    const startDate = startDateStr ? new Date(startDateStr) : undefined;
    const endDate = endDateStr ? new Date(endDateStr) : undefined;

    return this.service.getCollateralRatioHistory(positionId, startDate, endDate);
  }

  private static async getAllBorrowPositions(): Promise<BorrowPositionWithPool[]> {
    return await lendingRepository.getAllBorrowPositions();
  }

  private static async getAssetPrices(
    positions: BorrowPositionWithPool[],
  ): Promise<Map<string, { price: bigint } | { reason: string }>> {
    const assetAddresses = positions.flatMap((position) => [
      position.collateralAsset,
      position.poolAssetAddress,
    ]);
    return this.priceService.getPrices(assetAddresses);
  }
}
