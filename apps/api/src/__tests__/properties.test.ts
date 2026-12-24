import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { Elysia } from 'elysia';
import { getTestJwtSecret } from '../tests/helpers/jwtTestHelper';
import { propertyRoutes } from '../routes/properties';
import jwt from 'jsonwebtoken';
import { VALID_UUID } from '@akkuea/shared';
const TEST_WALLET = 'GCVCMAB2RFWXYUOURL7XY3MW6LZUK6FQ5T6E7UFRHH4Y6OL43WER4QYF'; // Unique wallet for property tests
const NON_EXISTENT_UUID = crypto.randomUUID();
import { userRepository } from '../repositories/UserRepository';
import { errorHandler } from '../middleware/errorHandler';

// Skip tests if DATABASE_URL is not set (required for integration tests)
const skipIfNoDatabase = !process.env.DATABASE_URL;

describe.skipIf(skipIfNoDatabase)('Property Routes Integration Tests', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  let testToken: string;

  beforeAll(async () => {
    app = new Elysia().use(errorHandler).use(propertyRoutes);
    if (!skipIfNoDatabase) {
      await userRepository.getOrCreateByWallet(TEST_WALLET);
    }
    testToken = jwt.sign(
      { id: VALID_UUID, walletAddress: TEST_WALLET },
      getTestJwtSecret(),
    );
  });

  afterAll(() => {
    // Cleanup if needed
  });

  describe('GET /properties', () => {
    it('should return paginated properties', async () => {
      const response = await app.handle(new Request('http://localhost/properties'));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data).toBeDefined();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.pagination).toBeDefined();
      expect(body.pagination.page).toBe(1);
      // Default limit is 20 in paginationQuerySchema
      expect(body.pagination.limit).toBe(20);
    });

    it('should filter properties by city', async () => {
      const response = await app.handle(new Request('http://localhost/properties?city=Miami'));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data).toBeDefined();
      // City filter is applied at controller level, may return empty if no Miami properties
      expect(Array.isArray(body.data)).toBe(true);
    });

    it('should reject invalid page parameter', async () => {
      const response = await app.handle(new Request('http://localhost/properties?page=abc'));

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('query');
    });
  });

  describe('GET /properties/:id', () => {
    it('should return 400 for invalid UUID format', async () => {
      const response = await app.handle(new Request('http://localhost/properties/not-a-uuid'));

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('params');
    });

    it('should return 404 for non-existent property with valid UUID', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${NON_EXISTENT_UUID}`),
      );

      if (response.status !== 404) {
        console.error('PROPERTY GET 404 FAIL:', response.status, await response.json());
      }
      expect(response.status).toBe(404);
      const body = await response.json();
      // Support both local ApiError ('NOT_FOUND') and shared NotFoundError ('E5000')
      expect(['NOT_FOUND', 'E5000']).toContain(body.error);
    });

    it('should return property when valid UUID is provided', async () => {
      const response = await app.handle(new Request(`http://localhost/properties/${VALID_UUID}`));

      // May return 404 if property doesn't exist in seed data, but should not be 400
      if (response.status !== 200 && response.status !== 404) {
        console.error('PROPERTIES GET FAIL:', response.status, await response.json());
      }
      expect(response.status === 200 || response.status === 404).toBe(true);
    });
  });

  describe('POST /properties', () => {
    it('should create a property successfully with valid Zod schema data', async () => {
      const propertyData = {
        name: 'Test Property',
        description: 'A test property for integration testing with sufficient length',
        propertyType: 'residential',
        location: {
          address: '123 Test St',
          city: 'Test City',
          country: 'Test Country',
        },
        totalValue: '500000.00',
        totalShares: 500,
        pricePerShare: '1000.00',
        images: ['https://example.com/image.jpg'],
      };

      const response = await app.handle(
        new Request('http://localhost/properties', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify(propertyData),
        }),
      );

      // Validation should pass (not 400 with VALIDATION_ERROR)
      const body = await response.json();
      if (response.status === 400) {
        expect(body.code).not.toBe('VALIDATION_ERROR');
      }
    });

    it('should return 400 for invalid property data (missing required fields)', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer invalid-token',
          },
          body: JSON.stringify({ name: '' }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('body');
    });

    it('should reject pricePerShare with more than 18 integer digits with 400', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({
            name: 'Too Large Price',
            description: 'A test property with an oversized price value',
            propertyType: 'residential',
            location: { address: '123 Test St', city: 'Test City', country: 'Test Country' },
            totalValue: '1000.00',
            totalShares: 1,
            pricePerShare: '1234567890123456789.00',
            images: ['https://example.com/image.jpg'],
          }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('body');
      expect(body.details.errors.pricePerShare).toBeDefined();
    });

    it('should reject totalShares above the Postgres integer limit with 400', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({
            name: 'Too Many Shares',
            description: 'A test property with an oversized share count',
            propertyType: 'residential',
            location: { address: '123 Test St', city: 'Test City', country: 'Test Country' },
            totalValue: '500000.00',
            totalShares: 2_147_483_648,
            pricePerShare: '1000.00',
            images: ['https://example.com/image.jpg'],
          }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('body');
      expect(body.details.errors.totalShares).toBeDefined();
    });

    it('should reject a listing whose full sale overflows transactions.amount', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({
            name: 'Overflowing Listing',
            description: 'A test property whose full sale cannot be stored',
            propertyType: 'residential',
            location: { address: '123 Test St', city: 'Test City', country: 'Test Country' },
            totalValue: '10000000000000.00',
            totalShares: 2_000_000,
            pricePerShare: '5000000.00',
            images: ['https://example.com/image.jpg'],
          }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.message).toMatch(/maximum purchase amount/i);
    });

    it('should reject a totalValue inconsistent with pricePerShare * totalShares', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({
            name: 'Inconsistent Value',
            description: 'A test property with an inconsistent total value',
            propertyType: 'residential',
            location: { address: '123 Test St', city: 'Test City', country: 'Test Country' },
            totalValue: '500000.01',
            totalShares: 500,
            pricePerShare: '1000.00',
            images: ['https://example.com/image.jpg'],
          }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.message).toMatch(/total value must equal/i);
    });
  });

  describe('PUT /properties/:id', () => {
    it('should return 400 for invalid UUID', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties/invalid-id', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer invalid-token',
          },
          body: JSON.stringify({ name: 'Updated Name' }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should return 401 when Authorization header is missing with valid UUID', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'Updated Name' }),
        }),
      );

      expect(response.status).toBe(401);
    });

    it('should process update request with valid UUID and user address', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({ name: 'Updated Property Name' }),
        }),
      );

      // Should not be 400 validation error - either 200, 404 (not found), or 403 (not owner)
      expect(response.status === 200 || response.status === 404 || response.status === 403).toBe(
        true,
      );
    });

    it('should reject pricePerShare with more than 18 integer digits with 400', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({ pricePerShare: '1234567890123456789.00' }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('body');
      expect(body.details.errors.pricePerShare).toBeDefined();
    });

    it('should reject totalShares above the Postgres integer limit with 400', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({ totalShares: 2_147_483_648 }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('body');
      expect(body.details.errors.totalShares).toBeDefined();
    });
  });

  describe('DELETE /properties/:id', () => {
    it('should return 400 for invalid UUID', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties/invalid-id', {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${testToken}`,
          },
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should return 401 when Authorization header is missing', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}`, {
          method: 'DELETE',
        }),
      );

      expect(response.status).toBe(401);
    });

    it('should return 404 for non-existent property', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${NON_EXISTENT_UUID}`, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${testToken}`,
          },
        }),
      );

      expect(response.status).toBe(404);
    });
  });

  describe('POST /properties/:id/tokenize', () => {
    it('should return 400 for invalid UUID', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties/invalid-id/tokenize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should process tokenize request with valid UUID', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}/tokenize`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({}),
        }),
      );

      // Should not be 400 validation error
      expect(
        response.status !== 400 || (await response.clone().json()).code !== 'VALIDATION_ERROR',
      ).toBe(true);
    });
  });

  describe('POST /properties/:id/buy-shares/prepare', () => {
    it('should return 400 for invalid UUID', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties/invalid-id/buy-shares/prepare', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ buyer: 'buyer-address', shares: 10 }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 when buyer is missing', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}/buy-shares/prepare`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ shares: 10 }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.details.source).toBe('body');
    });

    it('should return 400 when shares is invalid (zero)', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}/buy-shares/prepare`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ buyer: 'buyer-address', shares: 0 }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should process preparation when validation passes', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}/buy-shares/prepare`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({ buyer: TEST_WALLET, shares: 10 }),
        }),
      );

      // Validation should pass - controller handles business logic
      const body = await response.json();
      if (response.status === 400) {
        expect(body.code).not.toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('POST /properties/:id/buy-shares/confirm', () => {
    it('should return 400 for invalid UUID', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties/invalid-id/buy-shares/confirm', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ txHash: 'a'.repeat(64) }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 when txHash is not a 64-character hex string', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}/buy-shares/confirm`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({ txHash: 'not-a-hash' }),
        }),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should process confirmation when validation passes', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}/buy-shares/confirm`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testToken}`,
          },
          body: JSON.stringify({ txHash: 'b'.repeat(64) }),
        }),
      );

      // Validation should pass - controller handles business logic
      const body = await response.json();
      if (response.status === 400) {
        expect(body.code).not.toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('GET /properties/:id/shares/:owner', () => {
    it('should return 400 for invalid UUID', async () => {
      const response = await app.handle(
        new Request('http://localhost/properties/invalid-id/shares/owner-address'),
      );

      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('should process request with valid UUID and owner', async () => {
      const response = await app.handle(
        new Request(`http://localhost/properties/${VALID_UUID}/shares/owner-address`),
      );

      // Validation should pass - controller handles business logic
      // getUserShares may return null (empty body) if user/property not found
      const text = await response.text();
      if (response.status === 400) {
        const body = JSON.parse(text);
        expect(body.code).not.toBe('VALIDATION_ERROR');
      } else if (text && text.length > 0) {
        const body = JSON.parse(text);
        expect(body).toBeDefined();
      }
    });
  });
});
