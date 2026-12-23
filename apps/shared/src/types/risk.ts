export type RiskLevel = "safe" | "warning" | "critical" | "unpriced";

export interface PositionHealth {
  positionId: string;
  borrower: string;
  poolId: string;
  healthFactor: number | null;
  riskLevel: RiskLevel;
  collateralValue: number | null;
  borrowValue: number | null;
  liquidationThreshold: number;
  reason?: string;
}

export interface RiskStateTransition {
  id: string;
  positionId: string;
  fromRiskLevel: RiskLevel;
  toRiskLevel: RiskLevel;
  healthFactor: number | null;
  timestamp: Date;
  reason: string;
}

export interface LiquidationReadiness {
  positionId: string;
  isLiquidatable: boolean;
  collateralToSeize: number;
  debtToCover: number;
  estimatedProceeds: number;
  reason?: string;
}
