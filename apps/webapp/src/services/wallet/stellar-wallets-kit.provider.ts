import { StellarWalletsKit, Networks } from "@creit.tech/stellar-wallets-kit";
import {
  getWalletKit,
  initializeWalletKit,
  isUnsupportedGetNetworkError,
} from "@/components/auth/constant/walletKit";
import type { AuthEntrySigningProvider, MessageSigningProvider } from "./types";

export class StellarWalletsKitProvider
  implements AuthEntrySigningProvider, MessageSigningProvider
{
  readonly id = "stellar-wallets-kit";
  readonly name = "Stellar Wallet";

  private _isConnected = false;

  get isConnected(): boolean {
    return this._isConnected;
  }

  private getKit(network: Networks): typeof StellarWalletsKit {
    return initializeWalletKit(network);
  }

  async connect(
    network: Networks = Networks.TESTNET,
  ): Promise<{ address: string }> {
    const kit = this.getKit(network);

    try {
      const { address } = await kit.authModal();
      this._isConnected = true;
      return { address };
    } catch (err) {
      this._isConnected = false;
      throw err;
    }
  }

  async restore(
    network: Networks = Networks.TESTNET,
    expectedAddress?: string,
  ): Promise<boolean> {
    const kit = this.getKit(network);
    try {
      const selectedModule = kit.selectedModule;
      if (!selectedModule) {
        this._isConnected = false;
        return false;
      }
      const targetAddress = expectedAddress ?? (await kit.getAddress()).address;
      const { address } = await kit.fetchAddress();
      if (!address || address !== targetAddress) {
        this._isConnected = false;
        return false;
      }
      try {
        const { networkPassphrase } = await kit.getNetwork();
        if (networkPassphrase !== network) {
          this._isConnected = false;
          return false;
        }
      } catch (error) {
        if (!isUnsupportedGetNetworkError(error)) {
          this._isConnected = false;
          return false;
        }
      }
      this._isConnected = true;
      return true;
    } catch {
      this._isConnected = false;
      return false;
    }
  }

  async disconnect(): Promise<void> {
    this._isConnected = false;
    const kit = getWalletKit() ?? StellarWalletsKit;
    if (typeof kit.disconnect === "function") {
      await kit.disconnect();
    }
  }

  /**
   * Signs a full transaction XDR with the currently selected module.
   *
   * `getKit()` (not `getKit(network)`) is intentional here: this only runs
   * after `connect()` has already initialized the kit with the right
   * network, and re-initializing on every sign call would silently reset
   * `selectedModuleId` to `undefined` between calls.
   */
  async signTransaction(
    xdr: string,
    networkPassphrase: string,
  ): Promise<string> {
    const kit = this.requireInitializedKit();
    const { signedTxXdr } = await kit.signTransaction(xdr, {
      networkPassphrase,
    });
    return signedTxXdr;
  }

  /**
   * Signs a single Soroban authorization entry with the currently selected
   * module.
   *
   * The kit exposes this uniformly regardless of which underlying wallet is
   * selected, but not every wallet module implements it for real - some
   * (Albedo, Lobstr, xBull, hardware wallets, at least as of kit v2.6.0)
   * reject every call with a "does not support signAuthEntry" style error.
   * There is no separate capability check on the kit side, so that rejection
   * is the only way to learn this, and callers must treat it as an expected,
   * user-facing outcome rather than an unexpected failure.
   */
  async signAuthEntry(
    authEntryXdr: string,
    signerAddress: string,
    networkPassphrase: string,
  ): Promise<string> {
    const kit = this.requireInitializedKit();
    const { signedAuthEntry } = await kit.signAuthEntry(authEntryXdr, {
      address: signerAddress,
      networkPassphrase,
    });
    return signedAuthEntry;
  }

  /**
   * Signs an arbitrary UTF-8 message following SEP-53 using the currently
   * selected wallet module.
   *
   * Like `signAuthEntry`, the kit exposes this uniformly, while individual
   * wallet modules that do not support SEP-53 message signing reject at call
   * time. Callers should treat such rejections as an unsupported-wallet state.
   */
  async signMessage(
    message: string,
    address: string,
    networkPassphrase: string,
  ): Promise<string> {
    const kit = this.requireInitializedKit();
    const { signedMessage } = await kit.signMessage(message, {
      address,
      networkPassphrase,
    });
    return signedMessage;
  }

  private requireInitializedKit(): typeof StellarWalletsKit {
    if (!this._isConnected) {
      throw new Error("Stellar wallet is not connected. Call connect() first.");
    }
    return getWalletKit() ?? StellarWalletsKit;
  }
}
