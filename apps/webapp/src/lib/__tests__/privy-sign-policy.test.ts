import { describe, expect, test, mock, beforeEach } from "bun:test";
import {
  Address,
  Keypair,
  Operation,
  Account,
  Transaction,
  TransactionBuilder,
  Networks,
  xdr,
  StrKey,
  Asset,
} from "@stellar/stellar-sdk";

// Mock @akkuea/shared before importing the policy module so the allowlist is
// built with test contract IDs. The contract IDs are the real testnet values
// from contracts.testnet.json (each exactly 56 base32 characters).
mock.module("@akkuea/shared", () => ({
  CONTRACT_IDS: {
    REAL_ESTATE_TOKEN: {
      TESTNET: "CBFQV2RY5VHVFU3HT2I72FLXWY5YNZC37LWJSOZQCX45B76NBO4YZHM4",
      MAINNET: "",
    },
    DEFI_LENDING: {
      TESTNET: "CBFOZBCYMIDIZLNHT6ANMBU6LSGC6REM6Z5M4ST35E5T5FDWWZAWZLTX",
      MAINNET: "",
    },
    PILOT_PAYOUT_SPLIT: { TESTNET: "", MAINNET: "" },
    PILOT_INCOME_TOKEN: { TESTNET: "", MAINNET: "" },
    PILOT_WHITELIST: { TESTNET: "", MAINNET: "" },
    USDC_TOKEN: { TESTNET: "", MAINNET: "" },
  },
}));

// Mock pilot config before importing the policy module.
mock.module("@/services/pilot/config", () => ({
  pilotContractIds: () => ({
    payoutSplit: "CBGDO2GUWYSDU4SK3SNJJHYX6HRADUNXCU7TKJFFGLRWA4FSRZNLAJ4J",
    incomeToken: "CDQYJRBYP62Y2BSMDEUBJYM2I4V3JE2RL7TCR3JPTW42NRLUXWKUS3MZ",
    whitelist: "CAOIML5WZYESSX5CPRFHA2OY7UXVW2ISJLL362OVX7MY3G7CMRWN3QA4",
  }),
  resolvePilotNetwork: () => "TESTNET",
  pilotNetworkPassphrase: () => Networks.TESTNET,
}));

import {
  validateSigningPolicy,
  SIGNING_POLICY_REJECTED,
  MAX_TIME_FUTURE_SECONDS,
  SigningPolicyAllowed,
} from "../privy-sign-policy";

function isAllowed(
  result: ReturnType<typeof validateSigningPolicy>,
): result is SigningPolicyAllowed {
  return result.ok;
}

const TESTNET_PASSPHRASE = Networks.TESTNET;

const REAL_ESTATE_CONTRACT_ID =
  "CBFQV2RY5VHVFU3HT2I72FLXWY5YNZC37LWJSOZQCX45B76NBO4YZHM4";
const DEFI_LENDING_CONTRACT_ID =
  "CBFOZBCYMIDIZLNHT6ANMBU6LSGC6REM6Z5M4ST35E5T5FDWWZAWZLTX";
const PAYOUT_SPLIT_CONTRACT_ID =
  "CBGDO2GUWYSDU4SK3SNJJHYX6HRADUNXCU7TKJFFGLRWA4FSRZNLAJ4J";
const UNKNOWN_CONTRACT_ID = StrKey.encodeContract(
  Keypair.random().rawPublicKey(),
);

function buildInvokeHostFunctionOp(
  contractId: string,
  functionName: string,
): ReturnType<typeof Operation.invokeHostFunction> {
  const contractBytes = StrKey.decodeContract(contractId);
  const contractAddress = xdr.ScAddress.scAddressTypeContract(
    new xdr.ContractId(contractBytes),
  );
  const invokeArgs = new xdr.InvokeContractArgs({
    contractAddress,
    functionName,
    args: [],
  });
  const hostFunction =
    xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs);
  return Operation.invokeHostFunction({ func: hostFunction });
}

function buildTx(
  kp: Keypair,
  ops: ReturnType<typeof Operation.invokeHostFunction>[],
  maxTimeSecs: number,
): string {
  const account = new Account(kp.publicKey(), "1");
  const builder = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: TESTNET_PASSPHRASE,
  });
  for (const op of ops) {
    builder.addOperation(op);
  }
  builder.setTimeout(maxTimeSecs - Math.floor(Date.now() / 1000));
  return builder.build().toXDR();
}

function buildSimpleTx(
  kp: Keypair,
  op: ReturnType<typeof Operation.invokeHostFunction>,
  maxTimeSecs: number,
): string {
  return buildTx(kp, [op], maxTimeSecs);
}

describe("validateSigningPolicy", () => {
  let kp: Keypair;

  beforeEach(() => {
    kp = Keypair.random();
  });

  test("allows a purchase_shares invocation on the real estate token contract with short maxTime", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(
      REAL_ESTATE_CONTRACT_ID,
      "purchase_shares",
    );
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
    if (isAllowed(result)) {
      expect(result.contractId).toBe(REAL_ESTATE_CONTRACT_ID);
      expect(result.functionName).toBe("purchase_shares");
      expect(result.contractLabel).toBe("Real Estate Token");
    }
  });

  test("allows execute_distribution on the pilot payout split contract", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(
      PAYOUT_SPLIT_CONTRACT_ID,
      "execute_distribution",
    );
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
    if (isAllowed(result)) {
      expect(result.contractId).toBe(PAYOUT_SPLIT_CONTRACT_ID);
      expect(result.functionName).toBe("execute_distribution");
    }
  });

  test("allows record_evidence on the pilot payout split contract", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(
      PAYOUT_SPLIT_CONTRACT_ID,
      "record_evidence",
    );
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
  });

  test("allows exit on the pilot payout split contract", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(PAYOUT_SPLIT_CONTRACT_ID, "exit");
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
  });

  test("rejects a payment operation", () => {
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .addOperation(
        Operation.payment({
          destination: Keypair.random().publicKey(),
          asset: Asset.native(),
          amount: "100",
        }),
      )
      .setTimeout(60)
      .build();
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
      expect(result.reason).toContain("payment");
    }
  });

  test("rejects an accountMerge operation", () => {
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .addOperation(
        Operation.accountMerge({
          destination: Keypair.random().publicKey(),
        }),
      )
      .setTimeout(60)
      .build();
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
    }
  });

  test("rejects a setOptions operation", () => {
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .addOperation(
        Operation.setOptions({
          lowThreshold: 1,
        }),
      )
      .setTimeout(60)
      .build();
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
    }
  });

  test("rejects a manageData operation", () => {
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .addOperation(
        Operation.manageData({
          name: "key",
          value: "value",
        }),
      )
      .setTimeout(60)
      .build();
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
    }
  });

  test("rejects a two-operation transaction", () => {
    const now = Math.floor(Date.now() / 1000);
    const op1 = buildInvokeHostFunctionOp(
      REAL_ESTATE_CONTRACT_ID,
      "purchase_shares",
    );
    const op2 = buildInvokeHostFunctionOp(
      REAL_ESTATE_CONTRACT_ID,
      "purchase_shares",
    );
    const txXdr = buildTx(kp, [op1, op2], now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
      expect(result.reason).toContain("one operation");
    }
  });

  test("rejects an invocation of a contract outside the allowlist", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(
      UNKNOWN_CONTRACT_ID,
      "purchase_shares",
    );
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
      expect(result.reason).toContain("not in the signing allowlist");
    }
  });

  test("rejects an allowed contract with a function outside its allowlist", () => {
    const now = Math.floor(Date.now() / 1000);
    // deposit is allowed on DEFI_LENDING but not on REAL_ESTATE_TOKEN
    const op = buildInvokeHostFunctionOp(REAL_ESTATE_CONTRACT_ID, "deposit");
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
      expect(result.reason).toContain("not allowed");
    }
  });

  test("rejects a transaction without maxTime", () => {
    const op = buildInvokeHostFunctionOp(
      REAL_ESTATE_CONTRACT_ID,
      "purchase_shares",
    );
    const account = new Account(kp.publicKey(), "1");
    // setTimeout(0) sets maxTime=0, meaning no expiry (never expires)
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .setTimeout(0)
      .addOperation(op);
    const result = validateSigningPolicy(tx.build());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
      expect(result.reason).toContain("maxTime");
    }
  });

  test("rejects a transaction with maxTime in the past", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(
      REAL_ESTATE_CONTRACT_ID,
      "purchase_shares",
    );
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .setTimeout(now - 60) // maxTime 1 minute in the past
      .addOperation(op);
    const result = validateSigningPolicy(tx.build());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
      expect(result.reason).toContain("future");
    }
  });

  test("rejects a transaction with maxTime too far in the future", () => {
    const op = buildInvokeHostFunctionOp(
      REAL_ESTATE_CONTRACT_ID,
      "purchase_shares",
    );
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .setTimeout(MAX_TIME_FUTURE_SECONDS + 60)
      .addOperation(op);
    const result = validateSigningPolicy(tx.build());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
      expect(result.reason).toContain("300 seconds");
    }
  });

  test("allows maxTime exactly at the limit", () => {
    const op = buildInvokeHostFunctionOp(
      REAL_ESTATE_CONTRACT_ID,
      "purchase_shares",
    );
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .setTimeout(MAX_TIME_FUTURE_SECONDS)
      .addOperation(op);
    const result = validateSigningPolicy(tx.build());

    expect(result.ok).toBe(true);
  });

  test("rejects a zero-operation transaction", () => {
    const account = new Account(kp.publicKey(), "1");
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    }).setTimeout(60);
    const result = validateSigningPolicy(tx.build());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(SIGNING_POLICY_REJECTED);
    }
  });

  test("decodes arguments into the summary", () => {
    const buyer = kp.publicKey();
    const propertyId = BigInt(42);
    const amount = BigInt(1000);
    const paymentToken = "USDC";

    const contractBytes = StrKey.decodeContract(REAL_ESTATE_CONTRACT_ID);
    const contractAddress = xdr.ScAddress.scAddressTypeContract(
      new xdr.ContractId(contractBytes),
    );
    const invokeArgs = new xdr.InvokeContractArgs({
      contractAddress,
      functionName: "purchase_shares",
      args: [
        Address.fromString(buyer).toScVal(),
        xdr.ScVal.scvU64(propertyId),
        xdr.ScVal.scvU64(amount),
        xdr.ScVal.scvString(paymentToken),
      ],
    });
    const hostFunction =
      xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs);
    const op = Operation.invokeHostFunction({ func: hostFunction });

    const account = new Account(kp.publicKey(), "1");
    const builder = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: TESTNET_PASSPHRASE,
    })
      .setTimeout(60)
      .addOperation(op);
    const tx = builder.build();

    const result = validateSigningPolicy(tx);
    expect(result.ok).toBe(true);
    if (isAllowed(result)) {
      expect(result.args.arg_0).toBe(buyer);
      expect(result.args.arg_1).toBe(propertyId);
      expect(result.args.arg_2).toBe(amount);
      expect(result.args.arg_3).toBe(paymentToken);
    }
  });

  test("MAX_TIME_FUTURE_SECONDS is 300 (5 minutes)", () => {
    expect(MAX_TIME_FUTURE_SECONDS).toBe(5 * 60);
  });

  test("deposit is allowed on the DEFI_LENDING contract", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(DEFI_LENDING_CONTRACT_ID, "deposit");
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
  });

  test("borrow is allowed on the DEFI_LENDING contract", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(DEFI_LENDING_CONTRACT_ID, "borrow");
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
  });

  test("repay is allowed on the DEFI_LENDING contract", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(DEFI_LENDING_CONTRACT_ID, "repay");
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
  });

  test("withdraw is allowed on the DEFI_LENDING contract", () => {
    const now = Math.floor(Date.now() / 1000);
    const op = buildInvokeHostFunctionOp(DEFI_LENDING_CONTRACT_ID, "withdraw");
    const txXdr = buildSimpleTx(kp, op, now + 60);
    const tx = TransactionBuilder.fromXDR(
      txXdr,
      TESTNET_PASSPHRASE,
    ) as Transaction;
    const result = validateSigningPolicy(tx);

    expect(result.ok).toBe(true);
  });
});
