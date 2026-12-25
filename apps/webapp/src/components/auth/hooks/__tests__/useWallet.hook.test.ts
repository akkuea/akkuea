import "@/test/setup-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  spyOn,
} from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import type {
  AuthEntrySigningProvider,
  MessageSigningProvider,
  SignableWalletProvider,
  WalletProvider,
} from "@/services/wallet";
import { Keypair } from "@stellar/stellar-sdk";
import { propertyApi } from "@/services/api/properties";
import { lendingApi } from "@/services/api/lending";
import {
  AUTH_TOKEN_ADDRESS_KEY,
  AUTH_TOKEN_KEY,
  clearStoredAuthSession,
  markReauthNeeded,
} from "@/services/api/auth";

interface MockKit {
  authModal: () => Promise<{ address: string }>;
  selectedModule: { productId: string };
  getAddress: () => Promise<{ address: string }>;
  fetchAddress: () => Promise<{ address: string }>;
  getNetwork: () => Promise<{ networkPassphrase: string }>;
  disconnect: () => Promise<void>;
  signTransaction?: (
    xdr: string,
    opts?: { networkPassphrase?: string },
  ) => Promise<{ signedTxXdr: string }>;
}

let mockKit: MockKit | null = null;

mock.module("../../constant/walletKit", () => ({
  initializeWalletKit: () => mockKit,
  getWalletKit: () => mockKit,
  resetWalletKit: () => {},
  isUnsupportedGetNetworkError: (error: unknown) => {
    if (typeof error !== "object" || error === null) return false;
    const { code, message } = error as { code?: unknown; message?: unknown };
    return (
      code === -3 &&
      typeof message === "string" &&
      /not support.*getNetwork/i.test(message)
    );
  },
}));

const fetchBalanceMock = mock(() =>
  Promise.resolve({ status: "ok" as const, balance: "100" }),
);
mock.module("@/lib/stellar", () => ({
  fetchBalance: fetchBalanceMock,
}));

// PropertyPage's and the marketplace page's tests each mock.module() the
// "@/components/auth/hooks" barrel and never restore it. Once that specifier
// has been mocked from more than one file in the same `bun test` process,
// Bun's module resolution also starts returning that stub for a plain
// "../useWallet.hook" import here, even though this file never touches the
// barrel itself. A cache-busting query string forces a fresh module load
// that isn't subject to that stale resolution.
const freshWalletHookSpecifier: string = "../useWallet.hook.ts?fresh-import";
const { useWallet, resetStartupRestore } = await import(
  freshWalletHookSpecifier
);
const { useAuthenticationStore } =
  await import("../../store/data/slices/authentication.slice");
const { walletRegistry, StellarWalletsKitProvider } =
  await import("@/services/wallet");

const TEST_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";

function resetStore() {
  clearStoredAuthSession();
  markReauthNeeded(false);
  useAuthenticationStore.setState({
    address: null,
    balance: null,
    balanceStatus: null,
    balanceError: null,
    isConnected: false,
    isConnecting: false,
    isWalletDisconnected: false,
    pendingAction: null,
    selectedWalletId: null,
    network: "testnet",
    apiAuthStatus: "idle",
  });
}

function makeMockKit(overrides: Partial<MockKit> = {}): MockKit {
  return {
    getAddress: async () => ({ address: "GADDRESSRECONNECTED" }),
    fetchAddress: async () => ({ address: "GADDRESSRECONNECTED" }),
    getNetwork: async () => ({ networkPassphrase: TEST_NETWORK_PASSPHRASE }),
    disconnect: async () => {},
    selectedModule: { productId: "freighter" },
    authModal: async () => {
      throw { code: -1, message: "The user closed the modal." };
    },
    ...overrides,
  };
}

describe("useWallet - reconnection flow", () => {
  beforeEach(() => {
    resetStore();
    mockKit = null;
    fetchBalanceMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps the reconnection prompt visible if the wallet-selection modal is cancelled", async () => {
    useAuthenticationStore.setState({ isWalletDisconnected: true });
    mockKit = makeMockKit();

    const { result } = renderHook(() => useWallet());

    await act(async () => {
      await result.current.reconnect();
    });

    // The legacy connect() path resolves even when the user closes the
    // modal without picking a wallet - reconnect() must not treat that as
    // a successful reconnection.
    expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(true);
    expect(useAuthenticationStore.getState().isConnected).toBe(false);
  });

  it("clears the prompt and resumes the pending action once reconnection succeeds", async () => {
    const pendingAction = mock(() => Promise.resolve("signed-xdr"));
    useAuthenticationStore.setState({
      isWalletDisconnected: true,
      pendingAction,
    });
    mockKit = makeMockKit({
      authModal: async () => ({ address: "GADDRESSRECONNECTED" }),
    });

    const { result } = renderHook(() => useWallet());

    await act(async () => {
      await result.current.reconnect();
    });

    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(false);
    expect(state.pendingAction).toBeNull();
    expect(pendingAction).toHaveBeenCalledTimes(1);
  });

  it("re-arms the prompt with the same pending action if resuming it fails again", async () => {
    const pendingAction = mock(() =>
      Promise.reject(new Error("still failing")),
    );
    useAuthenticationStore.setState({
      isWalletDisconnected: true,
      pendingAction,
    });
    mockKit = makeMockKit({
      authModal: async () => ({ address: "GADDRESSRECONNECTED" }),
    });

    const { result } = renderHook(() => useWallet());

    await act(async () => {
      await result.current.reconnect();
    });

    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(true);
    expect(state.pendingAction).toBe(pendingAction);
  });

  it("a failed reconnect attempt (resetSession) does not clear isWalletDisconnected", async () => {
    useAuthenticationStore.setState({ isWalletDisconnected: true });
    mockKit = makeMockKit({
      // A genuine kit failure (not a user-cancelled modal) after selection
      // forces the catch branch (store.resetSession()).
      authModal: async () => {
        throw new Error("kit unavailable");
      },
    });

    const { result } = renderHook(() => useWallet());

    await act(async () => {
      await result.current.reconnect();
    });

    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(true);
    expect(state.isConnected).toBe(false);
    expect(state.address).toBeNull();
  });
});

describe("useAuthenticationStore - reconnection state", () => {
  beforeEach(() => {
    resetStore();
  });

  it("triggerReconnectionPrompt sets the flag and queues the given action", () => {
    const action = mock(() => Promise.resolve());
    useAuthenticationStore.getState().triggerReconnectionPrompt(action);

    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(true);
    expect(state.pendingAction).toBe(action);
  });

  it("triggerReconnectionPrompt called without an action preserves an already-queued one", () => {
    const action = mock(() => Promise.resolve());
    useAuthenticationStore.getState().triggerReconnectionPrompt(action);

    // Simulates the passive focus-probe firing after a caller already
    // queued a pending action - it must not clobber it.
    useAuthenticationStore.getState().triggerReconnectionPrompt();

    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(true);
    expect(state.pendingAction).toBe(action);
  });

  it("clearReconnectionPrompt resets both the flag and the pending action", () => {
    const action = mock(() => Promise.resolve());
    useAuthenticationStore.getState().triggerReconnectionPrompt(action);
    useAuthenticationStore.getState().clearReconnectionPrompt();

    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(false);
    expect(state.pendingAction).toBeNull();
  });

  it("resetSession clears session fields but preserves the reconnection prompt state", () => {
    const action = mock(() => Promise.resolve());
    useAuthenticationStore.setState({
      address: "GADDRESS",
      isConnected: true,
      selectedWalletId: "freighter",
      isWalletDisconnected: true,
      pendingAction: action,
    });

    useAuthenticationStore.getState().resetSession();

    const state = useAuthenticationStore.getState();
    expect(state.address).toBeNull();
    expect(state.isConnected).toBe(false);
    expect(state.selectedWalletId).toBeNull();
    // The whole point of resetSession vs. reset(): the reconnection banner
    // and its queued action must survive a failed (re)connect attempt.
    expect(state.isWalletDisconnected).toBe(true);
    expect(state.pendingAction).toBe(action);
  });

  it("reset (full disconnect) clears the reconnection prompt state too", () => {
    const action = mock(() => Promise.resolve());
    useAuthenticationStore.setState({
      isWalletDisconnected: true,
      pendingAction: action,
    });

    useAuthenticationStore.getState().reset();

    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(false);
    expect(state.pendingAction).toBeNull();
  });
});

/** A minimal provider that can sign both transactions and auth entries. */
function makeAuthEntrySigningProvider(
  overrides: Partial<AuthEntrySigningProvider> = {},
): AuthEntrySigningProvider {
  return {
    id: "test-auth-entry-signer",
    name: "Test Auth Entry Signer",
    isConnected: true,
    connect: async () => ({ address: "GADDRESS" }),
    disconnect: async () => {},
    signTransaction: async () => "signed-tx-xdr",
    signAuthEntry: async () => "signed-auth-entry-xdr",
    ...overrides,
  };
}

describe("useWallet - signAuthEntry / canSignAuthEntries", () => {
  beforeEach(() => {
    resetStore();
    mockKit = null;
    fetchBalanceMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("canSignAuthEntries is false when no wallet is selected", () => {
    const { result } = renderHook(() => useWallet());
    expect(result.current.canSignAuthEntries).toBe(false);
  });

  it("canSignAuthEntries is false for a provider that only signs transactions (e.g. Privy, Pollar)", () => {
    const txOnlyProvider: SignableWalletProvider = {
      id: "test-tx-only-signer",
      name: "Test Transaction-Only Signer",
      isConnected: true,
      connect: async () => ({ address: "GADDRESS" }),
      disconnect: async () => {},
      signTransaction: async () => "signed-tx-xdr",
    };
    walletRegistry.register(txOnlyProvider);
    useAuthenticationStore.setState({
      selectedWalletId: "test-tx-only-signer",
    });

    const { result } = renderHook(() => useWallet());
    expect(result.current.canSignAuthEntries).toBe(false);
  });

  it("canSignAuthEntries is true for a provider that can sign auth entries", () => {
    walletRegistry.register(makeAuthEntrySigningProvider());
    useAuthenticationStore.setState({
      selectedWalletId: "test-auth-entry-signer",
    });

    const { result } = renderHook(() => useWallet());
    expect(result.current.canSignAuthEntries).toBe(true);
  });

  it("signAuthEntry() throws immediately, without a reconnection prompt, when the wallet cannot sign auth entries at all", async () => {
    const { result } = renderHook(() => useWallet());

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.signAuthEntry(
          "raw-auth-entry-xdr",
          "GOPERATOR",
          TEST_NETWORK_PASSPHRASE,
        );
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      "Connected wallet does not support signing authorization entries",
    );
    expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(false);
  });

  it("signAuthEntry() returns the signed auth entry from a capable provider", async () => {
    walletRegistry.register(
      makeAuthEntrySigningProvider({
        signAuthEntry: async (authEntryXdr, signerAddress, network) =>
          `signed:${authEntryXdr}:${signerAddress}:${network}`,
      }),
    );
    useAuthenticationStore.setState({
      selectedWalletId: "test-auth-entry-signer",
    });

    const { result } = renderHook(() => useWallet());
    let signed = "";
    await act(async () => {
      signed = await result.current.signAuthEntry(
        "raw-auth-entry-xdr",
        "GOPERATOR",
        TEST_NETWORK_PASSPHRASE,
      );
    });

    expect(signed).toBe(
      `signed:raw-auth-entry-xdr:GOPERATOR:${TEST_NETWORK_PASSPHRASE}`,
    );
  });

  it("signAuthEntry() rethrows without a reconnection prompt when the wallet module does not implement it", async () => {
    walletRegistry.register(
      makeAuthEntrySigningProvider({
        signAuthEntry: async () => {
          throw new Error('wallet does not support "signAuthEntry"');
        },
      }),
    );
    useAuthenticationStore.setState({
      selectedWalletId: "test-auth-entry-signer",
    });

    const { result } = renderHook(() => useWallet());

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.signAuthEntry(
          "raw-auth-entry-xdr",
          "GOPERATOR",
          TEST_NETWORK_PASSPHRASE,
        );
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      'wallet does not support "signAuthEntry"',
    );
    const state = useAuthenticationStore.getState();
    expect(state.isWalletDisconnected).toBe(false);
    expect(state.pendingAction).toBeNull();
  });
});

const SESSION_ADDRESS = "GADDRESSRECONNECTED";
const MAINNET_NETWORK_PASSPHRASE =
  "Public Global Stellar Network ; September 2015";

/** The shape the kit and its wallet modules reject with. */
const USER_REJECTION = { code: -4, message: "The user rejected this request." };

type SigningMethod = "signTransaction" | "signAuthEntry";

interface SigningHook {
  signTransaction: (xdr: string, networkPassphrase: string) => Promise<string>;
  signAuthEntry: (
    authEntryXdr: string,
    signerAddress: string,
    networkPassphrase: string,
  ) => Promise<string>;
}

/** Calls the signing method under test and returns what it rejected with. */
async function signAndCatch(
  hook: SigningHook,
  method: SigningMethod,
): Promise<unknown> {
  try {
    if (method === "signTransaction") {
      await hook.signTransaction("raw-tx-xdr", TEST_NETWORK_PASSPHRASE);
    } else {
      await hook.signAuthEntry(
        "raw-auth-entry-xdr",
        SESSION_ADDRESS,
        TEST_NETWORK_PASSPHRASE,
      );
    }
  } catch (error) {
    return error;
  }
  throw new Error(`${method} was expected to reject`);
}

describe("useWallet - a failed signature and the reconnection prompt", () => {
  const signTransactionMock = mock((): Promise<string> => {
    throw USER_REJECTION;
  });
  const signAuthEntryMock = mock((): Promise<string> => {
    throw USER_REJECTION;
  });
  let kitProviderConnected = true;
  let registryGet: ReturnType<typeof spyOn> | null = null;
  const originalFetch = globalThis.fetch;

  /** A kit-backed session whose wallet declines every signing request. */
  class RejectingKitProvider extends StellarWalletsKitProvider {
    override get isConnected(): boolean {
      return kitProviderConnected;
    }
    override async connect() {
      kitProviderConnected = true;
      return { address: SESSION_ADDRESS };
    }
    override async signTransaction(): Promise<string> {
      return signTransactionMock();
    }
    override async signAuthEntry(): Promise<string> {
      return signAuthEntryMock();
    }
  }

  function selectProvider(provider: WalletProvider) {
    // Not walletRegistry.register(): the registry has no unregister, so a
    // registered fake would leak into every later test file in this process.
    registryGet = spyOn(walletRegistry, "get").mockImplementation(
      (id: string) => (id === provider.id ? provider : undefined),
    );
    useAuthenticationStore.setState({
      address: SESSION_ADDRESS,
      isConnected: true,
      selectedWalletId: provider.id,
      network: "testnet",
    });
  }

  function signingCalls(method: SigningMethod) {
    return method === "signTransaction"
      ? signTransactionMock
      : signAuthEntryMock;
  }

  beforeEach(() => {
    resetStore();
    mockKit = makeMockKit();
    kitProviderConnected = true;
    signTransactionMock.mockClear();
    signAuthEntryMock.mockClear();
    fetchBalanceMock.mockClear();
    // reconnect() goes on to the API sign-in handshake. These tests are not
    // about it, so the challenge request fails here instead of leaving the
    // process.
    globalThis.fetch = mock(async () => {
      throw new Error("no API in this test");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    registryGet?.mockRestore();
    registryGet = null;
    mockKit = null;
    globalThis.fetch = originalFetch;
  });

  for (const method of ["signTransaction", "signAuthEntry"] as const) {
    describe(`${method}()`, () => {
      it("rethrows without a reconnection prompt when the session is still healthy", async () => {
        const getNetwork = mock(async () => ({
          networkPassphrase: TEST_NETWORK_PASSPHRASE,
        }));
        mockKit = makeMockKit({ getNetwork });
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        let caught: unknown;
        await act(async () => {
          caught = await signAndCatch(result.current, method);
        });

        expect(caught).toBe(USER_REJECTION);
        const state = useAuthenticationStore.getState();
        expect(state.isWalletDisconnected).toBe(false);
        expect(state.pendingAction).toBeNull();
        expect(state.isConnected).toBe(true);
        // The check has to reach the wallet module: the kit's getAddress()
        // only returns the address it stored at connect time.
        expect(getNetwork).toHaveBeenCalledTimes(1);
      });

      it("rethrows without a reconnection prompt when the wallet module cannot report its network", async () => {
        mockKit = makeMockKit({
          getNetwork: async () => {
            throw {
              code: -3,
              message: 'Albedo does not support the "getNetwork" function',
            };
          },
        });
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        let caught: unknown;
        await act(async () => {
          caught = await signAndCatch(result.current, method);
        });

        expect(caught).toBe(USER_REJECTION);
        expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(
          false,
        );
      });

      it("shows the reconnection prompt when the session check throws", async () => {
        mockKit = makeMockKit({
          getNetwork: async () => {
            throw { code: -3, message: "Please set the wallet first" };
          },
        });
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        let caught: unknown;
        await act(async () => {
          caught = await signAndCatch(result.current, method);
        });

        expect(caught).toBe(USER_REJECTION);
        const state = useAuthenticationStore.getState();
        expect(state.isWalletDisconnected).toBe(true);
        expect(state.pendingAction).toBeNull();
      });

      it("shows the reconnection prompt when the kit no longer holds an address", async () => {
        mockKit = makeMockKit({
          getAddress: async () => {
            throw { code: -1, message: "No wallet has been connected." };
          },
        });
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        await act(async () => {
          await signAndCatch(result.current, method);
        });

        expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(
          true,
        );
      });

      it("shows the reconnection prompt and drops the API session when the wallet reports another address", async () => {
        localStorage.setItem(AUTH_TOKEN_KEY, "jwt-for-the-old-address");
        localStorage.setItem(AUTH_TOKEN_ADDRESS_KEY, SESSION_ADDRESS);
        mockKit = makeMockKit({
          getAddress: async () => ({ address: "GANOTHERADDRESS" }),
        });
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        let caught: unknown;
        await act(async () => {
          caught = await signAndCatch(result.current, method);
        });

        expect(caught).toBe(USER_REJECTION);
        expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(
          true,
        );
        expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
      });

      it("shows the reconnection prompt when the wallet reports another network", async () => {
        mockKit = makeMockKit({
          getNetwork: async () => ({
            networkPassphrase: MAINNET_NETWORK_PASSPHRASE,
          }),
        });
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        await act(async () => {
          await signAndCatch(result.current, method);
        });

        expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(
          true,
        );
      });

      it("shows the reconnection prompt when the provider reports itself not connected", async () => {
        const getNetwork = mock(async () => ({
          networkPassphrase: TEST_NETWORK_PASSPHRASE,
        }));
        mockKit = makeMockKit({ getNetwork });
        kitProviderConnected = false;
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        let caught: unknown;
        await act(async () => {
          caught = await signAndCatch(result.current, method);
        });

        expect(caught).toBe(USER_REJECTION);
        expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(
          true,
        );
        expect(getNetwork).not.toHaveBeenCalled();
      });

      it("shows the reconnection prompt when a provider outside the kit reports itself not connected", async () => {
        selectProvider(
          makeAuthEntrySigningProvider({
            isConnected: false,
            signTransaction: signTransactionMock,
            signAuthEntry: signAuthEntryMock,
          }),
        );

        const { result } = renderHook(() => useWallet());
        let caught: unknown;
        await act(async () => {
          caught = await signAndCatch(result.current, method);
        });

        expect(caught).toBe(USER_REJECTION);
        expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(
          true,
        );
      });

      it("never signs again by itself when the user reconnects after a lost session", async () => {
        mockKit = makeMockKit({
          getNetwork: async () => {
            throw new Error("wallet extension is locked");
          },
        });
        selectProvider(new RejectingKitProvider());

        const { result } = renderHook(() => useWallet());
        await act(async () => {
          await signAndCatch(result.current, method);
        });
        expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(
          true,
        );
        expect(signingCalls(method)).toHaveBeenCalledTimes(1);

        await act(async () => {
          await result.current.reconnect();
        });

        const state = useAuthenticationStore.getState();
        expect(state.isWalletDisconnected).toBe(false);
        expect(state.isConnected).toBe(true);
        expect(state.pendingAction).toBeNull();
        expect(signTransactionMock.mock.calls.length).toBe(
          method === "signTransaction" ? 1 : 0,
        );
        expect(signAuthEntryMock.mock.calls.length).toBe(
          method === "signAuthEntry" ? 1 : 0,
        );
      });

      it("keeps an action the caller queued itself when the session is lost", async () => {
        const queuedByCaller = mock(() => Promise.resolve("resumed"));
        mockKit = makeMockKit({
          getNetwork: async () => {
            throw new Error("wallet extension is locked");
          },
        });
        selectProvider(new RejectingKitProvider());
        useAuthenticationStore.getState().setPendingAction(queuedByCaller);

        const { result } = renderHook(() => useWallet());
        await act(async () => {
          await signAndCatch(result.current, method);
        });

        const state = useAuthenticationStore.getState();
        expect(state.isWalletDisconnected).toBe(true);
        expect(state.pendingAction).toBe(queuedByCaller);
      });
    });
  }

  it("shows the reconnection prompt, and still rethrows, when the wallet module never answers the session check", async () => {
    const getNetwork = mock(
      () => new Promise<{ networkPassphrase: string }>(() => {}),
    );
    mockKit = makeMockKit({ getNetwork });
    selectProvider(new RejectingKitProvider());

    const { result } = renderHook(() => useWallet());
    jest.useFakeTimers();
    try {
      let caught: unknown;
      await act(async () => {
        const settled = signAndCatch(result.current, "signTransaction");
        // Wait until the check is parked on the unanswered getNetwork()
        // call before letting its time limit run out.
        for (let i = 0; i < 100 && getNetwork.mock.calls.length === 0; i += 1) {
          await Promise.resolve();
        }
        expect(getNetwork).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(60_000);
        caught = await settled;
      });

      expect(caught).toBe(USER_REJECTION);
      expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  /** Fires the focus probe and lets its wallet calls settle. */
  async function returnFocusToThePage() {
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("keeps the prompt hidden when focus returns after a rejection in a wallet that cannot report its network", async () => {
    const getNetwork = mock(
      async (): Promise<{ networkPassphrase: string }> => {
        throw {
          code: -3,
          message: 'Albedo does not support the "getNetwork" function',
        };
      },
    );
    mockKit = makeMockKit({ getNetwork });
    selectProvider(new RejectingKitProvider());

    const { result } = renderHook(() => useWallet());
    await act(async () => {
      await signAndCatch(result.current, "signTransaction");
    });
    await returnFocusToThePage();

    // Once for the check after the rejection, once for the focus probe.
    expect(getNetwork).toHaveBeenCalledTimes(2);
    expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(false);
  });

  it("still shows the prompt on focus when the wallet module fails for another reason", async () => {
    mockKit = makeMockKit({
      getNetwork: async () => {
        throw { code: -3, message: "Please set the wallet first" };
      },
    });
    selectProvider(new RejectingKitProvider());

    renderHook(() => useWallet());
    await returnFocusToThePage();

    expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(true);
  });
});

describe("useWallet - legacy connect() session", () => {
  beforeEach(() => {
    resetStore();
    mockKit = makeMockKit();
  });

  afterEach(() => {
    cleanup();
    mockKit = null;
  });

  it("stores the kit provider's registry id so the session can sign auth entries", async () => {
    class FakeKitProvider extends StellarWalletsKitProvider {
      override async connect() {
        return { address: "GKITADDRESS" };
      }
      override async signAuthEntry(authEntryXdr: string) {
        return `signed:${authEntryXdr}`;
      }
    }
    const fake = new FakeKitProvider();
    // Not walletRegistry.register(): the registry has no unregister, so a
    // registered fake would leak into every later test file in this process.
    const getAll = spyOn(walletRegistry, "getAll").mockReturnValue([fake]);
    const get = spyOn(walletRegistry, "get").mockImplementation((id: string) =>
      id === fake.id ? fake : undefined,
    );

    try {
      const { result } = renderHook(() => useWallet());

      await act(async () => {
        await result.current.connect();
      });

      // Storing the picked module's own id (the mock kit's "freighter") would
      // not resolve in the registry, leaving the session unable to sign.
      const state = useAuthenticationStore.getState();
      expect(state.selectedWalletId).toBe("stellar-wallets-kit");
      expect(state.isConnected).toBe(true);
      expect(state.address).toBe("GKITADDRESS");
      expect(result.current.canSignAuthEntries).toBe(true);

      let signed = "";
      await act(async () => {
        signed = await result.current.signAuthEntry(
          "raw-entry",
          "GKITADDRESS",
          TEST_NETWORK_PASSPHRASE,
        );
      });
      expect(signed).toBe("signed:raw-entry");
    } finally {
      getAll.mockRestore();
      get.mockRestore();
    }
  });
});

describe("useWallet - API sign-in flow", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetStore();
    mockKit = null;
    fetchBalanceMock.mockClear();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    clearStoredAuthSession();
    markReauthNeeded(false);
  });

  function makeMessageSigningProvider(
    address: string,
    overrides: Partial<MessageSigningProvider> = {},
  ): MessageSigningProvider {
    return {
      id: "test-message-signer",
      name: "Test Message Signer",
      isConnected: true,
      connect: async () => ({ address }),
      disconnect: async () => {},
      signTransaction: async () => "signed-tx-xdr",
      signMessage: async () => "signed-message-base64",
      ...overrides,
    };
  }

  it("signs in on connectWith, stores JWT with address, and authenticates the next buy-shares/prepare call", async () => {
    const keypair = Keypair.random();
    const address = keypair.publicKey();
    const issuedMessage = "Akkuea sign-in: nonce-abc";
    const issuedToken = "jwt-token-for-wallet";

    const provider = makeMessageSigningProvider(address, {
      signMessage: mock(async (message, addr, passphrase) => {
        expect(message).toBe(issuedMessage);
        expect(addr).toBe(address);
        expect(passphrase).toBe(TEST_NETWORK_PASSPHRASE);
        return "valid-sep53-signature";
      }),
    });

    const getSpy = spyOn(walletRegistry, "get").mockImplementation(
      (id: string) => (id === provider.id ? provider : undefined),
    );

    const authHeadersSeen: Array<string | null> = [];
    globalThis.fetch = mock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/auth/challenge")) {
          return new Response(
            JSON.stringify({
              nonce: "nonce-abc",
              message: issuedMessage,
              expiresAt: Date.now() + 300_000,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/auth/session")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as {
            stellarAddress: string;
            signature: string;
          };
          expect(parsed.stellarAddress).toBe(address);
          expect(parsed.signature).toBe("valid-sep53-signature");
          return new Response(
            JSON.stringify({
              token: issuedToken,
              user: { id: "user-1", walletAddress: address, displayName: null },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/buy-shares/prepare")) {
          const headers = new Headers(init?.headers);
          authHeadersSeen.push(headers.get("Authorization"));
          return new Response(
            JSON.stringify({
              transactionXdr: "AAAA",
              networkPassphrase: TEST_NETWORK_PASSPHRASE,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    ) as unknown as typeof fetch;

    try {
      const { result } = renderHook(() => useWallet());
      await act(async () => {
        await result.current.connectWith(provider.id);
      });

      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBe(issuedToken);
      expect(localStorage.getItem(AUTH_TOKEN_ADDRESS_KEY)).toBe(address);
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe(
        "authenticated",
      );

      await propertyApi.prepareBuyShares("prop-1", address, 2);
      expect(authHeadersSeen).toEqual([`Bearer ${issuedToken}`]);
    } finally {
      getSpy.mockRestore();
    }
  });

  it("removes auth_token on disconnect and when switching to a different address", async () => {
    const firstAddress = Keypair.random().publicKey();
    const secondAddress = Keypair.random().publicKey();

    localStorage.setItem(AUTH_TOKEN_KEY, "first-token");
    localStorage.setItem(AUTH_TOKEN_ADDRESS_KEY, firstAddress);

    const unsupportedSecondProvider: SignableWalletProvider = {
      id: "test-unsupported-second",
      name: "Privy",
      isConnected: true,
      connect: async () => ({ address: secondAddress }),
      disconnect: async () => {},
      signTransaction: async () => "signed",
    };

    const getSpy = spyOn(walletRegistry, "get").mockImplementation(
      (id: string) =>
        id === unsupportedSecondProvider.id
          ? unsupportedSecondProvider
          : undefined,
    );

    try {
      const { result } = renderHook(() => useWallet());

      // Connecting a different address clears the previous address's token
      // immediately and never stores a new token for an unsupported provider.
      await act(async () => {
        await result.current.connectWith(unsupportedSecondProvider.id);
      });

      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
      expect(localStorage.getItem(AUTH_TOKEN_ADDRESS_KEY)).toBeNull();
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe(
        "unsupported",
      );

      // Explicit disconnect also removes any stored token.
      localStorage.setItem(AUTH_TOKEN_KEY, "temp-token");
      localStorage.setItem(AUTH_TOKEN_ADDRESS_KEY, secondAddress);

      await act(async () => {
        await result.current.disconnect();
      });

      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
      expect(localStorage.getItem(AUTH_TOKEN_ADDRESS_KEY)).toBeNull();
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe("idle");
    } finally {
      getSpy.mockRestore();
    }
  });

  it("keeps the wallet connected and marks sign_in_required when the user rejects signMessage", async () => {
    const address = Keypair.random().publicKey();
    const provider = makeMessageSigningProvider(address, {
      signMessage: async () => {
        throw new Error("User rejected the request");
      },
    });

    const getSpy = spyOn(walletRegistry, "get").mockImplementation(
      (id: string) => (id === provider.id ? provider : undefined),
    );

    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            nonce: "nonce-reject",
            message: "Akkuea sign-in: nonce-reject",
            expiresAt: Date.now() + 300_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ) as unknown as typeof fetch;

    try {
      const { result } = renderHook(() => useWallet());
      await act(async () => {
        await result.current.connectWith(provider.id);
      });

      const state = useAuthenticationStore.getState();
      expect(state.isConnected).toBe(true);
      expect(state.address).toBe(address);
      expect(state.apiAuthStatus).toBe("sign_in_required");
      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
    } finally {
      getSpy.mockRestore();
    }
  });

  it("clears the token on 401 and prompts sign-in again on the next protected request", async () => {
    const address = Keypair.random().publicKey();
    let signCalls = 0;
    const provider = makeMessageSigningProvider(address, {
      signMessage: async () => {
        signCalls += 1;
        return `sep53-sig-${signCalls}`;
      },
    });

    const getSpy = spyOn(walletRegistry, "get").mockImplementation(
      (id: string) => (id === provider.id ? provider : undefined),
    );

    let prepareCalls = 0;
    const authHeadersOnPrepare: Array<string | null> = [];
    globalThis.fetch = mock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/auth/challenge")) {
          return new Response(
            JSON.stringify({
              nonce: `nonce-${signCalls + 1}`,
              message: `Akkuea sign-in: nonce-${signCalls + 1}`,
              expiresAt: Date.now() + 300_000,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/auth/session")) {
          return new Response(
            JSON.stringify({
              token: `jwt-token-${signCalls}`,
              user: { id: "user-1", walletAddress: address, displayName: null },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/buy-shares/prepare")) {
          prepareCalls += 1;
          const headers = new Headers(init?.headers);
          authHeadersOnPrepare.push(headers.get("Authorization"));
          if (prepareCalls === 1) {
            return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              transactionXdr: "AAAA",
              networkPassphrase: TEST_NETWORK_PASSPHRASE,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    ) as unknown as typeof fetch;

    try {
      const { result } = renderHook(() => useWallet());
      await act(async () => {
        await result.current.connectWith(provider.id);
      });

      expect(signCalls).toBe(1);
      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBe("jwt-token-1");

      // First protected call gets 401 -> clears token and marks sign_in_required.
      await act(async () => {
        await expect(
          propertyApi.prepareBuyShares("prop-1", address, 1),
        ).rejects.toThrow();
      });

      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe(
        "sign_in_required",
      );

      // Next protected call prompts sign-in again, stores the refreshed token,
      // and succeeds with the new Authorization header.
      await act(async () => {
        await propertyApi.prepareBuyShares("prop-1", address, 1);
      });

      expect(signCalls).toBe(2);
      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBe("jwt-token-2");
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe(
        "authenticated",
      );
      expect(authHeadersOnPrepare).toEqual([
        "Bearer jwt-token-1",
        "Bearer jwt-token-2",
      ]);
    } finally {
      getSpy.mockRestore();
    }
  });

  it("does not prompt sign-in on public GET requests after a 401", async () => {
    const address = Keypair.random().publicKey();
    let signCalls = 0;
    const provider = makeMessageSigningProvider(address, {
      signMessage: async () => {
        signCalls += 1;
        return `sep53-sig-${signCalls}`;
      },
    });

    const getSpy = spyOn(walletRegistry, "get").mockImplementation(
      (id: string) => (id === provider.id ? provider : undefined),
    );

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/auth/challenge")) {
        return new Response(
          JSON.stringify({
            nonce: "nonce-1",
            message: "Akkuea sign-in: nonce-1",
            expiresAt: Date.now() + 300_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/auth/session")) {
        return new Response(
          JSON.stringify({
            token: "jwt-token-1",
            user: { id: "user-1", walletAddress: address, displayName: null },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/buy-shares/prepare")) {
        return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/properties")) {
        return new Response(
          JSON.stringify({
            data: [],
            pagination: { page: 1, limit: 10, total: 0, totalPages: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/lending/pools")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const { result } = renderHook(() => useWallet());
      await act(async () => {
        await result.current.connectWith(provider.id);
      });
      expect(signCalls).toBe(1);

      // Trigger a 401 on a protected request.
      await act(async () => {
        await expect(
          propertyApi.prepareBuyShares("prop-1", address, 1),
        ).rejects.toThrow();
      });

      expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe(
        "sign_in_required",
      );

      // Public reads must succeed without prompting the wallet.
      const properties = await propertyApi.getAll();
      const pools = await lendingApi.getPools();

      expect(properties.data).toEqual([]);
      expect(pools).toEqual([]);
      expect(signCalls).toBe(1);
    } finally {
      getSpy.mockRestore();
    }
  });

  it("does not re-prompt on public requests after the user rejects a re-auth prompt", async () => {
    const address = Keypair.random().publicKey();
    let signCalls = 0;
    const provider = makeMessageSigningProvider(address, {
      signMessage: async () => {
        signCalls += 1;
        if (signCalls === 1) return "sep53-sig-initial";
        throw new Error("User rejected the request");
      },
    });

    const getSpy = spyOn(walletRegistry, "get").mockImplementation(
      (id: string) => (id === provider.id ? provider : undefined),
    );

    globalThis.fetch = mock(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/auth/challenge")) {
        return new Response(
          JSON.stringify({
            nonce: `nonce-${signCalls + 1}`,
            message: `Akkuea sign-in: nonce-${signCalls + 1}`,
            expiresAt: Date.now() + 300_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/auth/session")) {
        return new Response(
          JSON.stringify({
            token: "jwt-token-initial",
            user: { id: "user-1", walletAddress: address, displayName: null },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/buy-shares/prepare")) {
        return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/properties")) {
        return new Response(
          JSON.stringify({
            data: [],
            pagination: { page: 1, limit: 10, total: 0, totalPages: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const { result } = renderHook(() => useWallet());
      await act(async () => {
        await result.current.connectWith(provider.id);
      });
      expect(signCalls).toBe(1);

      // 401 clears the token and arms re-auth for protected calls.
      await act(async () => {
        await expect(
          propertyApi.prepareBuyShares("prop-1", address, 1),
        ).rejects.toThrow();
      });

      // Next protected call prompts sign-in; user declines.
      await act(async () => {
        await expect(
          propertyApi.prepareBuyShares("prop-1", address, 1),
        ).rejects.toThrow("Sign-in is required to continue.");
      });
      expect(signCalls).toBe(2);
      expect(useAuthenticationStore.getState().isConnected).toBe(true);
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe(
        "sign_in_required",
      );

      // Following public GET must not prompt again and must resolve cleanly.
      const properties = await propertyApi.getAll();
      expect(properties.data).toEqual([]);
      expect(signCalls).toBe(2);
      expect(useAuthenticationStore.getState().apiAuthStatus).toBe(
        "sign_in_required",
      );
    } finally {
      getSpy.mockRestore();
    }
  });
});

describe("useWallet - startup session restore and focus fetchAddress", () => {
  let getSpy: ReturnType<typeof spyOn> | null = null;
  let getAllSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(() => {
    resetStore();
    resetStartupRestore();
    mockKit = null;
    fetchBalanceMock.mockClear();
  });

  afterEach(() => {
    cleanup();
    getSpy?.mockRestore();
    getAllSpy?.mockRestore();
    getSpy = null;
    getAllSpy = null;
  });

  function registerFreshKitProvider() {
    const provider = new StellarWalletsKitProvider();
    getSpy = spyOn(walletRegistry, "get").mockImplementation((id: string) =>
      id === provider.id ? provider : undefined,
    );
    getAllSpy = spyOn(walletRegistry, "getAll").mockReturnValue([provider]);
    return provider;
  }

  it("keeps a persisted kit session on startup when restore succeeds and signs without opening the picker", async () => {
    const provider = registerFreshKitProvider();
    const authModal = mock(async () => ({ address: "GPICKER" }));
    const signTransaction = mock(async () => ({ signedTxXdr: "signed-xdr" }));
    mockKit = makeMockKit({
      fetchAddress: async () => ({ address: "GPERSISTED" }),
      getNetwork: async () => ({ networkPassphrase: TEST_NETWORK_PASSPHRASE }),
      authModal,
      signTransaction,
    });

    useAuthenticationStore.setState({
      address: "GPERSISTED",
      isConnected: true,
      selectedWalletId: "stellar-wallets-kit",
      network: "testnet",
    });

    const { result } = renderHook(() => useWallet());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(provider.isConnected).toBe(true);
    expect(useAuthenticationStore.getState().isConnected).toBe(true);
    expect(useAuthenticationStore.getState().address).toBe("GPERSISTED");

    let signed = "";
    await act(async () => {
      signed = await result.current.signTransaction(
        "raw-xdr",
        TEST_NETWORK_PASSPHRASE,
      );
    });
    expect(signed).toBe("signed-xdr");
    expect(authModal).not.toHaveBeenCalled();
    expect(signTransaction).toHaveBeenCalledTimes(1);
  });

  it("clears a persisted kit session on startup when the wallet is locked or mismatched", async () => {
    const provider = registerFreshKitProvider();
    mockKit = makeMockKit({
      fetchAddress: async () => {
        throw new Error("Extension locked");
      },
    });

    useAuthenticationStore.setState({
      address: "GPERSISTED",
      isConnected: true,
      selectedWalletId: "stellar-wallets-kit",
      network: "testnet",
    });

    renderHook(() => useWallet());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(provider.isConnected).toBe(false);
    const state = useAuthenticationStore.getState();
    expect(state.isConnected).toBe(false);
    expect(state.address).toBeNull();
    expect(state.selectedWalletId).toBeNull();
  });
});

describe("useWallet - focus probe fetchAddress and headless reconnect", () => {
  let getSpy: ReturnType<typeof spyOn> | null = null;
  let getAllSpy: ReturnType<typeof spyOn> | null = null;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetStore();
    resetStartupRestore();
    mockKit = null;
    fetchBalanceMock.mockClear();
    globalThis.fetch = mock(async () => {
      throw new Error("no API in this test");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    getSpy?.mockRestore();
    getAllSpy?.mockRestore();
    getSpy = null;
    getAllSpy = null;
    globalThis.fetch = originalFetch;
  });

  it("uses fetchAddress on window focus and triggers reconnection prompt when locked", async () => {
    const provider = new StellarWalletsKitProvider();
    getSpy = spyOn(walletRegistry, "get").mockImplementation((id: string) =>
      id === provider.id ? provider : undefined,
    );
    let locked = false;
    const getAddress = mock(async () => ({ address: "GPERSISTED" }));
    const fetchAddress = mock(async () => {
      if (locked) throw new Error("Extension locked");
      return { address: "GPERSISTED" };
    });
    mockKit = makeMockKit({ getAddress, fetchAddress });

    useAuthenticationStore.setState({
      address: "GPERSISTED",
      isConnected: true,
      selectedWalletId: "stellar-wallets-kit",
      network: "testnet",
    });

    renderHook(() => useWallet());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(false);

    locked = true;
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(fetchAddress.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(getAddress).not.toHaveBeenCalled();
    expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(true);
  });

  it("reconnect() restores headlessly without opening authModal when wallet answers", async () => {
    const provider = new StellarWalletsKitProvider();
    getSpy = spyOn(walletRegistry, "get").mockImplementation((id: string) =>
      id === provider.id ? provider : undefined,
    );
    getAllSpy = spyOn(walletRegistry, "getAll").mockReturnValue([provider]);
    const authModal = mock(async () => ({ address: "GPICKER" }));
    mockKit = makeMockKit({
      fetchAddress: async () => ({ address: "GPERSISTED" }),
      getNetwork: async () => ({ networkPassphrase: TEST_NETWORK_PASSPHRASE }),
      authModal,
    });

    useAuthenticationStore.setState({
      address: "GPERSISTED",
      isConnected: true,
      isWalletDisconnected: true,
      selectedWalletId: "stellar-wallets-kit",
      network: "testnet",
    });

    const { result } = renderHook(() => useWallet());
    await act(async () => {
      await result.current.reconnect();
    });

    expect(authModal).not.toHaveBeenCalled();
    expect(provider.isConnected).toBe(true);
    expect(useAuthenticationStore.getState().isWalletDisconnected).toBe(false);
    expect(useAuthenticationStore.getState().isConnected).toBe(true);
  });
});
