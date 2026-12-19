import {
  Account,
  Contract,
  Keypair,
  Networks,
  nativeToScVal,
  rpc as SorobanRpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { getDefiRwaContractId } from '../config/contracts';

const PRICE_PRECISION = 18;
const MAX_FUTURE_PRICE_AGE_SECONDS = 5n;

export interface OraclePriceData {
  price: bigint;
  timestamp: bigint;
}

export interface OracleConfiguration {
  maxAgeSeconds: bigint;
  minPrice: bigint;
}

export type RiskAssetPrice = { price: bigint } | { reason: string };

export interface RiskOracleReader {
  getOracleConfiguration(): Promise<OracleConfiguration>;
  getDecimals(): Promise<number>;
  getLastPrice(assetAddress: string): Promise<OraclePriceData | null>;
}

export interface RiskMonitoringPriceServiceOptions {
  readerFactory?: () => RiskOracleReader;
  now?: () => number;
}

export class RiskMonitoringPriceService {
  private readonly readerFactory: () => RiskOracleReader;
  private readonly now: () => number;

  constructor(options: RiskMonitoringPriceServiceOptions = {}) {
    this.readerFactory = options.readerFactory ?? createSorobanRiskOracleReader;
    this.now = options.now ?? Date.now;
  }

  async getPrices(assetAddresses: string[]): Promise<Map<string, RiskAssetPrice>> {
    const addresses = [...new Set(assetAddresses)];
    if (addresses.length === 0) {
      return new Map();
    }

    const prices = new Map<string, RiskAssetPrice>();
    let reader: RiskOracleReader;
    let config: OracleConfiguration;
    let decimals: number;

    try {
      reader = this.readerFactory();
      [config, decimals] = await Promise.all([
        reader.getOracleConfiguration(),
        reader.getDecimals(),
      ]);
      this.assertValidOracleConfiguration(config, decimals);
    } catch (error) {
      const reason = `Oracle configuration is unavailable: ${describeError(error)}`;
      for (const address of addresses) {
        prices.set(address, { reason });
      }
      return prices;
    }

    const nowSeconds = BigInt(Math.floor(this.now() / 1000));
    const results = await Promise.all(
      addresses.map(async (assetAddress) => {
        try {
          const priceData = await reader.getLastPrice(assetAddress);
          if (!priceData) {
            return [assetAddress, { reason: 'Oracle has no price for this asset' }] as const;
          }

          if (priceData.price <= 0n) {
            return [assetAddress, { reason: 'Oracle price must be greater than zero' }] as const;
          }

          if (priceData.timestamp > nowSeconds) {
            if (priceData.timestamp - nowSeconds > MAX_FUTURE_PRICE_AGE_SECONDS) {
              return [assetAddress, { reason: 'Oracle price timestamp is in the future' }] as const;
            }
          } else if (nowSeconds - priceData.timestamp > config.maxAgeSeconds) {
            return [assetAddress, { reason: 'Oracle price is stale' }] as const;
          }

          const price = normalizePrice(priceData.price, decimals);
          if (price <= 0n) {
            return [
              assetAddress,
              { reason: 'Oracle price cannot be normalized to a positive value' },
            ] as const;
          }
          if (config.minPrice > 0n && price < config.minPrice) {
            return [
              assetAddress,
              { reason: 'Oracle price is below the configured minimum' },
            ] as const;
          }

          return [assetAddress, { price }] as const;
        } catch (error) {
          return [
            assetAddress,
            { reason: `Unable to read a fresh oracle price: ${describeError(error)}` },
          ] as const;
        }
      }),
    );

    for (const [assetAddress, result] of results) {
      prices.set(assetAddress, result);
    }

    return prices;
  }

  private assertValidOracleConfiguration(config: OracleConfiguration, decimals: number): void {
    if (config.maxAgeSeconds < 0n || config.minPrice < 0n) {
      throw new Error('Oracle configuration contains a negative guardrail');
    }
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 56) {
      throw new Error('Oracle decimals cannot be normalized safely');
    }
  }
}

class SorobanRiskOracleReader implements RiskOracleReader {
  private readonly server: InstanceType<typeof SorobanRpc.Server>;
  private readonly networkPassphrase: string;
  private readonly sourceAccount: string;
  private readonly feedContractId: string;
  private readonly defiRwaContractId: string;

  constructor(feedContractId: string, defiRwaContractId: string) {
    this.feedContractId = feedContractId;
    this.defiRwaContractId = defiRwaContractId;
    const rpcUrl = process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org';
    this.server = new SorobanRpc.Server(rpcUrl, {
      allowHttp: rpcUrl.startsWith('http://'),
    });
    this.networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
    this.sourceAccount = Keypair.random().publicKey();
  }

  async getOracleConfiguration(): Promise<OracleConfiguration> {
    const result = await this.simulate(this.defiRwaContractId, 'get_oracle_config');
    if (!Array.isArray(result) || result.length !== 2) {
      throw new Error('get_oracle_config returned an invalid result');
    }
    return {
      maxAgeSeconds: toBigInt(result[0], 'max_age'),
      minPrice: toBigInt(result[1], 'min_price'),
    };
  }

  async getDecimals(): Promise<number> {
    const decimals = await this.simulate(this.feedContractId, 'decimals');
    if (typeof decimals !== 'number' && typeof decimals !== 'bigint') {
      throw new Error('Oracle decimals returned an invalid result');
    }
    return Number(decimals);
  }

  async getLastPrice(assetAddress: string): Promise<OraclePriceData | null> {
    const asset = this.toStellarAsset(assetAddress);
    const result = await this.simulate(this.feedContractId, 'lastprice', [asset]);
    const priceValue = unwrapOption(result);
    if (priceValue === null) {
      return null;
    }
    if (
      typeof priceValue !== 'object' ||
      !('price' in priceValue) ||
      !('timestamp' in priceValue)
    ) {
      throw new Error('Oracle lastprice returned an invalid result');
    }
    const priceData = priceValue as { price: unknown; timestamp: unknown };
    return {
      price: toBigInt(priceData.price, 'price'),
      timestamp: toBigInt(priceData.timestamp, 'timestamp'),
    };
  }

  private toStellarAsset(assetAddress: string) {
    return xdr.ScVal.scvVec([
      nativeToScVal('Stellar', { type: 'symbol' }),
      nativeToScVal(assetAddress, { type: 'address' }),
    ]);
  }

  private async simulate(
    contractId: string,
    method: string,
    args: ReturnType<typeof nativeToScVal>[] = [],
  ): Promise<unknown> {
    const contract = new Contract(contractId);
    const transaction = new TransactionBuilder(new Account(this.sourceAccount, '0'), {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const simulation = await this.server.simulateTransaction(transaction);
    if (SorobanRpc.Api.isSimulationError(simulation)) {
      throw new Error(`${contractId}.${method} simulation failed: ${simulation.error}`);
    }

    const retval = simulation.result?.retval;
    if (!retval) {
      throw new Error(`${contractId}.${method} simulation returned no value`);
    }
    return scValToNative(retval);
  }
}

function createSorobanRiskOracleReader(): RiskOracleReader {
  const feedContractId = process.env.STELLAR_SEP40_ORACLE_CONTRACT_ID?.trim();
  const defiRwaContractId = getDefiRwaContractId();
  if (!feedContractId) {
    throw new Error('STELLAR_SEP40_ORACLE_CONTRACT_ID is not configured');
  }
  if (!defiRwaContractId) {
    throw new Error('DEFI_RWA_CONTRACT_ID is not configured');
  }
  if (!/^C[A-Z2-7]{55}$/.test(feedContractId)) {
    throw new Error('STELLAR_SEP40_ORACLE_CONTRACT_ID is not a valid contract ID');
  }
  if (!/^C[A-Z2-7]{55}$/.test(defiRwaContractId)) {
    throw new Error('DEFI_RWA_CONTRACT_ID is not a valid contract ID');
  }
  return new SorobanRiskOracleReader(feedContractId, defiRwaContractId);
}

function normalizePrice(price: bigint, decimals: number): bigint {
  const difference = PRICE_PRECISION - decimals;
  if (difference >= 0) {
    return price * 10n ** BigInt(difference);
  }
  return price / 10n ** BigInt(-difference);
}

function toBigInt(value: unknown, name: string): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    return BigInt(value);
  }
  throw new Error(`Oracle ${name} is not an integer`);
}

function unwrapOption(value: unknown): unknown | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    if (value.length === 0 || value[0] === 'None') {
      return null;
    }
    if (value[0] === 'Some') {
      return value[1] ?? null;
    }
  }
  if (typeof value === 'object' && 'tag' in value) {
    const tagged = value as { tag: unknown; values?: unknown[] };
    if (tagged.tag === 'None') {
      return null;
    }
    if (tagged.tag === 'Some') {
      return tagged.values?.[0] ?? null;
    }
  }
  return value;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
