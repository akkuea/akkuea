import { describe, test, expect } from "bun:test";
import type { Client as CombinedContractClient } from "../src/contracts/generated/rwaDefi.js";
import { DefiLendingContractClient } from "../src/contracts/defiLending.js";
import { RealEstateTokenContractClient } from "../src/contracts/realEstateToken.js";

type Call = { method: string; args: unknown; options: unknown };

const mockConfig = {
  contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  rpcUrl: "https://mock-rpc.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
};

function recordingClient(calls: Call[]): CombinedContractClient {
  const record =
    (method: string) => async (args: unknown, options?: unknown) => {
      calls.push({ method, args, options });
      return `tx:${method}`;
    };

  return new Proxy(
    {},
    {
      get: (_target, property) => record(String(property)),
    },
  ) as CombinedContractClient;
}

describe("DefiLendingContractClient", () => {
  test("fromConfig constructs a client", () => {
    const client = DefiLendingContractClient.fromConfig(mockConfig);
    expect(client).toBeDefined();
  });

  test("createPool sends close_factor in contract argument order", async () => {
    const calls: Call[] = [];
    const client = new DefiLendingContractClient(recordingClient(calls));

    const result = await client.createPool({
      admin: "GADMIN",
      poolId: "pool-1",
      name: "Pool One",
      asset: "USDC",
      assetAddress: "CASSET",
      collateralFactor: BigInt(750_000_000_000_000_000),
      liquidationThreshold: BigInt(800_000_000_000_000_000),
      liquidationPenalty: BigInt(50_000_000_000_000_000),
      closeFactor: BigInt(500_000_000_000_000_000),
      reserveFactor: 1000,
    });

    expect(result).toBe("tx:create_pool");
    expect(calls).toEqual([
      {
        method: "create_pool",
        args: {
          admin: "GADMIN",
          pool_id: "pool-1",
          name: "Pool One",
          asset: "USDC",
          asset_address: "CASSET",
          collateral_factor: BigInt(750_000_000_000_000_000),
          liquidation_threshold: BigInt(800_000_000_000_000_000),
          liquidation_penalty: BigInt(50_000_000_000_000_000),
          close_factor: BigInt(500_000_000_000_000_000),
          reserve_factor: 1000,
        },
        options: undefined,
      },
    ]);
  });

  test("liquidate maps wrapper fields to contract arguments", async () => {
    const calls: Call[] = [];
    const client = new DefiLendingContractClient(recordingClient(calls));

    const result = await client.liquidate({
      liquidator: "GLIQUIDATOR",
      poolId: "pool-1",
      borrowerAddress: "GBORROWER",
      debtToCover: BigInt(250),
    });

    expect(result).toBe("tx:liquidate");
    expect(calls).toEqual([
      {
        method: "liquidate",
        args: {
          liquidator: "GLIQUIDATOR",
          pool_id: "pool-1",
          borrower_address: "GBORROWER",
          debt_to_cover: BigInt(250),
        },
        options: undefined,
      },
    ]);
  });

  test("getHealthFactor maps user and pool", async () => {
    const calls: Call[] = [];
    const client = new DefiLendingContractClient(recordingClient(calls));

    const result = await client.getHealthFactor({
      user: "GBORROWER",
      poolId: "pool-1",
    });

    expect(result).toBe("tx:get_health_factor");
    expect(calls).toEqual([
      {
        method: "get_health_factor",
        args: { user: "GBORROWER", pool_id: "pool-1" },
        options: undefined,
      },
    ]);
  });

  test("forwards the remaining lending wrapper calls", async () => {
    const calls: Call[] = [];
    const client = new DefiLendingContractClient(recordingClient(calls));
    const action = { actor: "GUSER", poolId: "pool-1", amount: BigInt(10) };
    const user = { user: "GUSER", poolId: "pool-1" };

    expect(await client.deposit(action)).toBe("tx:deposit");
    expect(await client.withdraw(action)).toBe("tx:withdraw");
    expect(
      await client.borrow({
        ...action,
        collateralAsset: "CCOLLATERAL",
        collateralAmount: BigInt(20),
      }),
    ).toBe("tx:borrow");
    expect(await client.repay(action)).toBe("tx:repay");
    expect(await client.accrueInterest("pool-1")).toBe("tx:accrue_interest");
    expect(await client.getPool("pool-1")).toBe("tx:get_pool");
    expect(await client.getUserDeposits("GUSER")).toBe("tx:get_user_deposits");
    expect(await client.getUserBorrows("GUSER")).toBe("tx:get_user_borrows");
    expect(await client.getTotalDeposits("pool-1")).toBe(
      "tx:get_total_deposits",
    );
    expect(await client.getTotalBorrows("pool-1")).toBe("tx:get_total_borrows");
    expect(await client.getInterestIndex("pool-1")).toBe(
      "tx:get_interest_index",
    );
    expect(await client.getDepositPosition(user)).toBe(
      "tx:get_deposit_position",
    );
    expect(await client.getBorrowPosition(user)).toBe("tx:get_borrow_position");
    expect(await client.setOracle("CORACLE", "GUSER")).toBe("tx:set_oracle");
    expect(await client.setOracleConfig("GUSER", BigInt(3600), BigInt(1))).toBe(
      "tx:set_oracle_config",
    );
    expect(await client.getOracleConfig()).toBe("tx:get_oracle_config");

    expect(calls.map((call) => call.method)).toEqual([
      "deposit",
      "withdraw",
      "borrow",
      "repay",
      "accrue_interest",
      "get_pool",
      "get_user_deposits",
      "get_user_borrows",
      "get_total_deposits",
      "get_total_borrows",
      "get_interest_index",
      "get_deposit_position",
      "get_borrow_position",
      "set_oracle",
      "set_oracle_config",
      "get_oracle_config",
    ]);
  });
});

describe("RealEstateTokenContractClient", () => {
  test("fromConfig constructs a client", () => {
    const client = RealEstateTokenContractClient.fromConfig(mockConfig);
    expect(client).toBeDefined();
  });

  test("listProperty maps wrapper fields to contract arguments", async () => {
    const calls: Call[] = [];
    const client = new RealEstateTokenContractClient(recordingClient(calls));

    const result = await client.listProperty({
      admin: "GADMIN",
      propertyId: BigInt(7),
      owner: "GOWNER",
      pricePerShare: BigInt(10_000_000),
      sharesForSale: BigInt(100),
      paymentToken: "CPAYMENT",
    });

    expect(result).toBe("tx:list_property");
    expect(calls).toEqual([
      {
        method: "list_property",
        args: {
          admin: "GADMIN",
          property_id: BigInt(7),
          owner: "GOWNER",
          price_per_share: BigInt(10_000_000),
          shares_for_sale: BigInt(100),
          payment_token: "CPAYMENT",
        },
        options: undefined,
      },
    ]);
  });

  test("forwards the remaining token wrapper calls", async () => {
    const calls: Call[] = [];
    const client = new RealEstateTokenContractClient(recordingClient(calls));

    expect(
      await client.mintShares({
        admin: "GADMIN",
        propertyId: BigInt(1),
        recipient: "GRECIPIENT",
        amount: BigInt(5),
      }),
    ).toBe("tx:mint_shares");
    expect(
      await client.burnShares({
        owner: "GOWNER",
        propertyId: BigInt(1),
        amount: BigInt(5),
      }),
    ).toBe("tx:burn_shares");
    expect(
      await client.getBalance({ propertyId: BigInt(1), owner: "GOWNER" }),
    ).toBe("tx:get_balance");
    expect(await client.getTotalShares(BigInt(1))).toBe("tx:get_total_shares");
    expect(
      await client.transferShares({
        from: "GFROM",
        to: "GTO",
        propertyId: BigInt(1),
        amount: BigInt(5),
      }),
    ).toBe("tx:transfer_shares");
    expect(
      await client.approve({
        owner: "GOWNER",
        spender: "GSPENDER",
        propertyId: BigInt(1),
        amount: BigInt(5),
      }),
    ).toBe("tx:approve");
    expect(
      await client.transferFrom({
        spender: "GSPENDER",
        from: "GFROM",
        to: "GTO",
        propertyId: BigInt(1),
        amount: BigInt(5),
      }),
    ).toBe("tx:transfer_from");
    expect(
      await client.purchaseShares({
        buyer: "GBUYER",
        propertyId: BigInt(1),
        amount: BigInt(5),
        paymentToken: "CPAYMENT",
      }),
    ).toBe("tx:purchase_shares");

    expect(calls.map((call) => call.method)).toEqual([
      "mint_shares",
      "burn_shares",
      "get_balance",
      "get_total_shares",
      "transfer_shares",
      "approve",
      "transfer_from",
      "purchase_shares",
    ]);
  });
});
