import { describe, expect, it, beforeEach, afterEach, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import { userRoutes } from '../routes/users';
import { userRepository } from '../repositories/UserRepository';
import { errorHandler } from '../middleware/errorHandler';
import { db } from '../db';
import type { User } from '../db/schema';

const WALLET_WITH_HOLDINGS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const WALLET_WITHOUT_ACCOUNT = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const INVALID_ADDRESS = 'not-a-stellar-address';

const PROPERTY_A = '11111111-1111-1111-1111-111111111111';
const PROPERTY_B = '22222222-2222-2222-2222-222222222222';

function makeUser(walletAddress: string): User {
  return {
    id: '33333333-3333-3333-3333-333333333333',
    walletAddress,
    email: null,
    displayName: null,
    kycStatus: 'pending',
    kycTier: 'none',
    kycDocuments: [],
    kycExpiresAt: null,
    lastLoginAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('GET /users/:id/portfolio', () => {
  const app = new Elysia().use(errorHandler).use(userRoutes);

  let findByWalletAddressSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    findByWalletAddressSpy = spyOn(userRepository, 'findByWalletAddress');
  });

  afterEach(() => {
    findByWalletAddressSpy.mockRestore();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (db as any).select;
  });

  it('returns both holdings with exact share counts', async () => {
    findByWalletAddressSpy.mockResolvedValue(makeUser(WALLET_WITH_HOLDINGS));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (db as any).select = () => ({
      from: () => ({
        where: async () => [
          { propertyId: PROPERTY_A, shares: 12 },
          { propertyId: PROPERTY_B, shares: 7 },
        ],
      }),
    });

    const response = await app.handle(
      new Request(`http://localhost/users/${WALLET_WITH_HOLDINGS}/portfolio`),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      properties: Array<{ propertyId: string; shares: number }>;
    };
    expect(body).toEqual({
      properties: [
        { propertyId: PROPERTY_A, shares: 12 },
        { propertyId: PROPERTY_B, shares: 7 },
      ],
    });
  });

  it('returns an empty list for a wallet with no account', async () => {
    findByWalletAddressSpy.mockResolvedValue(undefined);

    const response = await app.handle(
      new Request(`http://localhost/users/${WALLET_WITHOUT_ACCOUNT}/portfolio`),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { properties: unknown[] };
    expect(body).toEqual({ properties: [] });
  });

  it('returns 400 for an invalid Stellar address', async () => {
    const response = await app.handle(
      new Request(`http://localhost/users/${INVALID_ADDRESS}/portfolio`),
    );

    expect(response.status).toBe(400);
    expect(findByWalletAddressSpy).not.toHaveBeenCalled();
  });
});
