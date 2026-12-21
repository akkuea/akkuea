import { describe, expect, it, spyOn, beforeEach, afterEach } from 'bun:test';
import { ValidationError } from '@akkuea/shared';
import { PropertyController, type CreatePropertyInput } from '../controllers/PropertyController';
import { propertyRepository } from '../repositories/PropertyRepository';
import { userRepository } from '../repositories/UserRepository';
import { cacheService } from '../services/CacheService';
import { stellarService } from '../services/StellarService';
import { logger } from '../services/logger';
import type { Property } from '../db/schema';

const OWNER_WALLET = 'GOWNERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
const BUYER_WALLET = 'GBUYERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';

function baseProperty(overrides: Partial<Property> = {}): Property {
  return {
    id: 'p-1',
    name: 'Test property',
    description: 'A test property description with enough characters',
    propertyType: 'residential',
    location: { address: '1 Main', city: 'Miami', country: 'US' },
    totalValue: '1000.00',
    tokenAddress: null,
    sorobanPropertyId: null,
    tokenizationStatus: 'not_started',
    tokenizationUpdatedAt: null,
    totalShares: 10,
    availableShares: 10,
    pricePerShare: '100.00',
    images: ['https://example.com/image.jpg'],
    verified: false,
    reviewStatus: 'pending_review',
    lastReviewNote: null,
    lastReviewedAt: null,
    lastReviewerWallet: null,
    listedAt: new Date('2024-01-01T00:00:00.000Z'),
    ownerId: 'owner-1',
    ...overrides,
  };
}

function createInput(overrides: Partial<CreatePropertyInput> = {}): CreatePropertyInput {
  return {
    name: 'Test Property',
    description: 'A test property description with enough characters',
    propertyType: 'residential',
    location: { address: '1 Main', city: 'Miami', country: 'US' },
    totalValue: '1000.00',
    totalShares: 10,
    pricePerShare: '100.00',
    images: ['https://example.com/image.jpg'],
    ...overrides,
  };
}

const originalFindById = propertyRepository.findById;
const originalCreate = propertyRepository.create;
const originalUpdate = propertyRepository.update;
const originalHasShareHolders = propertyRepository.hasShareHolders;
const originalUserFindById = userRepository.findById;
const originalGetOrCreateByWallet = userRepository.getOrCreateByWallet;

describe('PropertyController listing amount limits', () => {
  let createCalled: boolean;
  let updateCalled: boolean;

  beforeEach(() => {
    createCalled = false;
    updateCalled = false;

    spyOn(logger, 'info').mockImplementation(() => {});
    spyOn(logger, 'error').mockImplementation(() => {});
    spyOn(cacheService, 'invalidate').mockImplementation(async () => {});

    propertyRepository.create = async (data) => {
      createCalled = true;
      return { ...baseProperty(), ...data, id: 'created-1' } as Property;
    };
    propertyRepository.update = async (_id, data) => {
      updateCalled = true;
      return { ...baseProperty(), ...data } as Property;
    };
    propertyRepository.hasShareHolders = async () => false;
    userRepository.getOrCreateByWallet = async () =>
      ({ id: 'owner-1', walletAddress: OWNER_WALLET }) as Awaited<
        ReturnType<typeof userRepository.getOrCreateByWallet>
      >;
    userRepository.findById = async () =>
      ({ id: 'owner-1', walletAddress: OWNER_WALLET }) as Awaited<
        ReturnType<typeof userRepository.findById>
      >;
  });

  afterEach(() => {
    propertyRepository.findById = originalFindById;
    propertyRepository.create = originalCreate;
    propertyRepository.update = originalUpdate;
    propertyRepository.hasShareHolders = originalHasShareHolders;
    userRepository.findById = originalUserFindById;
    userRepository.getOrCreateByWallet = originalGetOrCreateByWallet;
  });

  describe('createProperty', () => {
    it('accepts a listing whose totalValue equals pricePerShare * totalShares exactly', async () => {
      // Uses bigint math: 1,234,567,890,123.45 * 3 = 3,703,703,670,370.35.
      await PropertyController.createProperty(
        createInput({
          pricePerShare: '1234567890123.45',
          totalShares: 3,
          totalValue: '3703703670370.35',
        }),
        OWNER_WALLET,
      );

      expect(createCalled).toBe(true);
    });

    it('rejects a listing whose full sale cannot be stored in transactions.amount', async () => {
      const promise = PropertyController.createProperty(
        createInput({
          // 2,000,000 shares at 5,000,000.00 -> 10^13 USD, which is 10^20
          // token units and overflows decimal(20, 7).
          pricePerShare: '5000000.00',
          totalShares: 2_000_000,
          totalValue: '10000000000000.00',
        }),
        OWNER_WALLET,
      );

      await expect(promise).rejects.toBeInstanceOf(ValidationError);
      await expect(promise).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/maximum purchase amount/i),
      });
      expect(createCalled).toBe(false);
    });

    it('rejects a totalValue that does not equal pricePerShare * totalShares', async () => {
      const promise = PropertyController.createProperty(
        createInput({
          pricePerShare: '100.00',
          totalShares: 10,
          totalValue: '1000.01',
        }),
        OWNER_WALLET,
      );

      await expect(promise).rejects.toBeInstanceOf(ValidationError);
      await expect(promise).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/total value must equal/i),
      });
      expect(createCalled).toBe(false);
    });
  });

  describe('updateProperty', () => {
    it('rejects an edit whose resulting full sale cannot be stored in transactions.amount', async () => {
      propertyRepository.findById = async () =>
        baseProperty({
          totalShares: 2_000_000,
          pricePerShare: '0.50',
          totalValue: '1000000.00',
        });

      const promise = PropertyController.updateProperty(
        'p-1',
        {
          pricePerShare: '5000000.00',
          totalValue: '10000000000000.00',
        },
        OWNER_WALLET,
      );

      await expect(promise).rejects.toBeInstanceOf(ValidationError);
      await expect(promise).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/maximum purchase amount/i),
      });
      expect(updateCalled).toBe(false);
    });

    it('rejects a price edit that leaves totalValue inconsistent with totalShares', async () => {
      propertyRepository.findById = async () => baseProperty();

      const promise = PropertyController.updateProperty(
        'p-1',
        { pricePerShare: '120.00' },
        OWNER_WALLET,
      );

      await expect(promise).rejects.toBeInstanceOf(ValidationError);
      await expect(promise).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/total value must equal/i),
      });
      expect(updateCalled).toBe(false);
    });

    it('accepts a consistent price and value edit', async () => {
      propertyRepository.findById = async () => baseProperty();

      await PropertyController.updateProperty(
        'p-1',
        { pricePerShare: '120.00', totalValue: '1200.00' },
        OWNER_WALLET,
      );

      expect(updateCalled).toBe(true);
    });
  });

  describe('prepareBuyShares', () => {
    it('rejects a purchase whose total would overflow transactions.amount before signing', async () => {
      propertyRepository.findById = async () =>
        baseProperty({
          tokenAddress: 'CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
          sorobanPropertyId: 42,
          totalShares: 2_000_000,
          availableShares: 2_000_000,
          pricePerShare: '5000000.00',
          totalValue: '10000000000000.00',
        });

      let prepareCalled = false;
      spyOn(stellarService, 'preparePurchaseShares').mockImplementation(async () => {
        prepareCalled = true;
        return { xdr: 'AAAA', contractId: 'CXXXX' };
      });

      const promise = PropertyController.prepareBuyShares(
        'p-1',
        { buyer: BUYER_WALLET, shares: 2_000_000 },
        BUYER_WALLET,
      );

      await expect(promise).rejects.toBeInstanceOf(ValidationError);
      await expect(promise).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/maximum amount/i),
      });
      expect(prepareCalled).toBe(false);
    });
  });
});
