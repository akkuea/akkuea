import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";

/**
 * `mock.module()` replaces a module specifier for the whole `bun test`
 * process, not just this file: `mock.restore()` in `afterEach` below only
 * resets spy call state, it does not undo a `mock.module()` swap. Without
 * restoring these two specifiers in `afterAll`, every test file that
 * happens to run after this one in the same process (alphabetically,
 * `stellar-wallets-kit.provider.test.ts` sorts before `useWallet.hook.test.ts`)
 * would import this file's fake `@creit.tech/stellar-wallets-kit` instead of
 * the real package, breaking any test that transitively depends on it for
 * reasons that have nothing to do with what that test is actually checking.
 */
const RealStellarWalletsKit = await import("@creit.tech/stellar-wallets-kit");
const RealStellarWalletsKitUtils =
  await import("@creit.tech/stellar-wallets-kit/modules/utils");

interface MockStaticKit {
  init: (opts: unknown) => void;
  selectedModule: () => { productId: string };
  getAddress: () => Promise<{ address: string }>;
  fetchAddress: () => Promise<{ address: string }>;
  getNetwork: () => Promise<{ network: string; networkPassphrase: string }>;
  disconnect: () => Promise<void>;
  authModal: () => Promise<{ address: string }>;
  signTransaction: (
    xdr: string,
    opts: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedTxXdr: string; signerAddress?: string }>;
  signAuthEntry: (
    authEntry: string,
    opts: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedAuthEntry: string; signerAddress?: string }>;
  signMessage: (
    message: string,
    opts: { networkPassphrase?: string; address?: string },
  ) => Promise<{ signedMessage: string; signerAddress?: string }>;
}

function makeMockKit(overrides: Partial<MockStaticKit> = {}): MockStaticKit {
  return {
    init: () => {},
    selectedModule: () => ({ productId: "freighter" }),
    getAddress: async () => ({ address: "GADDRESS" }),
    fetchAddress: async () => ({ address: "GADDRESS" }),
    getNetwork: async () => ({
      network: "TESTNET",
      networkPassphrase: "Test SDF Network ; September 2015",
    }),
    disconnect: async () => {},
    authModal: async () => ({ address: "GADDRESS" }),
    signTransaction: async () => ({ signedTxXdr: "signed-tx-xdr" }),
    signAuthEntry: async () => ({ signedAuthEntry: "signed-auth-entry-xdr" }),
    signMessage: async () => ({ signedMessage: "signed-message-base64" }),
    ...overrides,
  };
}

let mockKit: MockStaticKit = makeMockKit();

mock.module("@creit.tech/stellar-wallets-kit", () => ({
  StellarWalletsKit: {
    init: (opts: unknown) => mockKit.init(opts),
    get selectedModule() {
      return mockKit.selectedModule();
    },
    getAddress: () => mockKit.getAddress(),
    fetchAddress: () => mockKit.fetchAddress(),
    getNetwork: () => mockKit.getNetwork(),
    disconnect: () => mockKit.disconnect(),
    authModal: () => mockKit.authModal(),
    signTransaction: (xdr: string, opts: unknown) =>
      mockKit.signTransaction(xdr, opts as { networkPassphrase?: string }),
    signAuthEntry: (authEntry: string, opts: unknown) =>
      mockKit.signAuthEntry(authEntry, opts as { networkPassphrase?: string }),
    signMessage: (message: string, opts: unknown) =>
      mockKit.signMessage(
        message,
        opts as { networkPassphrase?: string; address?: string },
      ),
  },
  Networks: {
    TESTNET: "Test SDF Network ; September 2015",
    PUBLIC: "Public Global Stellar Network ; September 2015",
  },
}));

mock.module("@creit.tech/stellar-wallets-kit/modules/utils", () => ({
  defaultModules: () => [],
}));

const { resetWalletKit, initializeWalletKit } =
  await import("@/components/auth/constant/walletKit");
const { StellarWalletsKitProvider } =
  await import("../stellar-wallets-kit.provider");

const TEST_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";

describe("StellarWalletsKitProvider", () => {
  let provider: InstanceType<typeof StellarWalletsKitProvider>;

  beforeEach(() => {
    resetWalletKit();
    mockKit = makeMockKit();
    provider = new StellarWalletsKitProvider();
  });

  afterEach(() => {
    mock.restore();
  });

  afterAll(() => {
    mock.module("@creit.tech/stellar-wallets-kit", () => RealStellarWalletsKit);
    mock.module(
      "@creit.tech/stellar-wallets-kit/modules/utils",
      () => RealStellarWalletsKitUtils,
    );
  });

  it("is not connected before connect() succeeds", () => {
    expect(provider.isConnected).toBe(false);
  });

  it("connect() opens the auth modal and reports connected on success", async () => {
    const result = await provider.connect();
    expect(result.address).toBe("GADDRESS");
    expect(provider.isConnected).toBe(true);
  });

  it("connect() reports not connected when the auth modal rejects", async () => {
    mockKit.authModal = async () => {
      throw new Error("user closed modal");
    };
    await expect(provider.connect()).rejects.toThrow("user closed modal");
    expect(provider.isConnected).toBe(false);
  });

  it("signTransaction() throws before connect() has run", async () => {
    await expect(
      provider.signTransaction("raw-xdr", TEST_NETWORK_PASSPHRASE),
    ).rejects.toThrow("Stellar wallet is not connected. Call connect() first.");
  });

  it("signTransaction() returns the signed XDR after connecting", async () => {
    await provider.connect();
    const result = await provider.signTransaction(
      "raw-xdr",
      TEST_NETWORK_PASSPHRASE,
    );
    expect(result).toBe("signed-tx-xdr");
  });

  it("signAuthEntry() throws before connect() has run", async () => {
    await expect(
      provider.signAuthEntry(
        "raw-auth-entry-xdr",
        "GOPERATOR",
        TEST_NETWORK_PASSPHRASE,
      ),
    ).rejects.toThrow("Stellar wallet is not connected. Call connect() first.");
  });

  it("signAuthEntry() returns the signed auth entry after connecting", async () => {
    await provider.connect();
    const result = await provider.signAuthEntry(
      "raw-auth-entry-xdr",
      "GOPERATOR",
      TEST_NETWORK_PASSPHRASE,
    );
    expect(result).toBe("signed-auth-entry-xdr");
  });

  it("signAuthEntry() passes the signer address and network through to the kit", async () => {
    let received: { networkPassphrase?: string; address?: string } = {};
    mockKit.signAuthEntry = async (_authEntry, opts) => {
      received = opts;
      return { signedAuthEntry: "signed" };
    };

    await provider.connect();
    await provider.signAuthEntry(
      "raw-auth-entry-xdr",
      "GALLY",
      TEST_NETWORK_PASSPHRASE,
    );

    expect(received.address).toBe("GALLY");
    expect(received.networkPassphrase).toBe(TEST_NETWORK_PASSPHRASE);
  });

  it("signAuthEntry() propagates a wallet's unsupported-operation rejection", async () => {
    mockKit.signAuthEntry = async () => {
      throw new Error('Albedo does not support the "signAuthEntry" function');
    };

    await provider.connect();
    await expect(
      provider.signAuthEntry(
        "raw-auth-entry-xdr",
        "GOPERATOR",
        TEST_NETWORK_PASSPHRASE,
      ),
    ).rejects.toThrow('does not support the "signAuthEntry" function');
  });

  it("signMessage() throws before connect() has run", async () => {
    await expect(
      provider.signMessage(
        "Akkuea sign-in: nonce-123",
        "GADDRESS",
        TEST_NETWORK_PASSPHRASE,
      ),
    ).rejects.toThrow("Stellar wallet is not connected. Call connect() first.");
  });

  it("signMessage() returns the signed message after connecting", async () => {
    await provider.connect();
    const result = await provider.signMessage(
      "Akkuea sign-in: nonce-123",
      "GADDRESS",
      TEST_NETWORK_PASSPHRASE,
    );
    expect(result).toBe("signed-message-base64");
  });

  it("signMessage() passes the message, address, and network through to the kit", async () => {
    let receivedMessage = "";
    let receivedOpts: { networkPassphrase?: string; address?: string } = {};
    mockKit.signMessage = async (message, opts) => {
      receivedMessage = message;
      receivedOpts = opts;
      return { signedMessage: "sig-xyz" };
    };

    await provider.connect();
    await provider.signMessage(
      "Akkuea sign-in: nonce-456",
      "GUSER",
      TEST_NETWORK_PASSPHRASE,
    );

    expect(receivedMessage).toBe("Akkuea sign-in: nonce-456");
    expect(receivedOpts.address).toBe("GUSER");
    expect(receivedOpts.networkPassphrase).toBe(TEST_NETWORK_PASSPHRASE);
  });

  it("signMessage() propagates a wallet's unsupported-operation rejection", async () => {
    mockKit.signMessage = async () => {
      throw new Error('Albedo does not support the "signMessage" function');
    };

    await provider.connect();
    await expect(
      provider.signMessage(
        "Akkuea sign-in: nonce-789",
        "GADDRESS",
        TEST_NETWORK_PASSPHRASE,
      ),
    ).rejects.toThrow('does not support the "signMessage" function');
  });

  it("disconnect() calls the kit disconnect and reports not connected", async () => {
    let kitDisconnectCalls = 0;
    mockKit.disconnect = async () => {
      kitDisconnectCalls += 1;
    };
    await provider.connect();
    await provider.disconnect();
    expect(provider.isConnected).toBe(false);
    expect(kitDisconnectCalls).toBe(1);
    await expect(
      provider.signTransaction("raw-xdr", TEST_NETWORK_PASSPHRASE),
    ).rejects.toThrow("Stellar wallet is not connected. Call connect() first.");
  });

  it("restore() with a matching address and network enables signTransaction and shares kit init", async () => {
    let initCalls = 0;
    mockKit.init = () => {
      initCalls += 1;
    };
    initializeWalletKit();

    const restored = await provider.restore(
      TEST_NETWORK_PASSPHRASE as never,
      "GADDRESS",
    );
    expect(restored).toBe(true);
    expect(provider.isConnected).toBe(true);
    expect(initCalls).toBe(1);

    const signed = await provider.signTransaction(
      "raw-xdr",
      TEST_NETWORK_PASSPHRASE,
    );
    expect(signed).toBe("signed-tx-xdr");
  });

  it("restore() leaves provider disconnected when no wallet module is selected", async () => {
    mockKit.selectedModule = () => {
      throw { code: -3, message: "Please set the wallet first" };
    };

    const restored = await provider.restore(
      TEST_NETWORK_PASSPHRASE as never,
      "GADDRESS",
    );
    expect(restored).toBe(false);
    expect(provider.isConnected).toBe(false);
    await expect(
      provider.signTransaction("raw-xdr", TEST_NETWORK_PASSPHRASE),
    ).rejects.toThrow("Stellar wallet is not connected. Call connect() first.");
  });

  it("restore() leaves provider disconnected when fetchAddress throws", async () => {
    mockKit.fetchAddress = async () => {
      throw new Error("Wallet is locked");
    };

    const restored = await provider.restore(
      TEST_NETWORK_PASSPHRASE as never,
      "GADDRESS",
    );
    expect(restored).toBe(false);
    expect(provider.isConnected).toBe(false);
  });

  it("restore() leaves provider disconnected when wallet returns a different address", async () => {
    mockKit.fetchAddress = async () => ({ address: "GOTHERADDRESS" });

    const restored = await provider.restore(
      TEST_NETWORK_PASSPHRASE as never,
      "GADDRESS",
    );
    expect(restored).toBe(false);
    expect(provider.isConnected).toBe(false);
  });

  it("restore() leaves provider disconnected when wallet is on a different network", async () => {
    mockKit.getNetwork = async () => ({
      network: "PUBLIC",
      networkPassphrase: MAINNET_PASSPHRASE,
    });

    const restored = await provider.restore(
      TEST_NETWORK_PASSPHRASE as never,
      "GADDRESS",
    );
    expect(restored).toBe(false);
    expect(provider.isConnected).toBe(false);
  });
});
