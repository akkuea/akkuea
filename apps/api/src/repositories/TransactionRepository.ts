import { and, desc, eq, gte, lt, lte, or, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db';
import { BaseRepository } from './BaseRepository';
import { transactions, type Transaction, type NewTransaction } from '../db/schema/transactions';
import { users } from '../db/schema/users';

const fromUser = alias(users, 'transaction_from_user');
const toUser = alias(users, 'transaction_to_user');

export type TransactionRowWithUsers = {
  id: string;
  type: Transaction['type'];
  hash: string | null;
  amount: string;
  asset: string;
  status: Transaction['status'];
  timestamp: Date;
  metadata: Record<string, unknown> | null;
  fromWalletAddress: string;
  toWalletAddress: string | null;
};

export type TransactionListCursor = {
  timestamp: Date;
  id: string;
};

export type TransactionListOptions = {
  userId: string;
  type?: Transaction['type'];
  status?: Transaction['status'];
  asset?: string;
  from?: string;
  to?: string;
  since?: Date;
  until?: Date;
  cursor?: TransactionListCursor;
  limit: number;
};

export class TransactionRepository extends BaseRepository<
  typeof transactions,
  Transaction,
  NewTransaction
> {
  constructor() {
    super(transactions);
  }

  async findByHash(hash: string): Promise<Transaction | undefined> {
    const results = await this.findWhere(eq(transactions.hash, hash));
    return results[0];
  }

  async updateStatus(id: string, status: 'confirmed' | 'failed'): Promise<Transaction | undefined> {
    return this.update(id, { status });
  }

  async updateStatusIfPending(
    id: string,
    status: 'confirmed' | 'failed',
  ): Promise<Transaction | undefined> {
    const results = await db
      .update(transactions)
      .set({ status })
      .where(and(eq(transactions.id, id), eq(transactions.status, 'pending')))
      .returning();
    return results[0];
  }

  /**
   * List transactions the caller is a party to, newest first, with wallet
   * addresses joined from the users table. Requests one extra row beyond the
   * limit so the caller can tell whether another page exists.
   */
  async findForUser(options: TransactionListOptions): Promise<TransactionRowWithUsers[]> {
    const conditions: SQL[] = [
      or(eq(transactions.fromUserId, options.userId), eq(transactions.toUserId, options.userId))!,
    ];

    if (options.type) conditions.push(eq(transactions.type, options.type));
    if (options.status) conditions.push(eq(transactions.status, options.status));
    if (options.asset) conditions.push(eq(transactions.asset, options.asset));
    if (options.from) conditions.push(eq(fromUser.walletAddress, options.from));
    if (options.to) conditions.push(eq(toUser.walletAddress, options.to));
    if (options.since) conditions.push(gte(transactions.timestamp, options.since));
    if (options.until) conditions.push(lte(transactions.timestamp, options.until));

    if (options.cursor) {
      const { timestamp, id } = options.cursor;
      conditions.push(
        or(
          lt(transactions.timestamp, timestamp),
          and(eq(transactions.timestamp, timestamp), lt(transactions.id, id)),
        )!,
      );
    }

    return db
      .select({
        id: transactions.id,
        type: transactions.type,
        hash: transactions.hash,
        amount: transactions.amount,
        asset: transactions.asset,
        status: transactions.status,
        timestamp: transactions.timestamp,
        metadata: transactions.metadata,
        fromWalletAddress: fromUser.walletAddress,
        toWalletAddress: toUser.walletAddress,
      })
      .from(transactions)
      .innerJoin(fromUser, eq(transactions.fromUserId, fromUser.id))
      .leftJoin(toUser, eq(transactions.toUserId, toUser.id))
      .where(and(...conditions))
      .orderBy(desc(transactions.timestamp), desc(transactions.id))
      .limit(options.limit + 1);
  }

  /**
   * Fetch a single transaction only when the caller is its sender or recipient.
   */
  async findForUserById(id: string, userId: string): Promise<TransactionRowWithUsers | undefined> {
    const rows = await db
      .select({
        id: transactions.id,
        type: transactions.type,
        hash: transactions.hash,
        amount: transactions.amount,
        asset: transactions.asset,
        status: transactions.status,
        timestamp: transactions.timestamp,
        metadata: transactions.metadata,
        fromWalletAddress: fromUser.walletAddress,
        toWalletAddress: toUser.walletAddress,
      })
      .from(transactions)
      .innerJoin(fromUser, eq(transactions.fromUserId, fromUser.id))
      .leftJoin(toUser, eq(transactions.toUserId, toUser.id))
      .where(
        and(
          eq(transactions.id, id),
          or(eq(transactions.fromUserId, userId), eq(transactions.toUserId, userId)),
        ),
      )
      .limit(1);

    return rows[0];
  }
}

export const transactionRepository = new TransactionRepository();
