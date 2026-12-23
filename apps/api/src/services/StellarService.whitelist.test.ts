import { afterEach, describe, expect, it, mock } from 'bun:test';
import { Account, Keypair, Networks, rpc as SorobanRpc, Transaction } from '@stellar/stellar-sdk';
import { StellarService } from './StellarService';

const NETWORK_PASSPHRASE = Networks.TESTNET;
const CONTRACT_ID = 'CDQYJRBYP62Y2BSMDEUBJYM2I4V3JE2RL7TCR3JPTW42NRLUXWKUS3MZ';
const TX_HASH = 'a'.repeat(64);

interface MockRpcServer {
  getAccount: ReturnType<typeof mock>;
  prepareTransaction: ReturnType<typeof mock>;
  sendTransaction: ReturnType<typeof mock>;
  getTransaction: ReturnType<typeof mock>;
}

function createRpcServer(admin: Keypair): MockRpcServer {
  return {
    getAccount: mock(async () => new Account(admin.publicKey(), '1')),
    prepareTransaction: mock(async (transaction: Transaction) => transaction),
    sendTransaction: mock(async () => ({ status: 'PENDING', hash: TX_HASH })),
    getTransaction: mock(async () => ({
      status: SorobanRpc.Api.GetTransactionStatus.SUCCESS,
      txHash: TX_HASH,
    })),
  };
}

function createService(rpcServer: MockRpcServer): StellarService {
  return new StellarService(
    undefined,
    NETWORK_PASSPHRASE,
    rpcServer as unknown as InstanceType<typeof SorobanRpc.Server>,
  );
}

describe('StellarService whitelist transactions', () => {
  afterEach(() => {
    mock.restore();
  });

  it('prepares, signs, submits, and confirms approval through Soroban RPC', async () => {
    const admin = Keypair.random();
    const rpcServer = createRpcServer(admin);
    const service = createService(rpcServer);

    const hash = await service.submitWhitelistApprove(
      CONTRACT_ID,
      admin.publicKey(),
      admin.secret(),
      Keypair.random().publicKey(),
    );

    expect(hash).toBe(TX_HASH);
    expect(rpcServer.getAccount).toHaveBeenCalledWith(admin.publicKey());
    expect(rpcServer.prepareTransaction).toHaveBeenCalledTimes(1);
    const preparedTransaction = rpcServer.prepareTransaction.mock.calls[0]?.[0] as Transaction;
    expect(preparedTransaction.signatures).toHaveLength(1);
    expect(rpcServer.sendTransaction).toHaveBeenCalledTimes(1);
    expect(rpcServer.getTransaction).toHaveBeenCalledWith(TX_HASH);
  });

  it('uses the same simulated RPC path for revocation', async () => {
    const admin = Keypair.random();
    const rpcServer = createRpcServer(admin);
    const service = createService(rpcServer);

    await expect(
      service.submitWhitelistRevoke(
        CONTRACT_ID,
        admin.publicKey(),
        admin.secret(),
        Keypair.random().publicKey(),
      ),
    ).resolves.toBe(TX_HASH);

    expect(rpcServer.prepareTransaction).toHaveBeenCalledTimes(1);
    expect(rpcServer.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('returns a typed error with the contract error when simulation fails', async () => {
    const admin = Keypair.random();
    const rpcServer = createRpcServer(admin);
    rpcServer.prepareTransaction.mockRejectedValue(new Error('HostError: Error(Contract, #5)'));
    const service = createService(rpcServer);

    await expect(
      service.submitWhitelistApprove(
        CONTRACT_ID,
        admin.publicKey(),
        admin.secret(),
        Keypair.random().publicKey(),
      ),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'WHITELIST_SIMULATION_FAILED',
      message: expect.stringContaining('ContractPaused'),
    });

    expect(rpcServer.sendTransaction).not.toHaveBeenCalled();
  });

  it('does not return a hash when Soroban reports a failed transaction', async () => {
    const admin = Keypair.random();
    const rpcServer = createRpcServer(admin);
    rpcServer.getTransaction.mockResolvedValue({
      status: SorobanRpc.Api.GetTransactionStatus.FAILED,
      txHash: TX_HASH,
    });
    const service = createService(rpcServer);

    await expect(
      service.submitWhitelistRevoke(
        CONTRACT_ID,
        admin.publicKey(),
        admin.secret(),
        Keypair.random().publicKey(),
      ),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'WHITELIST_TRANSACTION_FAILED',
    });
  });

  it('returns a typed timeout when the submitted transaction never confirms', async () => {
    const admin = Keypair.random();
    const rpcServer = createRpcServer(admin);
    rpcServer.getTransaction.mockResolvedValue({
      status: SorobanRpc.Api.GetTransactionStatus.NOT_FOUND,
    });
    const originalNow = Date.now;
    let nowCalls = 0;
    rpcServer.sendTransaction.mockImplementation(async () => {
      const start = originalNow();
      Date.now = () => {
        nowCalls += 1;
        return nowCalls <= 2 ? start : start + 60_001;
      };
      return { status: 'PENDING', hash: TX_HASH };
    });
    const service = createService(rpcServer);

    try {
      await expect(
        service.submitWhitelistApprove(
          CONTRACT_ID,
          admin.publicKey(),
          admin.secret(),
          Keypair.random().publicKey(),
        ),
      ).rejects.toMatchObject({
        statusCode: 504,
        code: 'WHITELIST_TRANSACTION_TIMEOUT',
      });
      expect(rpcServer.getTransaction).toHaveBeenCalledTimes(1);
    } finally {
      Date.now = originalNow;
    }
  });
});
