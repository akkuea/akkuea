"use client";

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { Transaction } from "@stellar/stellar-sdk";
import {
  privyProvider,
  type StellarWalletRef,
} from "@/services/wallet/privy.provider";
import { TIMEOUTS } from "@/lib/constants";
import {
  SigningPolicyAllowed,
  validateSigningPolicy,
} from "@/lib/privy-sign-policy";

interface LinkedAccountLike {
  type: string;
  id?: string | null;
  address?: string;
  chainType?: string;
  chain_type?: string;
}

function getWalletChainType(account: LinkedAccountLike): string | undefined {
  return account.chainType ?? account.chain_type;
}

function findStellarWalletInUser(
  linkedAccounts: LinkedAccountLike[] | undefined,
): StellarWalletRef | null {
  if (!linkedAccounts) return null;

  const account = linkedAccounts.find(
    (a) => a.type === "wallet" && getWalletChainType(a) === "stellar",
  );
  if (!account?.id || !account.address) return null;

  return { id: account.id, address: account.address };
}

async function ensureStellarWallet(
  getAccessToken: () => Promise<string | null>,
): Promise<StellarWalletRef> {
  let accessToken: string | null = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    accessToken = await getAccessToken();
    if (accessToken) break;
    await new Promise((r) => setTimeout(r, TIMEOUTS.AUTH_RETRY_DELAY_MS));
  }

  if (!accessToken) {
    throw new Error("Not authenticated with Privy");
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    TIMEOUTS.AUTH_REFRESH_MS,
  );

  try {
    const res = await fetch("/api/privy/create-wallet", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: "Unknown error" }));
      throw new Error(err.error ?? `Wallet creation failed: ${res.status}`);
    }

    return res.json();
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Wallet creation timed out");
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function signStellarTransaction(
  getAccessToken: () => Promise<string | null>,
  walletId: string,
  address: string,
  txXdr: string,
  networkPassphrase: string,
  onConfirm?: (summary: SigningPolicyAllowed) => Promise<boolean>,
): Promise<string> {
  // Preflight: decode and validate the transaction locally so the user can
  // review what they are about to sign. Uses the same module as the server.
  let summary: SigningPolicyAllowed | undefined;
  try {
    const tx = new Transaction(txXdr, networkPassphrase);
    const result = validateSigningPolicy(tx);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    summary = result;
  } catch (e) {
    if (e instanceof Error) {
      throw new Error(e.message);
    }
    throw new Error("Invalid transaction.");
  }

  // Client-side confirmation: the user reviews the decoded summary before
  // anything is sent to the signing route.
  if (onConfirm) {
    const confirmed = await onConfirm(summary);
    if (!confirmed) {
      throw new Error("Signing cancelled by user.");
    }
  }

  const accessToken = await getAccessToken();
  if (!accessToken) {
    throw new Error("Not authenticated with Privy");
  }

  const res = await fetch("/api/privy/sign", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ walletId, address, txXdr, networkPassphrase }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: "Unknown error" }));
    throw new Error(err.error ?? `Signing failed: ${res.status}`);
  }

  const { signedXdr } = await res.json();
  return signedXdr;
}

type AuthWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
};

function PrivyBridge() {
  const { login, logout, authenticated, ready, getAccessToken, user } =
    usePrivy();
  const authWaiters = useRef<AuthWaiter[]>([]);
  const [confirmation, setConfirmation] = useState<{
    resolve: (value: string) => void;
    reject: (reason?: unknown) => void;
    walletId: string;
    address: string;
    txXdr: string;
    networkPassphrase: string;
    summary: SigningPolicyAllowed;
  } | null>(null);
  const privyStateRef = useRef({
    login,
    logout,
    authenticated,
    ready,
    getAccessToken,
    user,
  });

  useLayoutEffect(() => {
    privyStateRef.current = {
      login,
      logout,
      authenticated,
      ready,
      getAccessToken,
      user,
    };
  });

  const cancelAuthWait = useCallback(() => {
    for (const waiter of authWaiters.current) {
      clearTimeout(waiter.timeoutId);
      waiter.reject(new Error("Connect cancelled"));
    }
    authWaiters.current = [];
  }, []);

  const wireStellarWallet = useCallback((wallet: StellarWalletRef) => {
    const { login, logout } = privyStateRef.current;
    privyProvider.setPrivyInterface({
      connect: () => Promise.resolve(login()),
      disconnect: logout,
      getAddress: () => wallet.address,
      signTransaction: (txXdr, networkPassphrase) =>
        new Promise<string>((resolve, reject) => {
          // Decode the summary so the confirmation dialog can render it.
          let summary: SigningPolicyAllowed;
          try {
            const tx = new Transaction(txXdr, networkPassphrase);
            const result = validateSigningPolicy(tx);
            if (!result.ok) {
              reject(new Error(result.reason));
              return;
            }
            summary = result;
          } catch {
            reject(new Error("Invalid transaction."));
            return;
          }
          setConfirmation({
            resolve,
            reject,
            walletId: wallet.id,
            address: wallet.address,
            txXdr,
            networkPassphrase,
            summary,
          });
        }),
    });
  }, []);

  const handleConfirm = useCallback(async () => {
    if (!confirmation) return;
    const { resolve, reject, walletId, address, txXdr, networkPassphrase } =
      confirmation;
    setConfirmation(null);
    try {
      const signedXdr = await signStellarTransaction(
        () => Promise.resolve(getAccessToken()),
        walletId,
        address,
        txXdr,
        networkPassphrase,
      );
      resolve(signedXdr);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  }, [confirmation, getAccessToken]);

  const handleCancel = useCallback(() => {
    if (!confirmation) return;
    confirmation.reject(new Error("Signing cancelled by user."));
    setConfirmation(null);
  }, [confirmation]);

  // Resolve any connect() calls waiting for authentication
  useEffect(() => {
    if (!authenticated || authWaiters.current.length === 0) return;

    for (const waiter of authWaiters.current) {
      clearTimeout(waiter.timeoutId);
      waiter.resolve();
    }
    authWaiters.current = [];
  }, [authenticated]);

  // Auth interface is stable - reads latest login/logout via ref
  useLayoutEffect(() => {
    privyProvider.setAuthInterface({
      login: () => privyStateRef.current.login(),
      logout: () => privyStateRef.current.logout(),
    });

    return () => {
      privyProvider.setAuthInterface(null);
    };
  }, []);

  // Bridge helpers are registered once when Privy is ready and kept stable
  // (reads dynamic state via ref so OAuth callbacks don't tear down the bridge).
  useLayoutEffect(() => {
    if (!ready) return;

    privyProvider.setBridgeHelpers({
      isAuthenticated: () => privyStateRef.current.authenticated,
      waitForAuthenticated: (timeoutMs: number) =>
        new Promise<void>((resolve, reject) => {
          if (privyStateRef.current.authenticated) {
            resolve();
            return;
          }

          const timeoutId = setTimeout(() => {
            authWaiters.current = authWaiters.current.filter(
              (w) => w.timeoutId !== timeoutId,
            );
            reject(new Error("Login cancelled or timed out"));
          }, timeoutMs);

          authWaiters.current.push({ resolve, reject, timeoutId });
        }),
      cancelAuthWait,
      getExistingStellarWallet: () =>
        findStellarWalletInUser(privyStateRef.current.user?.linkedAccounts),
      ensureStellarWallet: () =>
        ensureStellarWallet(privyStateRef.current.getAccessToken),
      wireWallet: wireStellarWallet,
    });

    return () => {
      privyProvider.setBridgeHelpers(null);
    };
  }, [ready, cancelAuthWait, wireStellarWallet]);

  // Prefetch: wire returning users' existing Stellar wallet on load
  useEffect(() => {
    if (!ready || !authenticated) {
      privyProvider.setPrivyInterface(null);
      return;
    }
    const existing = findStellarWalletInUser(user?.linkedAccounts);
    if (existing) {
      wireStellarWallet(existing);
    }
  }, [ready, authenticated, user, wireStellarWallet]);

  if (confirmation) {
    const { summary } = confirmation;
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
        <div
          className="bg-white rounded-lg shadow-xl p-6 max-w-md w-full border"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="sign-confirm-title"
        >
          <h2 id="sign-confirm-title" className="text-lg font-semibold mb-2">
            Confirm contract signature
          </h2>
          <p className="text-sm text-gray-600 mb-4">
            You are about to sign a transaction with your embedded wallet. This
            action cannot be undone.
          </p>
          <div className="mb-4">
            <p className="text-xs font-medium text-gray-500 uppercase mb-1">
              Contract
            </p>
            <p className="text-sm break-all">{summary.contractLabel}</p>
          </div>
          <div className="mb-4">
            <p className="text-xs font-medium text-gray-500 uppercase mb-1">
              Function
            </p>
            <p className="text-sm font-mono">{summary.functionName}</p>
          </div>
          <div className="mb-6">
            <p className="text-xs font-medium text-gray-500 uppercase mb-1">
              Arguments
            </p>
            <ul className="text-sm space-y-2">
              {Object.entries(summary.args).map(([key, value]) => (
                <li key={key} className="flex justify-between">
                  <span className="text-gray-500">{key}:</span>
                  <span className="font-mono break-all">{String(value)}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex gap-3">
            <button
              onClick={handleCancel}
              className="flex-1 px-4 py-2 text-gray-700 border border-gray-300 rounded hover:bg-gray-50 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              onClick={handleConfirm}
              className="flex-1 px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
            >
              Confirm
            </button>
          </div>
        </div>
      </div>
    );
  }

  return null;
}

export function PrivyWrapper({ children }: { children: React.ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;

  if (!appId) {
    return <>{children}</>;
  }

  return (
    <PrivyProvider
      appId={appId}
      config={{
        embeddedWallets: {
          createOnLogin: "users-without-wallets",
        },
      }}
    >
      <PrivyBridge />
      {children}
    </PrivyProvider>
  );
}
