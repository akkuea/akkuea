"use client";

import { useCallback, useEffect, useMemo } from "react";
import { Networks } from "@creit.tech/stellar-wallets-kit";
import { useAuthenticationStore } from "../store/data/slices/authentication.slice";
import { initializeWalletKit, getWalletKit } from "../constant/walletKit";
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
    if (!current.isConnected || current.selectedWalletId !== "stellar-wallets-kit") {
      return;
    }
    const provider = walletRegistry.get("stellar-wallets-kit");
    if (!(provider instanceof StellarWalletsKitProvider)) return;
    void provider
      .restore(current.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET)
      .then((restored) => {
        if (!restored) {
          useAuthenticationStore.getState().resetSession();
        }
      })
      .catch(() => {
        useAuthenticationStore.getState().resetSession();
      });
  }, []);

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
      const current = useAuthenticationStore.getState();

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
      if (
        current.selectedWalletId === "stellar-wallets-kit" &&
        !(kit instanceof StellarWalletsKitProvider)
      ) {
        return;
      }

      try {
        const [{ address: currentAddress }, { networkPassphrase }] =
          await Promise.all([kit.fetchAddress(), kit.getNetwork()]);

        const expectedPassphrase =
          network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

        if (
          currentAddress !== current.address ||
          networkPassphrase !== expectedPassphrase
        ) {
          if (currentAddress !== address) {
            clearStoredAuthSession();
          }
          useAuthenticationStore.getState().triggerReconnectionPrompt();
        }
      } catch {
        useAuthenticationStore.getState().triggerReconnectionPrompt();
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

      const attempt = () => provider.signTransaction(xdr, networkPassphrase);

      try {
        return await attempt();
      } catch (error) {
        // The kit doesn't distinguish "user rejected" from "wallet gone" in
        // its error shape, but either way the session can no longer sign, so
        // surface the reconnection prompt instead of letting this fail silently
        // on the next unrelated action. Queue the same call as the pending
        // action so a successful reconnect can resume it automatically.
        store.triggerReconnectionPrompt(attempt);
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
   * implement it for real; that rejection surfaces from the attempt below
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

      const attempt = () =>
        provider.signAuthEntry(authEntryXdr, signerAddress, networkPassphrase);

      try {
        return await attempt();
      } catch (error) {
        // Same reasoning as signTransaction: the kit's rejection shape
        // doesn't distinguish "this wallet can't do this" from "the session
        // is gone", so route through the same reconnection path rather than
        // failing silently.
        store.triggerReconnectionPrompt(attempt);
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
   * Re-invokes whichever connect path established the current session
   * (registry provider vs. legacy raw-kit connect) using the id already saved
   * in the store. Note: for the Stellar Wallets Kit this still opens its
   * selection modal - the kit has no headless "resume session" API.
   */
  const reconnect = useCallback(async () => {
    const provider = store.selectedWalletId
      ? walletRegistry.get(store.selectedWalletId)
      : undefined;
    const current = useAuthenticationStore.getState();

    if (provider instanceof StellarWalletsKitProvider) {
      const restored = await provider
        .restore(
          current.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
        )
        .catch(() => false);
      if (restored) {
        store.clearReconnectionPrompt();
        return;
      }
    }

    if (provider) {
      await connectWith(provider.id);
    } else {
      await connect();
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
  }, [store, connect, connectWith]);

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
