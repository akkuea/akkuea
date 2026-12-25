"use client";

import { useCallback, useEffect, useMemo } from "react";
import { Networks } from "@creit.tech/stellar-wallets-kit";
import { useAuthenticationStore } from "../store/data/slices/authentication.slice";
import {
  initializeWalletKit,
  getWalletKit,
  isUnsupportedGetNetworkError,
} from "../constant/walletKit";
import {
  canSignAuthEntries,
  canSignMessages,
  isSignableWalletProvider,
  StellarWalletsKitProvider,
  walletRegistry,
  type WalletProvider,
} from "@/services/wallet";
import {
  clearAuthSessionIfAddressMismatch,
  clearStoredAuthSession,
  getStoredAuthSession,
  markReauthNeeded,
  registerReauthHandler,
  signInWithWallet,
} from "@/services/api/auth";
import { fetchBalance, type BalanceResult } from "@/lib/stellar";
import type { AuthenticationStore } from "../store/data/@types/authentication.entity";

function isUnsupportedSignMessageError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message?: unknown }).message)
        : "";
  return /does not support.*signMessage|signMessage.*not supported|not supported/i.test(
    message,
  );
}

/**
 * How long the selected wallet module gets to answer the session check that
 * follows a failed signature. The caller is still waiting for its error, so
 * a module that never answers must not hold it up indefinitely.
 */
const SESSION_CHECK_TIMEOUT_MS = 3000;

let startupRestoreCompleted = false;

export function resetStartupRestore(): void {
  startupRestoreCompleted = false;
}

/**
 * Non-interactive check, run after a signing call failed, of whether the
 * wallet session can still be used. Modeled on the focus probe in `useWallet`
 * below; it never opens a wallet popup.
 *
 * The most common signing failure is the user declining the request, which
 * leaves the session intact, so a failure alone says nothing about the
 * session. `StellarWalletsKit.getAddress()` only returns the address the kit
 * stored at connect time and never asks the wallet, which is why the check
 * also calls `getNetwork()`: that one reaches the selected wallet module.
 */
async function isWalletSessionUsable(
  provider: WalletProvider,
): Promise<boolean> {
  if (!provider.isConnected) return false;

  // Only a kit-backed session can be probed. Any other registered provider
  // (Privy, Pollar, smart accounts) manages its own session state.
  if (!(provider instanceof StellarWalletsKitProvider)) return true;

  const kit = getWalletKit();
  if (!kit) return false;

  const { address, network } = useAuthenticationStore.getState();

  try {
    const { address: currentAddress } = await kit.getAddress();
    if (currentAddress !== address) {
      // Never keep a token issued for a different address.
      clearStoredAuthSession();
      return false;
    }
  } catch {
    return false;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { networkPassphrase } = await Promise.race([
      kit.getNetwork(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Wallet session check timed out")),
          SESSION_CHECK_TIMEOUT_MS,
        );
      }),
    ]);
    const expectedPassphrase =
      network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
    return networkPassphrase === expectedPassphrase;
  } catch (error) {
    // A module that cannot report its network has still answered, and the
    // address check above passed, so there is nothing that says the session
    // is gone.
    return isUnsupportedGetNetworkError(error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Helper to update balance state from a BalanceResult
 */
function applyBalanceResult(result: BalanceResult, store: AuthenticationStore) {
  switch (result.status) {
    case "ok":
      store.setBalance(result.balance);
      store.setBalanceStatus("ok");
      store.setBalanceError(null);
      break;
    case "not_found":
      store.setBalance(null);
      store.setBalanceStatus("not_found");
      store.setBalanceError(null);
      break;
    case "error":
      store.setBalance(null);
      store.setBalanceStatus("error");
      store.setBalanceError(result.message);
      break;
  }
}

export const useWallet = () => {
  const address = useAuthenticationStore((state) => state.address);
  const balance = useAuthenticationStore((state) => state.balance);
  const balanceStatus = useAuthenticationStore((state) => state.balanceStatus);
  const balanceError = useAuthenticationStore((state) => state.balanceError);
  const isConnected = useAuthenticationStore((state) => state.isConnected);
  const isConnecting = useAuthenticationStore((state) => state.isConnecting);
  const isWalletDisconnected = useAuthenticationStore(
    (state) => state.isWalletDisconnected,
  );
  const network = useAuthenticationStore((state) => state.network);
  const apiAuthStatus = useAuthenticationStore((state) => state.apiAuthStatus);
  const selectedWalletId = useAuthenticationStore(
    (state) => state.selectedWalletId,
  );
  const pendingAction = useAuthenticationStore((state) => state.pendingAction);
  const setPendingAction = useAuthenticationStore(
    (state) => state.setPendingAction,
  );
  const setAddress = useAuthenticationStore((state) => state.setAddress);
  const setBalance = useAuthenticationStore((state) => state.setBalance);
  const setBalanceStatus = useAuthenticationStore(
    (state) => state.setBalanceStatus,
  );
  const setBalanceError = useAuthenticationStore(
    (state) => state.setBalanceError,
  );
  const setIsConnected = useAuthenticationStore(
    (state) => state.setIsConnected,
  );
  const setIsConnecting = useAuthenticationStore(
    (state) => state.setIsConnecting,
  );
  const setSelectedWalletId = useAuthenticationStore(
    (state) => state.setSelectedWalletId,
  );
  const setNetwork = useAuthenticationStore((state) => state.setNetwork);
  const setApiAuthStatus = useAuthenticationStore(
    (state) => state.setApiAuthStatus,
  );
  const triggerReconnectionPrompt = useAuthenticationStore(
    (state) => state.triggerReconnectionPrompt,
  );
  const resetSession = useAuthenticationStore((state) => state.resetSession);
  const reset = useAuthenticationStore((state) => state.reset);
  const clearReconnectionPrompt = useAuthenticationStore(
    (state) => state.clearReconnectionPrompt,
  );

  const store = useMemo(
    () => ({
      address,
      balance,
      balanceStatus,
      balanceError,
      isConnected,
      isConnecting,
      isWalletDisconnected,
      network,
      apiAuthStatus,
      selectedWalletId,
      pendingAction,
      setPendingAction,
      setAddress,
      setBalance,
      setBalanceStatus,
      setBalanceError,
      setIsConnected,
      setIsConnecting,
      setSelectedWalletId,
      setNetwork,
      setApiAuthStatus,
      triggerReconnectionPrompt,
      resetSession,
      reset,
      clearReconnectionPrompt,
    }),
    [
      address,
      balance,
      balanceStatus,
      balanceError,
      isConnected,
      isConnecting,
      isWalletDisconnected,
      network,
      apiAuthStatus,
      selectedWalletId,
      pendingAction,
      setPendingAction,
      setAddress,
      setBalance,
      setBalanceStatus,
      setBalanceError,
      setIsConnected,
      setIsConnecting,
      setSelectedWalletId,
      setNetwork,
      setApiAuthStatus,
      triggerReconnectionPrompt,
      resetSession,
      reset,
      clearReconnectionPrompt,
    ],
  );

  useEffect(() => {
    const network =
      store.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
    initializeWalletKit(network);
  }, [store.network]);

  useEffect(() => {
    const current = useAuthenticationStore.getState();
    if (
      current.selectedWalletId &&
      !walletRegistry.get(current.selectedWalletId)
    ) {
      current.setSelectedWalletId(null);
      current.setIsConnected(false);
    }
    current.setIsConnecting(false);

    // Ensure no stored token survives for a different address than the active one.
    const refreshed = useAuthenticationStore.getState();
    if (refreshed.isConnected && refreshed.address) {
      clearAuthSessionIfAddressMismatch(refreshed.address);
      const session = getStoredAuthSession();
      if (session && session.address === refreshed.address) {
        refreshed.setApiAuthStatus("authenticated");
      }
    } else {
      clearStoredAuthSession();
    }

    const restorePersistedKitSession = () => {
      if (startupRestoreCompleted) return;
      startupRestoreCompleted = true;

      const state = useAuthenticationStore.getState();
      if (!state.isConnected || !state.address || !state.selectedWalletId) {
        return;
      }
      const provider = walletRegistry.get(state.selectedWalletId);
      if (!(provider instanceof StellarWalletsKitProvider)) return;
      if (provider.isConnected) return;

      const expectedNetwork =
        state.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
      const expectedAddress = state.address;

      void provider
        .restore(expectedNetwork, expectedAddress)
        .then((restored) => {
          if (!restored) {
            clearStoredAuthSession();
            markReauthNeeded(false);
            useAuthenticationStore.getState().resetSession();
          }
        });
    };

    if (useAuthenticationStore.persist.hasHydrated()) {
      restorePersistedKitSession();
    } else {
      return useAuthenticationStore.persist.onFinishHydration(
        restorePersistedKitSession,
      );
    }
  }, []);

  /**
   * Runs the API challenge -> SEP-53 signMessage -> session handshake for a
   * connected wallet. Rejecting the sign-in prompt never disconnects the
   * wallet; it keeps the wallet connected and marks sign-in as required.
   */
  const authenticateSession = useCallback(
    async (
      walletAddress: string,
      provider: WalletProvider | undefined,
      activeNetwork: "testnet" | "mainnet",
    ): Promise<boolean> => {
      // Never keep a token issued for a different address.
      clearAuthSessionIfAddressMismatch(walletAddress);

      const networkPassphrase =
        activeNetwork === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

      let signMessageFn:
        | ((
            message: string,
            addr: string,
            passphrase: string,
          ) => Promise<string>)
        | null = null;

      if (provider) {
        if (canSignMessages(provider)) {
          signMessageFn = (message, addr, passphrase) =>
            provider.signMessage(message, addr, passphrase);
        }
      } else {
        const kit = getWalletKit() as {
          signMessage?: (
            message: string,
            opts?: { address?: string; networkPassphrase?: string },
          ) => Promise<{ signedMessage: string }>;
        } | null;
        if (kit && typeof kit.signMessage === "function") {
          const kitSignMessage = kit.signMessage.bind(kit);
          signMessageFn = async (message, addr, passphrase) => {
            const { signedMessage } = await kitSignMessage(message, {
              address: addr,
              networkPassphrase: passphrase,
            });
            return signedMessage;
          };
        }
      }

      if (!signMessageFn) {
        clearStoredAuthSession();
        markReauthNeeded(false);
        useAuthenticationStore.getState().setApiAuthStatus("unsupported");
        return false;
      }

      useAuthenticationStore.getState().setApiAuthStatus("signing_in");

      try {
        await signInWithWallet({
          address: walletAddress,
          networkPassphrase,
          signMessage: signMessageFn,
        });
        useAuthenticationStore.getState().setApiAuthStatus("authenticated");
        return true;
      } catch (error) {
        clearStoredAuthSession();
        if (isUnsupportedSignMessageError(error)) {
          markReauthNeeded(false);
          useAuthenticationStore.getState().setApiAuthStatus("unsupported");
        } else {
          useAuthenticationStore
            .getState()
            .setApiAuthStatus("sign_in_required");
        }
        return false;
      }
    },
    [],
  );

  const signIn = useCallback(async (): Promise<boolean> => {
    const state = useAuthenticationStore.getState();
    if (!state.isConnected || !state.address) return false;
    const provider = state.selectedWalletId
      ? walletRegistry.get(state.selectedWalletId)
      : undefined;
    return authenticateSession(state.address, provider, state.network);
  }, [authenticateSession]);

  // Listen for 401 unauthorized events from apiClient and register the
  // re-authentication prompt handler for the next protected request.
  useEffect(() => {
    const handleUnauthorized = () => {
      clearStoredAuthSession();
      markReauthNeeded(true);
      const state = useAuthenticationStore.getState();
      if (state.isConnected) {
        state.setApiAuthStatus("sign_in_required");
      }
    };

    window.addEventListener("auth:unauthorized", handleUnauthorized);
    registerReauthHandler(isConnected ? signIn : null);

    return () => {
      window.removeEventListener("auth:unauthorized", handleUnauthorized);
      registerReauthHandler(null);
    };
  }, [isConnected, signIn]);

  /**
   * Passive reconnection check: the Stellar Wallets Kit exposes no
   * onAccountChange/onNetworkChange subscription, so the only way to notice an
   * extension lock, revoked session, or out-of-band network switch is to probe
   * it. We probe on window focus rather than on an interval - cheap, and it
   * naturally fires exactly when a user comes back from the extension popup.
   */
  useEffect(() => {
    const verifyConnection = async () => {
      if (!isConnected) return;

      // Only the raw kit lacks connection events. A registered provider
      // (privy, smart-account-kit) manages its own session state, so skip it.
      const registered = selectedWalletId
        ? walletRegistry.get(selectedWalletId)
        : undefined;
      const usesStellarWalletsKit =
        !registered || registered.id === "stellar-wallets-kit";
      if (!usesStellarWalletsKit) return;

      const kit = getWalletKit();
      if (!kit) return;

      try {
        const { address: currentAddress } = await kit.fetchAddress();
        if (currentAddress !== address) {
          clearStoredAuthSession();
          useAuthenticationStore.getState().triggerReconnectionPrompt();
          return;
        }

        const { networkPassphrase } = await kit.getNetwork();
        const expectedPassphrase =
          network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

        if (networkPassphrase !== expectedPassphrase) {
          useAuthenticationStore.getState().triggerReconnectionPrompt();
        }
      } catch (error) {
        // Focus comes back to the page when a wallet popup closes, including
        // after a declined signature. A module that cannot report its
        // network rejects getNetwork() every time, which says nothing about
        // the session.
        if (!isUnsupportedGetNetworkError(error)) {
          useAuthenticationStore.getState().triggerReconnectionPrompt();
        }
      }
    };

    window.addEventListener("focus", verifyConnection);
    return () => window.removeEventListener("focus", verifyConnection);
  }, [isConnected, selectedWalletId, address, network]);

  /**
   * Legacy connect: opens the StellarWalletsKit modal.
   * Kept for backward compatibility with existing onClick={connect} usages.
   */
  const connect = useCallback(async () => {
    const kit = getWalletKit();
    if (!kit) return;

    try {
      store.setIsConnecting(true);

      // Go through the registered kit provider when there is one. Storing the
      // picked module's own id (e.g. "freighter") would not match any registry
      // entry, so signTransaction/signAuthEntry would refuse to run for a
      // session opened here, and the provider's own connected state would
      // never be set.
      const kitProvider = walletRegistry
        .getAll()
        .find((p) => p instanceof StellarWalletsKitProvider);
      let address: string;
      let connectedProvider: WalletProvider | undefined;
      if (kitProvider instanceof StellarWalletsKitProvider) {
        ({ address } = await kitProvider.connect(
          store.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
        ));
        store.setSelectedWalletId(kitProvider.id);
        connectedProvider = kitProvider;
      } else {
        ({ address } = await kit.authModal());
        store.setSelectedWalletId(kit.selectedModule.productId);
      }
      store.setAddress(address);
      store.setIsConnected(true);

      const result = await fetchBalance(address, store.network);
      applyBalanceResult(result, store);

      await authenticateSession(address, connectedProvider, store.network);
    } catch (error) {
      // authModal() rejects with { code: -1, message: "The user closed the
      // modal." } when the user dismisses the picker without selecting a
      // wallet - that's not a failure, just a no-op like the old onClosed.
      const userClosedModal =
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        (error as { message?: unknown }).message ===
          "The user closed the modal.";

      if (!userClosedModal) {
        console.error("Error connecting wallet:", error);
        // Same reasoning as connectWith(): don't wipe the reconnection
        // banner via a full reset() when the (re)connect attempt itself
        // is what failed.
        store.resetSession();
      }
    } finally {
      store.setIsConnecting(false);
    }
  }, [store, authenticateSession]);

  /**
   * Connect using a named provider from the registry.
   * Use this when presenting a provider-selection UI.
   */
  const connectWith = useCallback(
    async (providerId: string) => {
      const provider = walletRegistry.get(providerId);
      if (!provider) throw new Error(`Unknown wallet provider: ${providerId}`);

      store.setIsConnecting(true);
      try {
        const { address } = await provider.connect();
        store.setAddress(address);
        store.setSelectedWalletId(providerId);
        store.setIsConnected(true);

        const result = await fetchBalance(address, store.network);
        applyBalanceResult(result, store);

        await authenticateSession(address, provider, store.network);
      } catch (error) {
        console.error("Error connecting wallet:", error);
        // A partial reset only: a failed (re)connect attempt must not wipe
        // isWalletDisconnected/pendingAction, or the reconnection banner the
        // user is trying to act on would vanish along with the session.
        store.resetSession();
        throw error;
      } finally {
        store.setIsConnecting(false);
      }
    },
    [store, authenticateSession],
  );

  const disconnect = useCallback(async () => {
    if (store.selectedWalletId) {
      const provider = walletRegistry.get(store.selectedWalletId);
      await provider?.disconnect();
    }
    clearStoredAuthSession();
    markReauthNeeded(false);
    store.reset();
  }, [store]);

  const switchNetwork = useCallback(
    (network: "testnet" | "mainnet") => {
      store.setNetwork(network);
    },
    [store],
  );

  const refreshBalance = useCallback(async () => {
    if (!store.address) return;
    const result = await fetchBalance(store.address, store.network);
    applyBalanceResult(result, store);
  }, [store]);

  const signTransaction = useCallback(
    async (xdr: string, networkPassphrase: string) => {
      const provider = walletRegistry.get(store.selectedWalletId ?? "");
      if (!provider || !isSignableWalletProvider(provider)) {
        throw new Error(
          "Connected wallet does not support transaction signing",
        );
      }

      try {
        return await provider.signTransaction(xdr, networkPassphrase);
      } catch (error) {
        // The kit doesn't distinguish "user rejected" from "wallet gone" in
        // its error shape, so ask the session itself and only surface the
        // reconnection prompt when it is actually unusable. This call is
        // finished either way: the caller gets the error and ends its own
        // flow, so it is never queued as the pending action. Resuming it
        // after a reconnect would ask the user to sign a transaction that
        // nothing submits anymore.
        if (!(await isWalletSessionUsable(provider))) {
          store.triggerReconnectionPrompt();
        }
        throw error;
      }
    },
    [store],
  );

  /**
   * Signs a single Soroban authorization entry with the connected wallet.
   *
   * Needed for any multi-party contract invocation (an on-chain action
   * requiring more than one signer's `require_auth()`), where each party
   * must produce their own auth-entry signature before the fully-authorized
   * transaction can be assembled. Signing the whole transaction is not
   * enough for that case: only `signTransaction` covers a single-signer
   * invocation.
   *
   * Throws immediately, without attempting a call, when the connected
   * provider is categorically incapable of this (Privy, Pollar, no wallet
   * connected). A `StellarWalletsKitProvider` session always passes that
   * check, since the kit exposes the method uniformly, but the specific
   * wallet module the user picked (Freighter, Albedo, xBull, a hardware
   * wallet, ...) may still reject the call itself if that wallet doesn't
   * implement it for real; that rejection is rethrown from the call below
   * exactly like any other signing failure. Check `canSignAuthEntries`
   * before offering this action in the UI, but still handle a rejection
   * from this method, since that per-wallet case cannot be ruled out ahead
   * of time.
   */
  const signAuthEntry = useCallback(
    async (
      authEntryXdr: string,
      signerAddress: string,
      networkPassphrase: string,
    ) => {
      const provider = walletRegistry.get(store.selectedWalletId ?? "");
      if (!provider || !canSignAuthEntries(provider)) {
        throw new Error(
          "Connected wallet does not support signing authorization entries",
        );
      }

      try {
        return await provider.signAuthEntry(
          authEntryXdr,
          signerAddress,
          networkPassphrase,
        );
      } catch (error) {
        // Same reasoning as signTransaction: the kit's rejection shape
        // doesn't distinguish "this wallet can't do this" or "the user
        // declined" from "the session is gone", so only a failed session
        // check raises the reconnection prompt, and the call is not queued.
        if (!(await isWalletSessionUsable(provider))) {
          store.triggerReconnectionPrompt();
        }
        throw error;
      }
    },
    [store],
  );

  /**
   * Whether the connected wallet is worth offering a co-signing action for.
   *
   * `true` only means the provider exposes the capability, not that the
   * specific underlying wallet the user picked will actually accept a
   * `signAuthEntry` call; see `signAuthEntry`'s own doc comment.
   */
  const selectedProvider = store.selectedWalletId
    ? walletRegistry.get(store.selectedWalletId)
    : undefined;
  const walletCanSignAuthEntries = selectedProvider
    ? canSignAuthEntries(selectedProvider)
    : false;
  const walletCanSignMessages = selectedProvider
    ? canSignMessages(selectedProvider)
    : false;

  /**
   * Reconnects the active wallet session. For Stellar Wallets Kit sessions,
   * tries a headless `restore()` first using the kit's persisted module and
   * opens the selection modal only if restoring fails.
   */
  const reconnect = useCallback(async () => {
    const provider = store.selectedWalletId
      ? walletRegistry.get(store.selectedWalletId)
      : undefined;
    const kitProvider =
      provider instanceof StellarWalletsKitProvider
        ? provider
        : !provider
          ? walletRegistry
              .getAll()
              .find(
                (p): p is StellarWalletsKitProvider =>
                  p instanceof StellarWalletsKitProvider,
              )
          : undefined;

    let restoredHeadlessly = false;
    if (kitProvider && store.address) {
      const expectedNetwork =
        store.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
      restoredHeadlessly = await kitProvider.restore(
        expectedNetwork,
        store.address,
      );
      if (restoredHeadlessly) {
        store.setSelectedWalletId(kitProvider.id);
        store.setIsConnected(true);
        const result = await fetchBalance(store.address, store.network);
        applyBalanceResult(result, store);
        const existingSession = getStoredAuthSession();
        if (!existingSession || existingSession.address !== store.address) {
          await authenticateSession(store.address, kitProvider, store.network);
        }
      }
    }

    if (!restoredHeadlessly) {
      if (provider) {
        await connectWith(provider.id);
      } else {
        await connect();
      }
    }

    // The legacy connect() path resolves even when the user closes the
    // wallet-selection modal without picking a wallet (onClosed doesn't
    // reject). Read fresh state rather than the stale `store` closure to
    // confirm a session actually came back before dismissing the prompt -
    // otherwise a cancelled reconnect would silently hide its own banner.
    const { isConnected, address, pendingAction } =
      useAuthenticationStore.getState();
    if (!isConnected || !address) return;

    store.clearReconnectionPrompt();

    if (pendingAction) {
      try {
        await pendingAction();
      } catch (error) {
        console.error("Error resuming pending action after reconnect:", error);
        store.triggerReconnectionPrompt(pendingAction);
      }
    }
  }, [store, connect, connectWith, authenticateSession]);

  return {
    address: store.address,
    balance: store.balance,
    balanceStatus: store.balanceStatus,
    balanceError: store.balanceError,
    isConnected: store.isConnected,
    isConnecting: store.isConnecting,
    isWalletDisconnected: store.isWalletDisconnected,
    network: store.network,
    apiAuthStatus: store.apiAuthStatus,
    selectedWalletId: store.selectedWalletId,
    providers: walletRegistry.getAll(),
    connect,
    connectWith,
    disconnect,
    reconnect,
    signIn,
    dismissReconnectionPrompt: store.clearReconnectionPrompt,
    switchNetwork,
    refreshBalance,
    signTransaction,
    signAuthEntry,
    canSignAuthEntries: walletCanSignAuthEntries,
    canSignMessages: walletCanSignMessages,
  };
};
