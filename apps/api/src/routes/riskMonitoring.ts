import { Elysia, t } from 'elysia';
import { RiskMonitoringController } from '../controllers/RiskMonitoringController';
import { isInternalOperationsAuthorized } from '../utils/internalOperationsAuth';

export const riskLevelSchema = t.Union([
  t.Literal('safe'),
  t.Literal('warning'),
  t.Literal('critical'),
  t.Literal('unpriced'),
]);

export const riskMonitoringRoutes = new Elysia({ prefix: '/internal/risk' })
  .onBeforeHandle(({ headers, set }) => {
    if (!isInternalOperationsAuthorized(headers as Record<string, string | undefined>)) {
      set.status = 401;
      return {
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Operations access denied',
        timestamp: new Date().toISOString(),
      };
    }
  })
  .get('/positions', () => RiskMonitoringController.assessAllPositions(), {
    detail: {
      summary: 'Assess all positions',
      description: 'Assess all lending positions for risk levels',
      tags: ['Risk Monitoring'],
    },
  })
  .get(
    '/positions/risk/:level',
    ({ params: { level } }) => RiskMonitoringController.getPositionsByRisk(level),
    {
      params: t.Object({
        level: riskLevelSchema,
      }),
      detail: {
        summary: 'Get positions by risk level',
        description: 'Retrieve positions filtered by risk severity level',
        tags: ['Risk Monitoring'],
      },
    },
  )
  .get(
    '/liquidation/:positionId',
    ({ params: { positionId } }) => RiskMonitoringController.getLiquidationReadiness(positionId),
    {
      params: t.Object({
        positionId: t.String(),
      }),
      detail: {
        summary: 'Get liquidation readiness',
        description: 'Check if a position is ready for liquidation',
        tags: ['Risk Monitoring'],
      },
    },
  )
  .get(
    '/transitions',
    ({ query }) =>
      RiskMonitoringController.getRiskTransitions(query.positionId as string | undefined),
    {
      query: t.Object({
        positionId: t.Optional(t.String()),
      }),
      detail: {
        summary: 'Get risk transitions',
        description: 'Retrieve risk transition history, optionally filtered by position ID',
        tags: ['Risk Monitoring'],
      },
    },
  )
  .get(
    '/positions/:positionId/history',
    ({ params: { positionId }, query }) =>
      RiskMonitoringController.getCollateralRatioHistory(
        positionId,
        query.startDate as string | undefined,
        query.endDate as string | undefined,
      ),
    {
      params: t.Object({
        positionId: t.String(),
      }),
      detail: {
        summary: 'Get collateral ratio history',
        description:
          'Retrieve collateral ratio history for a position, optionally filtered by date range',
        tags: ['Risk Monitoring'],
      },
    },
  )
  .post(
    '/notify',
    async () => {
      const positions = await RiskMonitoringController.notifyRiskTransitions();
      return { success: true, data: { assessed: positions.length } };
    },
    {
      detail: {
        summary: 'Notify risk transitions',
        description: 'Assess all positions and notify borrowers whose risk level changed',
        tags: ['Risk Monitoring'],
      },
    },
  );
