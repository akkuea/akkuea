import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { Elysia } from 'elysia';
import jwt from 'jsonwebtoken';
import { inArray } from 'drizzle-orm';
import type { PaginatedTransactionResponse, Transaction } from '@akkuea/shared';
import { getTestJwtSecret } from '../tests/helpers/jwtTestHelper';
import { transactionRoutes } from '../routes/transactions';
import { errorHandler } from '../middleware/errorHandler';
import { db } from '../db';
import { transactions, users, type User } from '../db/schema';

const skipIfNoDatabase = !process.env.DATABASE_URL;
const JWT_SECRET = getTestJwtSecret();
const WALLET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const HEX = '0123456789abcdef';

const app = new Elysia().use(errorHandler).use(transactionRoutes);

function makeWallet(): string {
  let address = 'G';
  for (let i = 0; i < 55; i++) {
    address += WALLET_ALPHABET[Math.floor(Math.random() * WALLET_ALPHABET.length)];
  }
  return address;
}

function makeHash(): string {
  let hash = '';
  for (let i = 0; i < 64; i++) {
    hash += HEX[Math.floor(Math.random() * HEX.length)];
  }
  return hash;
}

function tokenFor(user: { id: string; walletAddress: string }): string {
  return jwt.sign({ id: user.id, walletAddress: user.walletAddress }, JWT_SECRET);
}

function get(path: string, token?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.handle(new Request(`http://localhost${path}`, { headers }));
}

interface ErrorBody {
  error?: string;
  code?: string;
  message?: string;
}

describe('Transactions Routes validation and auth', () => {
  const unusedToken = jwt.sign(
    { id: '550e8400-e29b-41d4-a716-446655440000', walletAddress: makeWallet() },
    JWT_SECRET,
  );

  it('returns 401 for an unauthenticated list request', async () => {
    const response = await get('/transactions');
    expect(response.status).toBe(401);
  });

  it('returns 401 for an unauthenticated detail request', async () => {
    const response = await get('/transactions/550e8400-e29b-41d4-a716-446655440000');
    expect(response.status).toBe(401);
  });

  it('rejects an invalid transaction type filter with 400', async () => {
    const response = await get('/transactions?type=bogus', unusedToken);
    expect(response.status).toBe(400);
  });

  it('rejects an invalid status filter with 400', async () => {
    const response = await get('/transactions?status=bogus', unusedToken);
    expect(response.status).toBe(400);
  });

  it('rejects an invalid since filter with 400', async () => {
    const response = await get('/transactions?since=not-a-date', unusedToken);
    expect(response.status).toBe(400);
  });

  it('rejects a limit above 100 with 400', async () => {
    const response = await get('/transactions?limit=101', unusedToken);
    expect(response.status).toBe(400);
  });

  it('rejects a non-numeric limit with 400', async () => {
    const response = await get('/transactions?limit=abc', unusedToken);
    expect(response.status).toBe(400);
  });

  it('rejects an invalid cursor with 400', async () => {
    const response = await get('/transactions?cursor=not-a-valid-cursor', unusedToken);
    expect(response.status).toBe(400);
    const body = (await response.json()) as ErrorBody;
    expect(body.message).toMatch(/cursor/i);
  });
});

describe.skipIf(skipIfNoDatabase)('Transactions Routes with database', () => {
  let pagingUser: User;
  let filterUser: User;
  let userA: User;
  let userB: User;

  const createdUserIds: string[] = [];
  const createdTransactionIds: string[] = [];

  let pagingTransactionIds: string[] = [];

  const filterIds = {
    old: '',
    pending: '',
    eurc: '',
    since: '',
  };

  const isolationIds = {
    outA: '',
    outB: '',
    incomingA: '',
  };

  beforeAll(async () => {
    const createdUsers = await db
      .insert(users)
      .values([
        { walletAddress: makeWallet() },
        { walletAddress: makeWallet() },
        { walletAddress: makeWallet() },
        { walletAddress: makeWallet() },
      ])
      .returning();

    [pagingUser, filterUser, userA, userB] = [
      createdUsers[0]!,
      createdUsers[1]!,
      createdUsers[2]!,
      createdUsers[3]!,
    ];
    createdUserIds.push(...createdUsers.map((user) => user.id));

    const base = new Date('2025-01-01T00:00:00.000Z').getTime();
    const pagingValues = Array.from({ length: 45 }, (_, index) => ({
      type: 'buy_shares' as const,
      hash: makeHash(),
      fromUserId: pagingUser.id,
      amount: '100.0000000',
      asset: 'USDC',
      status: 'confirmed' as const,
      // Several rows share a timestamp to exercise the id tie-breaker.
      timestamp: new Date(index >= 10 && index <= 14 ? base + 10_000 : base + index * 1_000),
    }));

    const pagingRows = await db
      .insert(transactions)
      .values(pagingValues)
      .returning({ id: transactions.id });
    pagingTransactionIds = pagingRows.map((row) => row.id);
    createdTransactionIds.push(...pagingTransactionIds);

    const filterRows = await db
      .insert(transactions)
      .values([
        {
          type: 'deposit' as const,
          hash: makeHash(),
          fromUserId: filterUser.id,
          amount: '10.0000000',
          asset: 'USDC',
          status: 'confirmed' as const,
          timestamp: new Date('2018-01-01T00:00:00.000Z'),
        },
        {
          type: 'buy_shares' as const,
          hash: makeHash(),
          fromUserId: filterUser.id,
          amount: '20.0000000',
          asset: 'USDC',
          status: 'pending' as const,
          timestamp: new Date('2021-01-01T00:00:00.000Z'),
        },
        {
          type: 'buy_shares' as const,
          hash: makeHash(),
          fromUserId: filterUser.id,
          amount: '30.0000000',
          asset: 'EURC',
          status: 'confirmed' as const,
          timestamp: new Date('2022-01-01T00:00:00.000Z'),
        },
        {
          type: 'buy_shares' as const,
          hash: makeHash(),
          fromUserId: filterUser.id,
          amount: '40.0000000',
          asset: 'USDC',
          status: 'confirmed' as const,
          timestamp: new Date('2030-01-01T00:00:00.000Z'),
        },
      ])
      .returning({ id: transactions.id });

    filterIds.old = filterRows[0]!.id;
    filterIds.pending = filterRows[1]!.id;
    filterIds.eurc = filterRows[2]!.id;
    filterIds.since = filterRows[3]!.id;
    createdTransactionIds.push(...filterRows.map((row) => row.id));

    const isolationRows = await db
      .insert(transactions)
      .values([
        {
          type: 'buy_shares' as const,
          hash: makeHash(),
          fromUserId: userA.id,
          amount: '50.0000000',
          asset: 'USDC',
          status: 'confirmed' as const,
          timestamp: new Date('2025-02-01T00:00:00.000Z'),
        },
        {
          type: 'buy_shares' as const,
          hash: makeHash(),
          fromUserId: userB.id,
          amount: '60.0000000',
          asset: 'USDC',
          status: 'confirmed' as const,
          timestamp: new Date('2025-02-02T00:00:00.000Z'),
        },
        {
          type: 'buy_shares' as const,
          hash: makeHash(),
          fromUserId: userB.id,
          toUserId: userA.id,
          amount: '70.0000000',
          asset: 'USDC',
          status: 'confirmed' as const,
          timestamp: new Date('2025-02-03T00:00:00.000Z'),
        },
      ])
      .returning({ id: transactions.id });

    isolationIds.outA = isolationRows[0]!.id;
    isolationIds.outB = isolationRows[1]!.id;
    isolationIds.incomingA = isolationRows[2]!.id;
    createdTransactionIds.push(...isolationRows.map((row) => row.id));
  });

  afterAll(async () => {
    if (createdTransactionIds.length > 0) {
      await db.delete(transactions).where(inArray(transactions.id, createdTransactionIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
  });

  async function listTransactions(user: User, query = ''): Promise<PaginatedTransactionResponse> {
    const response = await get(`/transactions${query ? `?${query}` : ''}`, tokenFor(user));
    expect(response.status).toBe(200);
    return (await response.json()) as PaginatedTransactionResponse;
  }

  it('pages through 45 rows with limit=20 without duplicates or gaps', async () => {
    const seen: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 3; page++) {
      const params = new URLSearchParams({ limit: '20' });
      if (cursor) params.set('cursor', cursor);

      const body = await listTransactions(pagingUser, params.toString());
      pageSizes.push(body.items.length);
      seen.push(...body.items.map((item) => item.id));
      cursor = body.nextCursor;

      if (page < 2) {
        expect(cursor).toBeDefined();
      }
    }

    expect(pageSizes).toEqual([20, 20, 5]);
    expect(cursor).toBeUndefined();
    expect(new Set(seen).size).toBe(45);
    expect(new Set(seen)).toEqual(new Set(pagingTransactionIds));
  });

  it('maps rows to the shared transaction shape', async () => {
    const body = await listTransactions(pagingUser, 'limit=1');
    expect(body.items).toHaveLength(1);
    const item = body.items[0]!;
    expect(typeof item.amount).toBe('string');
    expect(item.from).toBe(pagingUser.walletAddress);
    expect(item.to).toBeUndefined();
    expect(new Date(item.timestamp).toISOString()).toBe(item.timestamp);
  });

  it('returns only rows the caller is a party to', async () => {
    const aBody = await listTransactions(userA);
    const bBody = await listTransactions(userB);

    const aIds = aBody.items.map((item) => item.id);
    const bIds = bBody.items.map((item) => item.id);

    expect(aIds).toContain(isolationIds.outA);
    expect(aIds).toContain(isolationIds.incomingA);
    expect(aIds).not.toContain(isolationIds.outB);

    expect(bIds).toContain(isolationIds.outB);
    expect(bIds).toContain(isolationIds.incomingA);
    expect(bIds).not.toContain(isolationIds.outA);
  });

  it('filters by type', async () => {
    const body = await listTransactions(filterUser, 'type=deposit');
    expect(body.items.map((item: Transaction) => item.id)).toEqual([filterIds.old]);
  });

  it('filters by status', async () => {
    const body = await listTransactions(filterUser, 'status=pending');
    expect(body.items.map((item: Transaction) => item.id)).toEqual([filterIds.pending]);
  });

  it('filters by asset', async () => {
    const body = await listTransactions(filterUser, 'asset=EURC');
    expect(body.items.map((item: Transaction) => item.id)).toEqual([filterIds.eurc]);
  });

  it('filters by since', async () => {
    const body = await listTransactions(filterUser, 'since=2029-01-01T00:00:00.000Z');
    expect(body.items.map((item: Transaction) => item.id)).toEqual([filterIds.since]);
  });

  it('filters by until', async () => {
    const body = await listTransactions(filterUser, 'until=2019-01-01T00:00:00.000Z');
    expect(body.items.map((item: Transaction) => item.id)).toEqual([filterIds.old]);
  });

  it("returns 404 for someone else's transaction", async () => {
    const response = await get(`/transactions/${isolationIds.outB}`, tokenFor(userA));
    expect(response.status).toBe(404);
  });

  it('returns a transaction the caller is a party to', async () => {
    const response = await get(`/transactions/${isolationIds.outA}`, tokenFor(userA));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Transaction;
    expect(body.id).toBe(isolationIds.outA);
    expect(body.from).toBe(userA.walletAddress);
  });
});
