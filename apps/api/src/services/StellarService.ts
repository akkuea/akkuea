import {
  Account,
  Address,
  Contract,
  Horizon,
  Keypair,
  Networks,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
  nativeToScVal,
  rpc as SorobanRpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import {
  createNodeContractSigner,
  DefiLendingContractClient,
  RealEstateTokenContractClient,
  WhitelistError,
} from '@akkuea/shared';
import { ApiError } from '../errors/ApiError';
import { getRealEstateTokenContractId } from '../config/contracts';

function toOperation(op: ReturnType<Contract['call']>): xdr.Operation {
  // The Stellar SDK types are correct here - single cast with comment
  return op as unknown as xdr.Operation;
}

export interface MintSharesParams {
  contractId: string;
  adminSecret: string;
  adminPublicKey: string;
  sorobanPropertyId: number;
  recipient: string;
  amount: number;
}

export interface MintSharesResult {
  txHash: string;
  contractId: string;
}

export interface ListPropertySharesParams {
  contractId: string;
  adminPublicKey: string;
  adminSecret: string;
  sorobanPropertyId: number;
  owner: string;
  /** Price per share in payment token units (7 decimals). */
  pricePerShareUnits: bigint;
  sharesForSale: number;
  /** Address of the token buyers must pay with (the configured payment token). */
  paymentToken: string;
}

export interface PreparePurchaseSharesParams {
  contractId: string;
  buyer: string;
  sorobanPropertyId: number;
  shares: number;
  paymentToken: string;
}

export interface CreateLendingPoolParams {
  contractId: string;
  adminPublicKey: string;
  adminSecret: string;
  /** Database pool UUID, used as the contract's pool_id. */
  poolId: string;
  name: string;
  asset: string;
  /** Token contract the pool lends (a C... contract id). */
  assetAddress: string;
  /** Risk parameters already scaled to the contract's PRECISION. */
  collateralFactor: bigint;
  liquidationThreshold: bigint;
  liquidationPenalty: bigint;
  closeFactor: bigint;
  reserveFactor: number;
}

export interface SubmittedPoolCreation {
  txHash: string;
  /**
   * Soroban RPC's verdict on the transaction. `unknown` means the wait ended
   * before the transaction was included, so create_pool may still land and the
   * caller must not report a failure.
   */
  status: 'success' | 'failed' | 'unknown';
}

/** The `SharePurchase` event the contract emits on a successful purchase. */
export interface SharePurchaseEvent {
  propertyId: string;
  buyer: string;
  shares: bigint;
  totalCost: bigint;
}

/** Everything confirmed about a submitted `purchase_shares` transaction. */
export interface VerifiedPurchaseTransaction {
  txHash: string;
  /** Source account of the transaction, which must be the buyer. */
  sourceAccount: string;
  contractId: string;
  functionName: string;
  call: {
    buyer: string;
    propertyId: bigint;
    amount: bigint;
    paymentToken: string;
  };
  sharePurchase: SharePurchaseEvent;
}

/** The `Liquidation` event the contract emits on a successful liquidation. */
export interface LiquidationEvent {
  poolId: string;
  borrower: string;
  liquidator: string;
  debtRepaid: bigint;
  collateralSeized: bigint;
  penalty: bigint;
}

/** The `BadDebtWrittenOffEvent` emitted when collateral runs out before debt. */
export interface BadDebtEvent {
  poolId: string;
  borrower: string;
  amount: bigint;
  coveredByReserves: bigint;
  socialized: bigint;
}

/** The `BorrowPosition` returned by the contract's `liquidate` call. */
export interface LiquidateReturnedPosition {
  principal: bigint;
  accruedInterest: bigint;
  collateralAmount: bigint;
}

/** Everything confirmed about a submitted `liquidate` transaction. */
export interface VerifiedLiquidationTransaction {
  txHash: string;
  sourceAccount: string;
  contractId: string;
  functionName: string;
  call: {
    liquidator: string;
    poolId: string;
    borrower: string;
    debtToCover: bigint;
  };
  liquidation: LiquidationEvent;
  returnedPosition: LiquidateReturnedPosition;
  badDebt: BadDebtEvent | null;
}

/** Event name that identifies the `SharePurchase` event (snake_case topic 0). */
const SHARE_PURCHASE_EVENT = 'share_purchase';
/** Event name that identifies the `Liquidation` event (snake_case topic 0). */
const LIQUIDATION_EVENT = 'liquidation';
/** Event name that identifies the `BadDebtWrittenOffEvent` (snake_case topic 0). */
const BAD_DEBT_EVENT = 'bad_debt';
const WHITELIST_TRANSACTION_TIMEOUT_MS = 60_000;
const WHITELIST_TRANSACTION_POLL_INTERVAL_MS = 1_000;

/** Contract events as parsed by the Soroban RPC client from `getTransaction`. */
type RpcContractEvent =
  SorobanRpc.Api.GetSuccessfulTransactionResponse['events']['contractEventsXdr'][number][number];

export class StellarService {
  private readonly server: Horizon.Server;
  private readonly networkPassphrase: string;
  private readonly sorobanRpcUrl: string;
  private sorobanRpcServer: InstanceType<typeof SorobanRpc.Server> | null = null;

  constructor(
    server?: Horizon.Server,
    networkPassphrase: string = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET,
    sorobanRpcServer?: InstanceType<typeof SorobanRpc.Server>,
  ) {
    const horizonUrl = process.env.STELLAR_HORIZON_URL || 'https://horizon-testnet.stellar.org';
    this.sorobanRpcUrl = process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';

    this.server = server ?? new Horizon.Server(horizonUrl);
    this.networkPassphrase = networkPassphrase;
    this.sorobanRpcServer = sorobanRpcServer ?? null;
  }

  /** Lazily built Soroban RPC client, used for submitted transaction flows. */
  private getSorobanRpcServer(): InstanceType<typeof SorobanRpc.Server> {
    if (!this.sorobanRpcServer) {
      this.sorobanRpcServer = new SorobanRpc.Server(this.sorobanRpcUrl, {
        allowHttp: this.sorobanRpcUrl.startsWith('http://'),
      });
    }
    return this.sorobanRpcServer;
  }

  getMintingConfig(): { contractId: string; adminPublicKey: string; adminSecret: string } {
    const contractId = getRealEstateTokenContractId();
    const adminPublicKey = process.env.STELLAR_ADMIN_PUBLIC_KEY;
    const adminSecret = process.env.STELLAR_ADMIN_SECRET;

    if (!contractId || !adminPublicKey || !adminSecret) {
      throw ApiError.badRequest(
        'Soroban tokenization is not configured. Missing contract or admin credentials.',
      );
    }

    this.assertValidContractId(contractId);
    this.assertValidAddress(adminPublicKey);

    return { contractId, adminPublicKey, adminSecret };
  }

  async getAccountBalance(address: string): Promise<string> {
    try {
      this.assertValidAddress(address);
      const account = await this.server.accounts().accountId(address).call();
      const nativeBalance = account.balances.find(
        (balance: { asset_type: string; balance?: string }) => balance.asset_type === 'native',
      );
      return nativeBalance?.balance ?? '0';
    } catch (error) {
      throw new Error('Failed to get account balance', { cause: error });
    }
  }

  async submitTransaction(signedXdr: string): Promise<string> {
    try {
      const envelope = xdr.TransactionEnvelope.fromXDR(signedXdr, 'base64');
      const transaction = new Transaction(envelope, this.networkPassphrase);
      const result = await this.server.submitTransaction(transaction);

      if (!result.successful) {
        const details = result as { result_code?: string };
        throw new Error(details.result_code || 'Unknown transaction failure');
      }

      return result.hash;
    } catch (error) {
      throw new Error('Failed to submit transaction', { cause: error });
    }
  }

  async getTransactionStatus(txHash: string): Promise<'pending' | 'success' | 'error'> {
    try {
      const result = await this.server.transactions().transaction(txHash).call();
      return result.successful ? 'success' : 'error';
    } catch {
      return 'pending';
    }
  }

  async callContract(
    contractId: string,
    method: string,
    args: unknown[] = [],
    sourceAccount?: string,
  ): Promise<string> {
    if (!sourceAccount) {
      throw new Error('Source account is required for contract invocation');
    }

    try {
      this.assertValidContractId(contractId);
      this.assertValidAddress(sourceAccount);

      const typedTransaction = await this.buildTypedContractTransaction(
        contractId,
        method,
        args,
        sourceAccount,
      );
      if (typedTransaction) {
        return typedTransaction.toXDR();
      }

      return this.callContractLegacy(contractId, method, args, sourceAccount);
    } catch (error) {
      throw new Error('Failed to call contract', { cause: error });
    }
  }

  async callAndSubmitContract(
    contractId: string,
    method: string,
    args: unknown[],
    signerSecret: string,
    sourceAccount: string,
  ): Promise<string> {
    const typedTransaction = await this.buildTypedContractTransaction(
      contractId,
      method,
      args,
      sourceAccount,
      signerSecret,
    );
    if (typedTransaction) {
      const sentTransaction = await typedTransaction.signAndSend();
      return this.getSentTransactionHash(sentTransaction);
    }

    const unsignedXdr = await this.callContractLegacy(contractId, method, args, sourceAccount);
    const transaction = TransactionBuilder.fromXDR(unsignedXdr, this.networkPassphrase);
    const signer = Keypair.fromSecret(signerSecret);
    transaction.sign(signer);
    return this.submitTransaction(transaction.toXDR());
  }

  async mintPropertyShares(params: MintSharesParams): Promise<MintSharesResult> {
    if (params.amount <= 0) {
      throw ApiError.badRequest('Tokenization amount must be greater than zero');
    }

    this.assertValidAddress(params.adminPublicKey);
    this.assertValidAddress(params.recipient);
    this.assertValidContractId(params.contractId);

    try {
      const client = this.createRealEstateClient(
        params.contractId,
        params.adminPublicKey,
        params.adminSecret,
      );
      const transaction = await client.mintShares({
        admin: params.adminPublicKey,
        propertyId: BigInt(params.sorobanPropertyId),
        recipient: params.recipient,
        amount: BigInt(params.amount),
      });
      const sentTransaction = await transaction.signAndSend();

      return {
        txHash: this.getSentTransactionHash(sentTransaction),
        contractId: params.contractId,
      };
    } catch (error) {
      throw ApiError.internal(
        error instanceof Error ? error.message : 'Failed to prepare Soroban transaction',
      );
    }
  }

  /**
   * Lists a property for sale on-chain with an admin-signed `list_property`
   * call. This replaces the old "mint the full supply to the owner" step: the
   * contract records the price, the share inventory and the accepted payment
   * token, and buyers pay for their shares through `purchase_shares`.
   */
  async listPropertyShares(params: ListPropertySharesParams): Promise<MintSharesResult> {
    this.assertValidContractId(params.contractId);
    this.assertValidAddress(params.adminPublicKey);
    this.assertValidAddress(params.owner);
    this.assertValidContractId(params.paymentToken);

    if (params.pricePerShareUnits <= BigInt(0)) {
      throw ApiError.badRequest('Price per share must be greater than zero');
    }
    if (!Number.isInteger(params.sharesForSale) || params.sharesForSale <= 0) {
      throw ApiError.badRequest('Shares for sale must be a positive integer');
    }

    try {
      const txHash = await this.callAndSubmitContract(
        params.contractId,
        'list_property',
        [
          nativeToScVal(params.adminPublicKey, { type: 'address' }),
          nativeToScVal(BigInt(params.sorobanPropertyId), { type: 'u64' }),
          nativeToScVal(params.owner, { type: 'address' }),
          nativeToScVal(params.pricePerShareUnits, { type: 'i128' }),
          nativeToScVal(BigInt(params.sharesForSale), { type: 'u64' }),
          nativeToScVal(params.paymentToken, { type: 'address' }),
        ],
        params.adminSecret,
        params.adminPublicKey,
      );

      return { txHash, contractId: params.contractId };
    } catch (error) {
      throw ApiError.internal(
        this.describeError(error, 'Failed to list the property for sale on-chain'),
      );
    }
  }

  /**
   * Read-only check whether a property id is already listed on `defi-rwa`.
   * `defi-rwa` exposes no property getter, so read the persistent
   * `StorageKey::Property(id)` contract data entry directly.
   */
  async isPropertyListedOnChain(params: {
    contractId: string;
    sorobanPropertyId: number;
  }): Promise<boolean> {
    this.assertValidContractId(params.contractId);

    try {
      const ledgerKey = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: new Contract(params.contractId).address().toScAddress(),
          key: xdr.ScVal.scvVec([
            xdr.ScVal.scvSymbol('Property'),
            nativeToScVal(BigInt(params.sorobanPropertyId), { type: 'u64' }),
          ]),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
      const response = await this.getSorobanRpcServer().getLedgerEntries(ledgerKey);
      return response.entries.length > 0;
    } catch (error) {
      throw ApiError.internal(
        this.describeError(error, 'Failed to inspect on-chain property listing state'),
      );
    }
  }

  /**
   * Creates a lending pool on chain with an admin-signed `create_pool`. The
   * generated client cannot be used for this call because its create_pool has
   * no close_factor argument, so the call is built with explicit ScVals.
   *
   * A create_pool that the contract accepted is not lost to a timeout: the
   * transaction is submitted, then polled on Soroban RPC, so an unknown result
   * is reported as unconfirmed instead of a failure.
   */
  async createLendingPool(params: CreateLendingPoolParams): Promise<SubmittedPoolCreation> {
    this.assertValidContractId(params.contractId);
    this.assertValidAddress(params.adminPublicKey);
    this.assertValidContractId(params.assetAddress);

    const rpc = this.getSorobanRpcServer();
    const source = await rpc.getAccount(params.adminPublicKey);
    const contract = new Contract(params.contractId);

    const transaction = new TransactionBuilder(source, {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        toOperation(
          contract.call(
            'create_pool',
            nativeToScVal(params.adminPublicKey, { type: 'address' }),
            nativeToScVal(params.poolId, { type: 'string' }),
            nativeToScVal(params.name, { type: 'string' }),
            nativeToScVal(params.asset, { type: 'string' }),
            nativeToScVal(params.assetAddress, { type: 'address' }),
            nativeToScVal(params.collateralFactor, { type: 'i128' }),
            nativeToScVal(params.liquidationThreshold, { type: 'i128' }),
            nativeToScVal(params.liquidationPenalty, { type: 'i128' }),
            nativeToScVal(params.closeFactor, { type: 'i128' }),
            nativeToScVal(params.reserveFactor, { type: 'u32' }),
          ),
        ),
      )
      .setTimeout(30)
      .build();

    const prepared = await rpc.prepareTransaction(transaction);
    prepared.sign(Keypair.fromSecret(params.adminSecret));

    const sent = await rpc.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw ApiError.badRequest('Soroban rejected the create_pool transaction');
    }

    return { txHash: sent.hash, status: await this.pollPoolCreation(sent.hash, rpc) };
  }

  /**
   * Polls Soroban RPC for the verdict on a submitted create_pool. Returns
   * `unknown` when the wait ends before the transaction is included, so the
   * caller can avoid reporting a failure for a call that may still land.
   */
  private async pollPoolCreation(
    hash: string,
    rpc: InstanceType<typeof SorobanRpc.Server>,
  ): Promise<'success' | 'failed' | 'unknown'> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await rpc.getTransaction(hash);
      if (result.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
        return 'success';
      }
      if (result.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
        return 'failed';
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return 'unknown';
  }

  /**
   * Reads a submitted transaction from Soroban RPC and reports its verdict.
   * `pending` covers both "not yet included" and "not found" so a caller can
   * retry rather than treating a slow network as a failure. Used to confirm a
   * create_pool that was still pending when it was submitted.
   */
  async getSorobanTransactionOutcome(txHash: string): Promise<'success' | 'failed' | 'pending'> {
    if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
      throw ApiError.badRequest('Transaction hash must be a 64-character hex string');
    }

    const response = await this.getSorobanRpcServer().getTransaction(txHash);
    if (response.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      return 'success';
    }
    if (response.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
      return 'failed';
    }
    return 'pending';
  }

  /**
   * Builds a simulated, unsigned `purchase_shares` transaction with the buyer
   * as its source. The buyer signs it with their wallet and submits it; the API
   * never signs purchases itself.
   */
  async preparePurchaseShares(
    params: PreparePurchaseSharesParams,
  ): Promise<{ xdr: string; contractId: string }> {
    this.assertValidContractId(params.contractId);
    this.assertValidAddress(params.buyer);
    this.assertValidContractId(params.paymentToken);

    if (!Number.isInteger(params.shares) || params.shares <= 0) {
      throw ApiError.badRequest('Shares must be a positive integer');
    }

    try {
      const unsignedXdr = await this.callContract(
        params.contractId,
        'purchase_shares',
        [
          params.buyer,
          BigInt(params.sorobanPropertyId),
          BigInt(params.shares),
          params.paymentToken,
        ],
        params.buyer,
      );

      return { xdr: unsignedXdr, contractId: params.contractId };
    } catch (error) {
      throw ApiError.badRequest(
        this.describeError(error, 'Failed to prepare the purchase transaction'),
      );
    }
  }

  /**
   * Loads a submitted transaction from Soroban RPC and verifies everything the
   * API can check structurally: it exists, it succeeded, it is not a fee bump,
   * it invokes `purchase_shares` on the expected contract with well-formed
   * arguments, and it emitted a `SharePurchase` event. Checks that need the
   * database or the authenticated caller (right buyer, right property, right
   * amount) belong to the controller, which compares against this result.
   */
  async verifyPurchaseTransaction(
    txHash: string,
    expectedContractId: string,
  ): Promise<VerifiedPurchaseTransaction> {
    if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
      throw ApiError.badRequest('Transaction hash must be a 64-character hex string');
    }
    this.assertValidContractId(expectedContractId);

    const response = await this.getSorobanRpcServer().getTransaction(txHash);
    if (response.status === SorobanRpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw ApiError.notFound(`Transaction ${txHash} was not found on Soroban RPC`);
    }
    if (response.status !== SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      throw ApiError.validation(`Transaction ${txHash} did not succeed on-chain`);
    }
    if (response.feeBump) {
      throw ApiError.validation(
        `Transaction ${txHash} is a fee bump; only single transactions can be confirmed`,
      );
    }

    const { sourceAccount, call } = this.parsePurchaseCall(
      response.envelopeXdr,
      expectedContractId,
    );
    const sharePurchase = this.parseSharePurchaseEvent(
      this.extractContractEvents(response),
      expectedContractId,
    );
    if (!sharePurchase) {
      throw ApiError.validation(
        `Transaction ${txHash} emitted no SharePurchase event for contract ${expectedContractId}`,
      );
    }

    return {
      txHash: response.txHash,
      sourceAccount,
      contractId: expectedContractId,
      functionName: 'purchase_shares',
      call,
      sharePurchase,
    };
  }

  /**
   * Loads a submitted liquidation transaction from Soroban RPC and verifies
   * that it succeeded, invoked `liquidate` on the expected contract, emitted a
   * `Liquidation` event for the expected pool and borrower, and decodes the
   * returned `BorrowPosition` plus any `bad_debt` write-off event for the same
   * `(pool_id, borrower)` pair. The API never builds or submits liquidations.
   */
  async verifyLiquidationTransaction(
    txHash: string,
    expectedContractId: string,
    expectedPoolId: string,
    expectedBorrower: string,
  ): Promise<VerifiedLiquidationTransaction> {
    if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
      throw ApiError.badRequest('Transaction hash must be a 64-character hex string');
    }
    this.assertValidContractId(expectedContractId);

    const response = await this.getSorobanRpcServer().getTransaction(txHash);
    if (response.status === SorobanRpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw ApiError.notFound(`Transaction ${txHash} was not found on Soroban RPC`);
    }
    if (response.status !== SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      throw ApiError.validation(`Transaction ${txHash} did not succeed on-chain`);
    }
    if (response.feeBump) {
      throw ApiError.validation(
        `Transaction ${txHash} is a fee bump; only single transactions can be confirmed`,
      );
    }

    const { sourceAccount, call } = this.parseLiquidateCall(
      response.envelopeXdr,
      expectedContractId,
    );
    const events = this.extractContractEvents(response);
    const liquidation = this.parseLiquidationEvent(events, expectedContractId);
    if (!liquidation) {
      throw ApiError.validation(
        `Transaction ${txHash} emitted no Liquidation event for contract ${expectedContractId}`,
      );
    }
    if (liquidation.poolId !== expectedPoolId) {
      throw ApiError.validation(
        `Liquidation event pool_id ${liquidation.poolId} does not match expected pool ${expectedPoolId}`,
      );
    }
    if (liquidation.borrower !== expectedBorrower) {
      throw ApiError.validation(
        `Liquidation event borrower ${liquidation.borrower} does not match expected borrower ${expectedBorrower}`,
      );
    }

    const returnedPosition = this.parseLiquidateReturnValue(response);
    const badDebt = this.parseBadDebtEvent(
      events,
      expectedContractId,
      expectedPoolId,
      expectedBorrower,
    );

    return {
      txHash: response.txHash,
      sourceAccount,
      contractId: expectedContractId,
      functionName: 'liquidate',
      call,
      liquidation,
      returnedPosition,
      badDebt,
    };
  }

  /**
   * Simulates `get_pool(contractPoolId)` on the lending contract and returns
   * the pool's `asset_address`, or `null` when the pool does not exist. Used to
   * validate legacy pool links before saving them.
   */
  async simulateGetPool(
    contractId: string,
    contractPoolId: string,
  ): Promise<{ assetAddress: string } | null> {
    this.assertValidContractId(contractId);

    const rpcServer = this.getSorobanRpcServer();
    const sourceAccount = process.env.STELLAR_ADMIN_PUBLIC_KEY;
    if (!sourceAccount) {
      throw ApiError.badRequest('Soroban simulation requires a configured source account');
    }
    this.assertValidAddress(sourceAccount);

    const account = await rpcServer.getAccount(sourceAccount);
    const contract = new Contract(contractId);
    const transaction = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        toOperation(contract.call('get_pool', nativeToScVal(contractPoolId, { type: 'string' }))),
      )
      .setTimeout(30)
      .build();

    const simulation = await rpcServer.simulateTransaction(transaction);
    if (SorobanRpc.Api.isSimulationError(simulation)) {
      return null;
    }
    const retval = simulation.result?.retval;
    if (!retval || retval.type === 'scvVoid') {
      return null;
    }
    if (retval.type !== 'scvMap') {
      throw ApiError.validation('get_pool simulation returned an unexpected value');
    }

    const data = scValToNative(retval) as Record<string, unknown>;
    const assetAddress = data.asset_address;
    if (typeof assetAddress !== 'string' || assetAddress.length === 0) {
      throw ApiError.validation('get_pool simulation returned no asset_address');
    }
    return { assetAddress };
  }

  /**
   * Decodes the single `liquidate` invocation a confirmed transaction must
   * contain. Anything else is rejected.
   */
  private parseLiquidateCall(
    envelope: xdr.TransactionEnvelope,
    expectedContractId: string,
  ): { sourceAccount: string; call: VerifiedLiquidationTransaction['call'] } {
    const transaction = new Transaction(envelope, this.networkPassphrase);
    if (transaction.operations.length !== 1) {
      throw ApiError.validation(
        'A liquidation transaction must contain exactly one contract invocation',
      );
    }

    const [operation] = transaction.operations;
    if (operation?.type !== 'invokeHostFunction') {
      throw ApiError.validation('A liquidation transaction must invoke the lending contract');
    }

    const func = (operation as unknown as { func?: xdr.HostFunction }).func;
    if (!func || func.type !== 'hostFunctionTypeInvokeContract') {
      throw ApiError.validation('A liquidation transaction must invoke a contract function');
    }

    const { contractAddress, functionName, args } = func.invokeContract;
    const contractId = Address.fromScAddress(contractAddress).toString();
    if (contractId !== expectedContractId) {
      throw ApiError.validation(
        `Transaction invokes contract ${contractId}, expected ${expectedContractId}`,
      );
    }
    if (functionName.toString() !== 'liquidate') {
      throw ApiError.validation(`Transaction calls ${functionName.toString()}, expected liquidate`);
    }
    if (args.length !== 4) {
      throw ApiError.validation('liquidate must be called with exactly four arguments');
    }
    const [liquidatorArg, poolIdArg, borrowerArg, debtToCoverArg] = args;
    if (!liquidatorArg || !poolIdArg || !borrowerArg || !debtToCoverArg) {
      throw ApiError.validation('liquidate arguments are malformed');
    }

    return {
      sourceAccount: transaction.source,
      call: {
        liquidator: this.asNativeAddress(liquidatorArg),
        poolId: this.asNativeString(poolIdArg),
        borrower: this.asNativeAddress(borrowerArg),
        debtToCover: this.asNativeBigInt(debtToCoverArg),
      },
    };
  }

  /** Picks the `Liquidation` event out of a transaction's contract events. */
  private parseLiquidationEvent(
    events: RpcContractEvent[],
    expectedContractId: string,
  ): LiquidationEvent | null {
    for (const event of events) {
      const eventContractId = event.contractId
        ? Address.contract(event.contractId.toBytes()).toString()
        : null;
      if (eventContractId !== expectedContractId) {
        continue;
      }
      if (event.body.type !== 'v0') {
        continue;
      }
      const [topic] = event.body.v0.topics;
      if (topic?.type !== 'scvSymbol' || topic.value !== LIQUIDATION_EVENT) {
        continue;
      }
      if (event.body.v0.data.type !== 'scvMap') {
        continue;
      }

      const data = scValToNative(event.body.v0.data) as Record<string, unknown>;
      return {
        poolId: String(data.pool_id),
        borrower: String(data.borrower),
        liquidator: String(data.liquidator),
        debtRepaid: this.asEventAmount(data.debt_repaid),
        collateralSeized: this.asEventAmount(data.collateral_seized),
        penalty: this.asEventAmount(data.penalty),
      };
    }

    return null;
  }

  /** Picks the `bad_debt` event for the same pool and borrower, if present. */
  private parseBadDebtEvent(
    events: RpcContractEvent[],
    expectedContractId: string,
    expectedPoolId: string,
    expectedBorrower: string,
  ): BadDebtEvent | null {
    for (const event of events) {
      const eventContractId = event.contractId
        ? Address.contract(event.contractId.toBytes()).toString()
        : null;
      if (eventContractId !== expectedContractId) {
        continue;
      }
      if (event.body.type !== 'v0') {
        continue;
      }
      const [topic] = event.body.v0.topics;
      if (topic?.type !== 'scvSymbol' || topic.value !== BAD_DEBT_EVENT) {
        continue;
      }
      if (event.body.v0.data.type !== 'scvMap') {
        continue;
      }

      const data = scValToNative(event.body.v0.data) as Record<string, unknown>;
      const poolId = String(data.pool_id);
      const borrower = String(data.borrower);
      if (poolId !== expectedPoolId || borrower !== expectedBorrower) {
        continue;
      }
      return {
        poolId,
        borrower,
        amount: this.asEventAmount(data.amount),
        coveredByReserves: this.asEventAmount(data.covered_by_reserves),
        socialized: this.asEventAmount(data.socialized),
      };
    }

    return null;
  }

  /** Decodes the `BorrowPosition` returned by the `liquidate` call. */
  private parseLiquidateReturnValue(
    response: SorobanRpc.Api.GetSuccessfulTransactionResponse,
  ): LiquidateReturnedPosition {
    const meta = response.resultMetaXdr;
    let retval: xdr.ScVal | undefined;
    if (meta.type === 'v3' && meta.v3.sorobanMeta) {
      retval = meta.v3.sorobanMeta.returnValue;
    } else if (meta.type === 'v4' && meta.v4.sorobanMeta) {
      retval = meta.v4.sorobanMeta.returnValue ?? undefined;
    }
    if (!retval || retval.type !== 'scvMap') {
      throw ApiError.validation('liquidate transaction returned no BorrowPosition');
    }

    const data = scValToNative(retval) as Record<string, unknown>;
    return {
      principal: this.asEventAmount(data.principal),
      accruedInterest: this.asEventAmount(data.accrued_interest),
      collateralAmount: this.asEventAmount(data.collateral_amount),
    };
  }

  /**
   * Decodes the single `purchase_shares` invocation a confirmed transaction
   * must contain. Anything else (no invoke operation, several operations, a
   * different contract or function, malformed arguments) is rejected.
   */
  private parsePurchaseCall(
    envelope: xdr.TransactionEnvelope,
    expectedContractId: string,
  ): { sourceAccount: string; call: VerifiedPurchaseTransaction['call'] } {
    const transaction = new Transaction(envelope, this.networkPassphrase);
    if (transaction.operations.length !== 1) {
      throw ApiError.validation(
        'A share purchase transaction must contain exactly one contract invocation',
      );
    }

    const [operation] = transaction.operations;
    if (operation?.type !== 'invokeHostFunction') {
      throw ApiError.validation(
        'A share purchase transaction must invoke the tokenization contract',
      );
    }

    // The SDK types the parsed operation record loosely; at runtime an
    // invokeHostFunction operation always carries the xdr host function.
    const func = (operation as unknown as { func?: xdr.HostFunction }).func;
    if (!func || func.type !== 'hostFunctionTypeInvokeContract') {
      throw ApiError.validation('A share purchase transaction must invoke a contract function');
    }

    const { contractAddress, functionName, args } = func.invokeContract;
    const contractId = Address.fromScAddress(contractAddress).toString();
    if (contractId !== expectedContractId) {
      throw ApiError.validation(
        `Transaction invokes contract ${contractId}, expected ${expectedContractId}`,
      );
    }
    if (functionName.toString() !== 'purchase_shares') {
      throw ApiError.validation(
        `Transaction calls ${functionName.toString()}, expected purchase_shares`,
      );
    }
    if (args.length !== 4) {
      throw ApiError.validation('purchase_shares must be called with exactly four arguments');
    }
    const [buyerArg, propertyIdArg, amountArg, paymentTokenArg] = args;
    if (!buyerArg || !propertyIdArg || !amountArg || !paymentTokenArg) {
      throw ApiError.validation('purchase_shares arguments are malformed');
    }

    return {
      sourceAccount: transaction.source,
      call: {
        buyer: this.asNativeAddress(buyerArg),
        propertyId: this.asNativeBigInt(propertyIdArg),
        amount: this.asNativeBigInt(amountArg),
        paymentToken: this.asNativeAddress(paymentTokenArg),
      },
    };
  }

  /**
   * Picks the `SharePurchase` event out of a transaction's contract events,
   * decoded into the fields the controller verifies against the database.
   */
  private parseSharePurchaseEvent(
    events: RpcContractEvent[],
    expectedContractId: string,
  ): SharePurchaseEvent | null {
    for (const event of events) {
      const eventContractId = event.contractId
        ? Address.contract(event.contractId.toBytes()).toString()
        : null;
      if (eventContractId !== expectedContractId) {
        continue;
      }
      if (event.body.type !== 'v0') {
        continue;
      }
      const [topic] = event.body.v0.topics;
      if (topic?.type !== 'scvSymbol' || topic.value !== SHARE_PURCHASE_EVENT) {
        continue;
      }
      if (event.body.v0.data.type !== 'scvMap') {
        continue;
      }

      const data = scValToNative(event.body.v0.data) as Record<string, unknown>;
      return {
        propertyId: String(data.property_id),
        buyer: String(data.buyer),
        shares: this.asEventAmount(data.shares),
        totalCost: this.asEventAmount(data.total_cost),
      };
    }

    return null;
  }

  /** Contract events of a successful transaction, from RPC or its meta. */
  private extractContractEvents(
    response: SorobanRpc.Api.GetSuccessfulTransactionResponse,
  ): RpcContractEvent[] {
    const fromRpc = (response.events?.contractEventsXdr ?? []).flat();
    if (fromRpc.length > 0) {
      return fromRpc;
    }

    // Older RPC servers do not return `events`; fall back to the meta so
    // confirmation still works against them.
    const meta = response.resultMetaXdr;
    if (meta.type === 'v3' && meta.v3.sorobanMeta) {
      return [...meta.v3.sorobanMeta.events];
    }
    if (meta.type === 'v4') {
      return meta.v4.events.map((event) => event.event);
    }
    return [];
  }

  private asNativeAddress(value: xdr.ScVal): string {
    if (value.type !== 'scvAddress') {
      throw ApiError.validation('Expected a Stellar address argument');
    }
    return Address.fromScAddress(value.address).toString();
  }

  private asNativeBigInt(value: xdr.ScVal): bigint {
    const native = scValToNative(value);
    if (typeof native === 'bigint') {
      return native;
    }
    if (typeof native === 'number' && Number.isInteger(native)) {
      return BigInt(native);
    }
    throw ApiError.validation('Expected an integer argument');
  }

  private asNativeString(value: xdr.ScVal): string {
    const native = scValToNative(value);
    if (typeof native === 'string') {
      return native;
    }
    throw ApiError.validation('Expected a string argument');
  }

  private asEventAmount(value: unknown): bigint {
    if (typeof value === 'bigint') {
      return value;
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return BigInt(value);
    }
    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      return BigInt(value);
    }
    throw ApiError.validation('SharePurchase event is missing an integer amount');
  }

  /** Prefers the underlying cause's message over the generic wrapper. */
  private describeError(error: unknown, fallback: string): string {
    if (error instanceof Error) {
      if (error.cause instanceof Error) {
        return `${fallback}: ${error.cause.message}`;
      }
      return error.message;
    }
    return fallback;
  }

  async submitWhitelistApprove(
    contractId: string,
    adminPublicKey: string,
    adminSecret: string,
    walletAddress: string,
  ): Promise<string> {
    return this.submitWhitelistMutation(
      contractId,
      adminPublicKey,
      adminSecret,
      walletAddress,
      'approve',
    );
  }

  async submitWhitelistRevoke(
    contractId: string,
    adminPublicKey: string,
    adminSecret: string,
    walletAddress: string,
  ): Promise<string> {
    return this.submitWhitelistMutation(
      contractId,
      adminPublicKey,
      adminSecret,
      walletAddress,
      'revoke',
    );
  }

  private async submitWhitelistMutation(
    contractId: string,
    adminPublicKey: string,
    adminSecret: string,
    walletAddress: string,
    method: 'approve' | 'revoke',
  ): Promise<string> {
    this.assertValidContractId(contractId);
    this.assertValidAddress(adminPublicKey);
    this.assertValidAddress(walletAddress);

    const signer = Keypair.fromSecret(adminSecret);
    if (signer.publicKey() !== adminPublicKey) {
      throw ApiError.internal('Configured admin secret does not match the admin public key');
    }

    try {
      const rpcServer = this.getSorobanRpcServer();
      const account = await rpcServer.getAccount(adminPublicKey);
      const contract = new Contract(contractId);
      const transaction = new TransactionBuilder(account, {
        fee: '100',
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(
          toOperation(
            contract.call(
              method,
              nativeToScVal(adminPublicKey, { type: 'address' }),
              nativeToScVal(walletAddress, { type: 'address' }),
            ),
          ),
        )
        .setTimeout(30)
        .build();

      let preparedTransaction: Transaction;
      try {
        preparedTransaction = await rpcServer.prepareTransaction(transaction);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const contractErrorCode = message.match(/Error\(Contract,\s*#?(\d+)\)/)?.[1];
        const contractError = contractErrorCode
          ? Object.entries(WhitelistError).find(([code]) => code === contractErrorCode)?.[1].message
          : undefined;
        const detail = contractError
          ? `${contractError} (contract error ${contractErrorCode})`
          : message;
        throw new ApiError(
          502,
          'WHITELIST_SIMULATION_FAILED',
          `Whitelist ${method} simulation failed: ${detail}`,
        );
      }

      preparedTransaction.sign(signer);
      const submission = await rpcServer.sendTransaction(preparedTransaction);
      if (submission.status === 'ERROR') {
        throw new ApiError(
          502,
          'WHITELIST_SUBMISSION_FAILED',
          `Soroban RPC rejected the whitelist ${method} transaction`,
        );
      }
      if (submission.status !== 'PENDING' && submission.status !== 'DUPLICATE') {
        throw new ApiError(
          503,
          'WHITELIST_SUBMISSION_UNAVAILABLE',
          `Soroban RPC could not accept the whitelist ${method} transaction`,
        );
      }

      const deadline = Date.now() + WHITELIST_TRANSACTION_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const result = await rpcServer.getTransaction(submission.hash);
        if (result.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
          return result.txHash;
        }
        if (result.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
          throw new ApiError(
            502,
            'WHITELIST_TRANSACTION_FAILED',
            `Soroban whitelist ${method} transaction ${submission.hash} failed`,
          );
        }

        const remainingTime = deadline - Date.now();
        if (remainingTime > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(WHITELIST_TRANSACTION_POLL_INTERVAL_MS, remainingTime)),
          );
        }
      }

      throw new ApiError(
        504,
        'WHITELIST_TRANSACTION_TIMEOUT',
        `Soroban whitelist ${method} transaction ${submission.hash} was not confirmed before timeout`,
      );
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      throw new ApiError(
        503,
        'WHITELIST_RPC_UNAVAILABLE',
        `Soroban RPC failed during whitelist ${method}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  createKeypair(): { publicKey: string; secretKey: string } {
    const keypair = Keypair.random();

    return {
      publicKey: keypair.publicKey(),
      secretKey: keypair.secret(),
    };
  }

  validateAddress(address: string): boolean {
    return StrKey.isValidEd25519PublicKey(address);
  }

  assertValidAddress(address: string): void {
    if (!this.validateAddress(address)) {
      throw ApiError.badRequest('Invalid Stellar address format');
    }
  }

  validateContractId(contractId: string): boolean {
    return /^C[A-Z2-7]{55}$/.test(contractId);
  }

  assertValidContractId(contractId: string): void {
    if (!this.validateContractId(contractId)) {
      throw ApiError.badRequest('Invalid Soroban contract ID format');
    }
  }

  private async callContractLegacy(
    contractId: string,
    method: string,
    args: unknown[],
    sourceAccount: string,
  ): Promise<string> {
    const accountRecord = await this.server.accounts().accountId(sourceAccount).call();
    const account = new Account(accountRecord.id, accountRecord.sequence);
    const contract = new Contract(contractId);

    const transaction = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(toOperation(contract.call(method, ...(args as xdr.ScVal[]))))
      .setTimeout(30)
      .build();

    return transaction.toXDR();
  }

  private createRealEstateClient(
    contractId: string,
    publicKey?: string,
    signerSecret?: string,
  ): RealEstateTokenContractClient {
    return RealEstateTokenContractClient.fromConfig(
      this.getSorobanClientConfig(contractId, publicKey, signerSecret),
    );
  }

  private createDefiLendingClient(
    contractId: string,
    publicKey?: string,
    signerSecret?: string,
  ): DefiLendingContractClient {
    return DefiLendingContractClient.fromConfig(
      this.getSorobanClientConfig(contractId, publicKey, signerSecret),
    );
  }

  private getSorobanClientConfig(contractId: string, publicKey?: string, signerSecret?: string) {
    if (!signerSecret) {
      return {
        contractId,
        networkPassphrase: this.networkPassphrase,
        rpcUrl: this.sorobanRpcUrl,
        publicKey,
      };
    }

    const signer = createNodeContractSigner(signerSecret, this.networkPassphrase);
    if (publicKey && signer.publicKey !== publicKey) {
      throw new Error('Signer secret does not match the provided source account');
    }

    return {
      contractId,
      networkPassphrase: this.networkPassphrase,
      rpcUrl: this.sorobanRpcUrl,
      publicKey: signer.publicKey,
      signTransaction: signer.signTransaction,
    };
  }

  private async buildTypedContractTransaction(
    contractId: string,
    method: string,
    args: unknown[],
    sourceAccount: string,
    signerSecret?: string,
  ) {
    const tokenClient = this.createRealEstateClient(contractId, sourceAccount, signerSecret);
    const lendingClient = this.createDefiLendingClient(contractId, sourceAccount, signerSecret);

    switch (method) {
      case 'mint_shares':
        return tokenClient.mintShares({
          admin: this.asAddress(args[0]),
          propertyId: this.asBigInt(args[1]),
          recipient: this.asAddress(args[2]),
          amount: this.asBigInt(args[3]),
        });
      case 'burn_shares':
        return tokenClient.burnShares({
          owner: this.asAddress(args[0]),
          propertyId: this.asBigInt(args[1]),
          amount: this.asBigInt(args[2]),
        });
      case 'get_balance':
        return tokenClient.getBalance({
          propertyId: this.asBigInt(args[0]),
          owner: this.asAddress(args[1]),
        });
      case 'get_total_shares':
        return tokenClient.getTotalShares(this.asBigInt(args[0]));
      case 'transfer_shares':
        return tokenClient.transferShares({
          from: this.asAddress(args[0]),
          to: this.asAddress(args[1]),
          propertyId: this.asBigInt(args[2]),
          amount: this.asBigInt(args[3]),
        });
      // SEP-41 token transfer allowance, not the pilot-whitelist approve.
      case 'approve':
        return tokenClient.approve({
          owner: this.asAddress(args[0]),
          spender: this.asAddress(args[1]),
          propertyId: this.asBigInt(args[2]),
          amount: this.asBigInt(args[3]),
        });
      case 'transfer_from':
        return tokenClient.transferFrom({
          spender: this.asAddress(args[0]),
          from: this.asAddress(args[1]),
          to: this.asAddress(args[2]),
          propertyId: this.asBigInt(args[3]),
          amount: this.asBigInt(args[4]),
        });
      case 'purchase_shares':
        return tokenClient.purchaseShares({
          buyer: this.asAddress(args[0]),
          propertyId: this.asBigInt(args[1]),
          amount: this.asBigInt(args[2]),
          paymentToken: this.asAddress(args[3]),
        });
      case 'create_pool':
        return lendingClient.createPool({
          admin: this.asAddress(args[0]),
          poolId: this.asString(args[1]),
          name: this.asString(args[2]),
          asset: this.asString(args[3]),
          assetAddress: this.asAddress(args[4]),
          collateralFactor: this.asBigInt(args[5]),
          liquidationThreshold: this.asBigInt(args[6]),
          liquidationPenalty: this.asBigInt(args[7]),
          closeFactor: this.asBigInt(args[8]),
          reserveFactor: this.asNumber(args[9]),
        });
      // create_pool is not routed through the generated client: its
      // createPool has no close_factor argument, so it is built with explicit
      // ScVals in createLendingPool.
      case 'deposit':
        return lendingClient.deposit({
          actor: this.asAddress(args[0]),
          poolId: this.asString(args[1]),
          amount: this.asBigInt(args[2]),
        });
      case 'withdraw':
        return lendingClient.withdraw({
          actor: this.asAddress(args[0]),
          poolId: this.asString(args[1]),
          amount: this.asBigInt(args[2]),
        });
      case 'borrow':
        return lendingClient.borrow({
          actor: this.asAddress(args[0]),
          poolId: this.asString(args[1]),
          amount: this.asBigInt(args[2]),
          collateralAsset: this.asAddress(args[3]),
          collateralAmount: this.asBigInt(args[4]),
        });
      case 'repay':
        return lendingClient.repay({
          actor: this.asAddress(args[0]),
          poolId: this.asString(args[1]),
          amount: this.asBigInt(args[2]),
        });
      case 'accrue_interest':
        return lendingClient.accrueInterest(this.asString(args[0]));
      case 'get_pool':
        return lendingClient.getPool(this.asString(args[0]));
      case 'get_user_deposits':
        return lendingClient.getUserDeposits(this.asAddress(args[0]));
      case 'get_total_deposits':
        return lendingClient.getTotalDeposits(this.asString(args[0]));
      case 'get_total_borrows':
        return lendingClient.getTotalBorrows(this.asString(args[0]));
      case 'get_user_borrows':
        return lendingClient.getUserBorrows(this.asAddress(args[0]));
      case 'get_interest_index':
        return lendingClient.getInterestIndex(this.asString(args[0]));
      case 'get_deposit_position':
        return lendingClient.getDepositPosition({
          user: this.asAddress(args[0]),
          poolId: this.asString(args[1]),
        });
      case 'get_borrow_position':
        return lendingClient.getBorrowPosition({
          user: this.asAddress(args[0]),
          poolId: this.asString(args[1]),
        });
      case 'set_oracle':
        return lendingClient.setOracle(this.asAddress(args[0]), this.asAddress(args[1]));
      case 'set_oracle_config':
        return lendingClient.setOracleConfig(
          this.asAddress(args[0]),
          this.asBigInt(args[1]),
          this.asBigInt(args[2]),
        );
      case 'get_oracle_config':
        return lendingClient.getOracleConfig();
      default:
        return null;
    }
  }

  private asAddress(value: unknown): string {
    if (typeof value !== 'string') {
      throw new Error('Expected Stellar address string');
    }

    return value;
  }

  private asString(value: unknown): string {
    if (typeof value !== 'string') {
      throw new Error('Expected string argument');
    }

    return value;
  }

  private asBigInt(value: unknown): bigint {
    if (typeof value === 'bigint') {
      return value;
    }

    if (typeof value === 'number' && Number.isInteger(value)) {
      return BigInt(value);
    }

    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      return BigInt(value);
    }

    throw new Error('Expected integer-compatible Soroban argument');
  }

  private asNumber(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      return Number.parseInt(value, 10);
    }

    throw new Error('Expected numeric argument');
  }

  private getSentTransactionHash(sentTransaction: {
    sendTransactionResponse?: { hash?: string };
    getTransactionResponse?: { txHash?: string };
  }): string {
    const hash =
      sentTransaction.sendTransactionResponse?.hash ??
      sentTransaction.getTransactionResponse?.txHash;

    if (!hash) {
      throw new Error('Unable to determine submitted Soroban transaction hash');
    }

    return hash;
  }
}

export const stellarService = new StellarService();
