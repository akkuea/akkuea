import {
  AuditLogRepository,
  type AuditLogFilter,
  type PaginatedAuditLogs,
} from '../repositories/AuditLogRepository';
import { auditLogRepository as defaultRepository } from '../repositories/AuditLogRepository';
import type { DbTransaction } from '../db/types';

export interface AuditLogActionInput {
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
  beforeValue?: Record<string, unknown> | null;
  afterValue?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}

export class AuditService {
  constructor(private repository: AuditLogRepository = defaultRepository) {}

  async logAction(input: AuditLogActionInput, tx?: DbTransaction): Promise<void> {
    await this.repository.create(
      {
        actor: input.actor,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId,
        beforeValue: input.beforeValue ?? null,
        afterValue: input.afterValue ?? null,
        metadata: input.metadata ?? null,
      },
      tx,
    );
  }

  async getAuditLogs(filters: AuditLogFilter): Promise<PaginatedAuditLogs> {
    return this.repository.findPaginated(filters);
  }
}

export const auditService = new AuditService();
