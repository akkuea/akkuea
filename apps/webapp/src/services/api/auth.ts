import { apiClient, setApiClientAuthBridge } from "./client";

export const AUTH_TOKEN_KEY = "auth_token";
export const AUTH_TOKEN_ADDRESS_KEY = "auth_token_address";

export interface AuthChallengeResponse {
  nonce: string;
  message: string;
  expiresAt: number;
}

export interface AuthSessionResponse {
  token: string;
  user: {
    id: string;
    walletAddress: string;
    displayName: string | null;
  };
}

export interface StoredAuthSession {
  token: string;
  address: string;
}

let reauthNeeded = false;
let reauthHandler: (() => Promise<boolean>) | null = null;
let inFlightReauth: Promise<boolean> | null = null;

/**
 * Returns the stored JWT and the Stellar address it belongs to, or null when
 * no complete session is stored.
 */
export function getStoredAuthSession(): StoredAuthSession | null {
  if (typeof window === "undefined") return null;
  const token = localStorage.getItem(AUTH_TOKEN_KEY);
  const address = localStorage.getItem(AUTH_TOKEN_ADDRESS_KEY);
  if (!token || !address) return null;
  return { token, address };
}

/**
 * Persists the JWT together with the Stellar address it was issued for.
 * Never logs the token.
 */
export function setStoredAuthSession(token: string, address: string): void {
  if (typeof window === "undefined") return;
  localStorage.setItem(AUTH_TOKEN_KEY, token);
  localStorage.setItem(AUTH_TOKEN_ADDRESS_KEY, address);
  reauthNeeded = false;
}

/**
 * Removes any stored JWT and its associated address.
 */
export function clearStoredAuthSession(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(AUTH_TOKEN_KEY);
  localStorage.removeItem(AUTH_TOKEN_ADDRESS_KEY);
}

/**
 * Removes the stored token if it does not belong to `address`.
 * Guarantees a token is never kept for an address other than the connected one.
 */
export function clearAuthSessionIfAddressMismatch(address: string): void {
  if (typeof window === "undefined") return;
  const token = localStorage.getItem(AUTH_TOKEN_KEY);
  const storedAddress = localStorage.getItem(AUTH_TOKEN_ADDRESS_KEY);
  if (token && storedAddress !== address) {
    clearStoredAuthSession();
  }
}

export function markReauthNeeded(needed: boolean): void {
  reauthNeeded = needed;
}

export function isReauthNeeded(): boolean {
  return reauthNeeded;
}

export function registerReauthHandler(
  handler: (() => Promise<boolean>) | null,
): void {
  reauthHandler = handler;
}

/**
 * Invokes the registered sign-in handler when a previous 401 cleared the token
 * and the user initiates another protected request. Coalesces concurrent calls
 * so the wallet only prompts once.
 */
export async function promptReauthIfNeeded(): Promise<boolean> {
  if (!reauthNeeded || !reauthHandler) return true;
  if (inFlightReauth) return inFlightReauth;

  inFlightReauth = reauthHandler().finally(() => {
    inFlightReauth = null;
  });
  return inFlightReauth;
}

export async function requestAuthChallenge(
  stellarAddress: string,
): Promise<AuthChallengeResponse> {
  const response = await apiClient.post<AuthChallengeResponse>(
    "/auth/challenge",
    { stellarAddress },
    { retries: 0 },
  );
  return response.data;
}

export async function verifyAuthSession(
  stellarAddress: string,
  signature: string,
): Promise<AuthSessionResponse> {
  const response = await apiClient.post<AuthSessionResponse>(
    "/auth/session",
    { stellarAddress, signature },
    { retries: 0 },
  );
  return response.data;
}

/**
 * Runs the full wallet-to-API sign-in handshake:
 * 1. Requests a fresh challenge message for `address`.
 * 2. Signs the exact message using the wallet's SEP-53 `signMessage`.
 * 3. Exchanges the signature for a JWT via `/auth/session`.
 * 4. Stores the JWT together with `address` in localStorage.
 */
export async function signInWithWallet(args: {
  address: string;
  networkPassphrase: string;
  signMessage: (
    message: string,
    address: string,
    networkPassphrase: string,
  ) => Promise<string>;
}): Promise<AuthSessionResponse> {
  const challenge = await requestAuthChallenge(args.address);
  const signature = await args.signMessage(
    challenge.message,
    args.address,
    args.networkPassphrase,
  );
  const session = await verifyAuthSession(args.address, signature);
  setStoredAuthSession(session.token, args.address);
  return session;
}

export const authApi = {
  requestChallenge: requestAuthChallenge,
  verifySession: verifyAuthSession,
  signInWithWallet,
};

setApiClientAuthBridge({
  promptReauthIfNeeded,
  markReauthNeeded,
});
