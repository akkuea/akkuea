import { describe, expect, test } from 'bun:test';
import {
  RiskMonitoringPriceService,
  type OraclePriceData,
  type RiskOracleReader,
} from './RiskMonitoringPriceService';

const NOW = 1_000_000_000_000;

class MockOracleReader implements RiskOracleReader {
  requests: string[] = [];

  constructor(
    private readonly prices: Map<string, OraclePriceData | null>,
    private readonly decimals = 14,
  ) {}

  async getOracleConfiguration() {
    return { maxAgeSeconds: 3600n, minPrice: 0n };
  }

  async getDecimals() {
    return this.decimals;
  }

  async getLastPrice(assetAddress: string) {
    this.requests.push(assetAddress);
    if (assetAddress === 'RPC_ERROR') {
      throw new Error('RPC unavailable');
    }
    return this.prices.get(assetAddress) ?? null;
  }
}

describe('RiskMonitoringPriceService', () => {
  test('normalizes feed prices using the feed decimal count and reads each asset once', async () => {
    const reader = new MockOracleReader(
      new Map([['ASSET_A', { price: 1234n, timestamp: BigInt(NOW / 1000) }]]),
    );
    const service = new RiskMonitoringPriceService({
      readerFactory: () => reader,
      now: () => NOW,
    });

    const prices = await service.getPrices(['ASSET_A', 'ASSET_A']);

    expect(prices.get('ASSET_A')).toEqual({ price: 12_340_000n });
    expect(reader.requests).toEqual(['ASSET_A']);
  });

  test('marks missing, stale, and failed RPC prices unavailable without failing other assets', async () => {
    const reader = new MockOracleReader(
      new Map([
        ['STALE', { price: 10n ** 14n, timestamp: BigInt(NOW / 1000 - 3601) }],
        ['FRESH', { price: 10n ** 14n, timestamp: BigInt(NOW / 1000) }],
      ]),
    );
    const service = new RiskMonitoringPriceService({
      readerFactory: () => reader,
      now: () => NOW,
    });

    const prices = await service.getPrices(['MISSING', 'STALE', 'FRESH', 'RPC_ERROR']);

    expect(prices.get('MISSING')).toEqual({ reason: 'Oracle has no price for this asset' });
    expect(prices.get('STALE')).toEqual({ reason: 'Oracle price is stale' });
    expect(prices.get('FRESH')).toEqual({ price: 10n ** 18n });
    expect(prices.get('RPC_ERROR')).toMatchObject({
      reason: expect.stringContaining('RPC unavailable'),
    });
  });

  test('marks every requested asset unavailable when oracle configuration cannot be read', async () => {
    const service = new RiskMonitoringPriceService({
      readerFactory: () => ({
        getOracleConfiguration: async () => {
          throw new Error('configuration RPC unavailable');
        },
        getDecimals: async () => 14,
        getLastPrice: async () => null,
      }),
      now: () => NOW,
    });

    expect(await service.getPrices(['ASSET_A', 'ASSET_B'])).toEqual(
      new Map([
        [
          'ASSET_A',
          { reason: 'Oracle configuration is unavailable: configuration RPC unavailable' },
        ],
        [
          'ASSET_B',
          { reason: 'Oracle configuration is unavailable: configuration RPC unavailable' },
        ],
      ]),
    );
  });
});
