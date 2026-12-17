import { z } from 'zod';
import type {
  PaginatedTransactionResponse,
  Transaction,
  TransactionQueryParams,
} from '@akkuea/shared';
import { ApiError } from '../errors/ApiError';
import type { AuthContext } from '../middleware/auth';
import {
  transactionRepository,
  type TransactionRowWithUsers,
} from '../repositories/TransactionRepository';

const cursorPayloadSchema = z.object({
  timestamp: z.iso.datetime(),
  id: z.uuid(),
});

const STORED_TRANSACTION_STATUSES: ReadonlyArray<TransactionRowWithUsers['status']> = [
  'pending',
  'confirmed',
  'failed',
];

export type TransactionListContext = AuthContext & {
  validatedQuery?: TransactionQueryParams;
};

export type TransactionDetailContext = AuthContext & {
  validatedParams?: { id: string };
};

function encodeCursor(row: TransactionRowWithUsers): string {
  const payload = {
    timestamp: row.timestamp.toISOString(),
    id: row.id,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { timestamp: Date; id: string } {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    const result = cursorPayloadSchema.safeParse(parsed);

    if (!result.success) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid cursor');
    }

    return {
      timestamp: new Date(result.data.timestamp),
      id: result.data.id,
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid cursor');
  }
}

function mapTransaction(row: TransactionRowWithUsers): Transaction {
  return {
    id: row.id,
    type: row.type,
    ...(row.hash ? { hash: row.hash } : {}),
    from: row.fromWalletAddress,
    ...(row.toWalletAddress ? { to: row.toWalletAddress } : {}),
    amount: row.amount,
    asset: row.asset,
    status: row.status,
    timestamp: row.timestamp.toISOString(),
    ...(row.metadata !== null ? { metadata: row.metadata } : {}),
  };
}

export class TransactionController {
  static async listTransactions(
    ctx: TransactionListContext,
  ): Promise<PaginatedTransactionResponse> {
    const { id: userId } = await ctx.getAuthenticatedUser();
    const query = ctx.validatedQuery ?? { limit: 20 };
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;

    // The shared schema allows state-machine statuses the database enum does
    // not store; no row can match them, so answer with an empty page rather
    // than sending an invalid enum value to Postgres.
    if (
      query.status &&
      !STORED_TRANSACTION_STATUSES.includes(query.status as TransactionRowWithUsers['status'])
    ) {
      return { items: [] };
    }

    const rows = await transactionRepository.findForUser({
      userId,
      type: query.type,
      status: query.status as TransactionRowWithUsers['status'] | undefined,
      asset: query.asset,
      from: query.from,
      to: query.to,
      since: query.since ? new Date(query.since) : undefined,
      until: query.until ? new Date(query.until) : undefined,
      cursor,
      limit: query.limit,
    });

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const response: PaginatedTransactionResponse = {
      items: pageRows.map(mapTransaction),
    };

    if (hasMore) {
      const lastRow = pageRows[pageRows.length - 1];
      if (lastRow) {
        response.nextCursor = encodeCursor(lastRow);
      }
    }

    return response;
  }

  static async getTransaction(ctx: TransactionDetailContext): Promise<Transaction> {
    const { id: userId } = await ctx.getAuthenticatedUser();
    const id = ctx.validatedParams?.id;

    if (!id) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Transaction id is required');
    }

    const row = await transactionRepository.findForUserById(id, userId);
    if (!row) {
      throw new ApiError(404, 'NOT_FOUND', 'Transaction not found');
    }

    return mapTransaction(row);
  }
}
