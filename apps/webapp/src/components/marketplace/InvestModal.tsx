"use client";

import { useMemo, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  Lock,
  Wallet,
} from "lucide-react";
import type { PropertyInfo } from "@akkuea/shared";
import { Badge, Button, Input, Modal } from "@/components/ui";
import {
  formatCurrency,
  truncateAddress,
  cn,
  getExplorerUrl,
} from "@/lib/utils";
import { useWallet } from "@/components/auth/hooks";
import { PropertyImage } from "@/components/property/PropertyImage";
import { propertyApi } from "@/services/api/properties";
import * as purchaseService from "@/services/marketplace/purchase";
import { getPropertyTypeLabel } from "./marketplace.utils";

export interface InvestModalProps {
  property: PropertyInfo;
  isOpen: boolean;
  onClose: () => void;
  isConnected: boolean;
  walletAddress?: string | null;
  onConnectWallet: () => Promise<void> | void;
  onInvestmentSuccess?: () => void;
}

function shortenTxHash(hash: string): string {
  if (hash.length <= 16) {
    return hash;
  }

  return `${hash.slice(0, 8)}...${hash.slice(-8)}`;
}

interface PendingConfirmation {
  propertyId: string;
  hash: string;
  inclusionPending: boolean;
}

// In-memory reminder of outstanding confirmations. It survives closing and
// reopening the same property's modal, but not a full page reload.
const pendingPurchaseStore = new Map<string, PendingConfirmation>();

function pendingPurchaseKey(
  propertyId: string,
  buyer: string | null | undefined,
): string {
  return `${propertyId}:${buyer ?? ""}`;
}

function getPendingErrorHash(error: unknown): string | null {
  if (error === null || typeof error !== "object") {
    return null;
  }

  if (
    typeof purchaseService.PurchaseNotConfirmedError === "function" &&
    error instanceof purchaseService.PurchaseNotConfirmedError
  ) {
    return error.hash;
  }

  const hash = (error as { hash?: unknown }).hash;
  return typeof hash === "string" && hash.length > 0 ? hash : null;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function InvestModal({
  property,
  isOpen,
  onClose,
  isConnected,
  walletAddress,
  onConnectWallet,
  onInvestmentSuccess,
}: InvestModalProps) {
  const { network, signTransaction } = useWallet();
  const [tokens, setTokens] = useState(1);
  const [paymentMethod, setPaymentMethod] = useState<"usdc" | "fiat">("usdc");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingConfirmation | null>(() => {
      const remembered = walletAddress
        ? pendingPurchaseStore.get(
            pendingPurchaseKey(property.id, walletAddress),
          )
        : undefined;
      return remembered ? { ...remembered, propertyId: property.id } : null;
    });

  // Reset the form when the modal opens or the property changes, but keep an
  // outstanding confirmation for the same property so closing and reopening
  // never drops the original transaction hash.
  // Adjust state during render (React-recommended) instead of an effect to
  // satisfy react-hooks/set-state-in-effect and avoid deferred-reset races.
  const formSessionKey = `${isOpen ? "open" : "closed"}:${property.id}`;
  const [activeFormSession, setActiveFormSession] = useState(formSessionKey);
  if (formSessionKey !== activeFormSession) {
    setActiveFormSession(formSessionKey);
    const propertyChanged = !activeFormSession.endsWith(`:${property.id}`);
    if (propertyChanged) {
      setTokens(1);
      setPaymentMethod("usdc");
      setIsSubmitting(false);
      setError(null);
      setTxHash(null);
      const remembered = walletAddress
        ? pendingPurchaseStore.get(
            pendingPurchaseKey(property.id, walletAddress),
          )
        : undefined;
      setPendingConfirmation(
        remembered ? { ...remembered, propertyId: property.id } : null,
      );
    } else if (isOpen) {
      setTokens(1);
      setPaymentMethod("usdc");
      setIsSubmitting(false);
      if (!pendingConfirmation) {
        setError(null);
        setTxHash(null);
      }
    }
  }

  const maxTokens = property.availableShares;
  const pricePerToken = parseFloat(property.pricePerShare);
  const totalCost = tokens * pricePerToken;

  const purchaseSummary = useMemo(
    () => ({
      tokens,
      totalCost,
      remainingShares: Math.max(0, property.availableShares - tokens),
    }),
    [property.availableShares, tokens, totalCost],
  );

  function updatePendingConfirmation(pending: PendingConfirmation | null) {
    setPendingConfirmation(pending);
    const key = pendingPurchaseKey(property.id, walletAddress);
    if (pending) {
      pendingPurchaseStore.set(key, pending);
    } else {
      pendingPurchaseStore.delete(key);
    }
  }

  async function confirmPendingTransaction(
    hash: string,
    checkInclusion: boolean,
  ) {
    if (!walletAddress) {
      return;
    }

    if (checkInclusion) {
      // Before retrying confirmation for a transaction whose inclusion was
      // still pending, re-check the same hash on-chain. Never prepare, sign
      // or submit a replacement purchase here.
      const status =
        typeof purchaseService.checkPurchaseTransactionInclusion === "function"
          ? await purchaseService.checkPurchaseTransactionInclusion(
              hash,
              network,
            )
          : "SUCCESS";

      if (status === "UNKNOWN") {
        updatePendingConfirmation({
          propertyId: property.id,
          hash,
          inclusionPending: true,
        });
        setError(
          `The network has not included transaction ${hash} yet. Wait for it to confirm, then try again.`,
        );
        return;
      }

      if (status === "FAILED") {
        setError(
          `The transaction failed on-chain, so the purchase was not recorded. Check ${hash} in the explorer before trying again.`,
        );
        return;
      }

      updatePendingConfirmation({
        propertyId: property.id,
        hash,
        inclusionPending: false,
      });
    }

    // The API re-loads the transaction from Soroban RPC, verifies the
    // contract, function, buyer, amount and SharePurchase event, and only
    // then records the purchase. Confirming the same hash twice is safe.
    const result = await propertyApi.confirmBuyShares(
      property.id,
      hash,
      walletAddress,
    );

    updatePendingConfirmation(null);
    setError(null);
    setTxHash(result?.transactionHash ?? hash);
    onInvestmentSuccess?.();
  }

  async function handleConfirmInvestment() {
    if (!walletAddress) {
      await onConnectWallet();
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      // 1. The API prepares an unsigned `purchase_shares` transaction with the
      //    buyer as source. Payment is signed by the buyer, so no key material
      //    and no signed payload crosses the API boundary.
      const prepared = await propertyApi.prepareBuyShares(
        property.id,
        walletAddress,
        tokens,
      );

      // 2. Sign with the connected wallet. A rejected signature throws here,
      //    so confirm is never called without a signed transaction.
      const signedXdr = await signTransaction(
        prepared.xdr,
        purchaseService.purchaseNetworkPassphrase(network),
      );

      // 3. Submit to Soroban RPC directly. This throws when submission fails
      //    or the network returns no hash, instead of confirming a transaction
      //    that was never submitted.
      let hash: string;
      try {
        ({ hash } = await purchaseService.submitSignedPurchase(
          signedXdr,
          network,
        ));
      } catch (submissionError) {
        // The transaction may already be on-chain while inclusion polling ran
        // out. Keep its hash and switch to the pending confirmation state.
        const pendingHash = getPendingErrorHash(submissionError);
        if (pendingHash) {
          updatePendingConfirmation({
            propertyId: property.id,
            hash: pendingHash,
            inclusionPending: true,
          });
          setError(
            getErrorMessage(
              submissionError,
              `The network has not included transaction ${pendingHash} yet. Wait for it to confirm, then try again.`,
            ),
          );
          return;
        }
        throw submissionError;
      }

      // 4. Keep the hash as soon as submission returns one, before asking the
      //    API to confirm it. A confirmation failure must never discard it.
      updatePendingConfirmation({
        propertyId: property.id,
        hash,
        inclusionPending: false,
      });
      await confirmPendingTransaction(hash, false);
    } catch (submissionError) {
      setError(
        getErrorMessage(
          submissionError,
          "We couldn't submit the transaction. Please try again.",
        ),
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleRetryConfirmation() {
    if (!pendingConfirmation || !walletAddress) {
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      await confirmPendingTransaction(
        pendingConfirmation.hash,
        pendingConfirmation.inclusionPending,
      );
    } catch (retryError) {
      setError(
        getErrorMessage(
          retryError,
          "We couldn't confirm the transaction. Please try again.",
        ),
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  function handleRequestClose() {
    // Block Escape, backdrop and close button while a transaction is in flight.
    if (isSubmitting) {
      return;
    }
    onClose();
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleRequestClose}
      title="Invest in Property"
      size="lg"
      showCloseButton={!isSubmitting}
    >
      {pendingConfirmation && !txHash ? (
        <div className="space-y-6">
          <div className="flex flex-col items-center gap-4 py-4 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[#ff3e00]/30 bg-[#ff3e00]/10">
              <Clock className="h-7 w-7 text-[#ff3e00]" />
            </div>
            <div className="space-y-2">
              <p className="text-base font-semibold text-white">
                Awaiting confirmation
              </p>
              <p className="text-sm text-neutral-400">
                Your purchase transaction for {property.name} was submitted.
                Confirmation is still pending. Retry confirmation to finish
                recording it.
              </p>
            </div>
            <a
              href={getExplorerUrl(network, "tx", pendingConfirmation.hash)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-mono text-[#ff3e00] hover:underline"
            >
              {shortenTxHash(pendingConfirmation.hash)}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>

          {error && (
            <div
              className="rounded-lg border border-red-400/50 bg-red-950/70 p-3 text-sm text-red-100"
              role="alert"
              aria-live="assertive"
            >
              {error}
            </div>
          )}

          <div className="flex gap-3">
            <Button
              variant="outline"
              className="flex-1"
              onClick={handleRequestClose}
              disabled={isSubmitting}
            >
              Close
            </Button>
            <Button
              className="flex-1"
              isSecure
              isLoading={isSubmitting}
              disabled={!walletAddress}
              onClick={() => void handleRetryConfirmation()}
            >
              Retry confirmation
            </Button>
          </div>
        </div>
      ) : txHash ? (
        <div className="flex flex-col items-center gap-4 py-6 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[#00ff88]/30 bg-[#00ff88]/10">
            <CheckCircle2 className="h-7 w-7 text-[#00ff88]" />
          </div>
          <div className="space-y-2">
            <p className="text-base font-semibold text-white">
              Transaction submitted
            </p>
            <p className="text-sm text-neutral-400">
              Your investment request for {property.name} has been sent
              successfully.
            </p>
          </div>
          <a
            href={getExplorerUrl(network, "tx", txHash)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-xs font-mono text-[#ff3e00] hover:underline"
          >
            {shortenTxHash(txHash)}
            <ExternalLink className="h-3 w-3" />
          </a>
          <Button className="w-full" onClick={handleRequestClose}>
            Close
          </Button>
        </div>
      ) : (
        <div className="space-y-6">
          <div className="flex gap-4 rounded-lg border border-[#262626] bg-[#1a1a1a] p-4">
            <PropertyImage
              property={property}
              alt={`${property.name} - ${property.location.city}, ${property.location.country}`}
              width={80}
              height={80}
              className="h-20 w-20 rounded-lg object-cover"
            />
            <div className="min-w-0 flex-1">
              <h3 className="font-semibold text-white">{property.name}</h3>
              <p className="text-sm text-neutral-500">
                {property.location.city}, {property.location.country}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Badge variant={property.verified ? "success" : "outline"}>
                  {property.verified ? "Verified" : "Pending verification"}
                </Badge>
                <Badge variant="outline">
                  {getPropertyTypeLabel(property.propertyType)}
                </Badge>
              </div>
            </div>
          </div>

          {!isConnected && (
            <div
              className="rounded-lg border border-[#ff3e00]/40 bg-[#7c2d12]/80 p-4"
              role="alert"
            >
              <div className="flex items-start gap-3">
                <Wallet className="mt-0.5 h-5 w-5 text-[#ff3e00]" />
                <div className="space-y-2">
                  <p className="text-sm font-semibold text-white">
                    Connect your wallet to invest
                  </p>
                  <p className="text-sm text-neutral-400">
                    We need a connected Stellar wallet before we can submit the
                    investment transaction.
                  </p>
                  <Button
                    variant="accent"
                    onClick={() => void onConnectWallet()}
                  >
                    Connect Wallet
                  </Button>
                </div>
              </div>
            </div>
          )}

          {walletAddress && (
            <div className="rounded-lg border border-[#262626] bg-[#0a0a0a] p-4 text-xs font-mono text-neutral-400">
              Connected wallet:{" "}
              <span className="text-white">
                {truncateAddress(walletAddress)}
              </span>
            </div>
          )}

          <div>
            <div className="flex items-center gap-4">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setTokens((current) => Math.max(1, current - 1))}
                disabled={tokens <= 1 || isSubmitting}
                aria-label="Decrease token count"
              >
                -
              </Button>
              <Input
                label="Number of Tokens"
                type="number"
                min={1}
                max={Math.max(1, maxTokens)}
                value={tokens}
                onChange={(event) => {
                  const nextValue = parseInt(event.target.value, 10);
                  const boundedValue = Number.isNaN(nextValue)
                    ? 1
                    : Math.max(1, Math.min(maxTokens, nextValue));
                  setTokens(boundedValue);
                }}
                className="w-24 text-center"
                disabled={isSubmitting || maxTokens === 0}
                aria-label="Number of tokens"
              />
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  setTokens((current) => Math.min(maxTokens, current + 1))
                }
                disabled={
                  tokens >= maxTokens || isSubmitting || maxTokens === 0
                }
                aria-label="Increase token count"
              >
                +
              </Button>
            </div>
            <p className="mt-2 font-mono text-[10px] text-neutral-600">
              Price per token: {formatCurrency(pricePerToken)}.{" "}
              {property.availableShares.toLocaleString()} shares currently
              available.
            </p>
          </div>

          <div>
            <p className="mb-2 block text-xs font-medium uppercase tracking-wider text-neutral-400">
              Payment Method
            </p>
            <div
              className="grid grid-cols-2 gap-3"
              role="radiogroup"
              aria-label="Payment method"
            >
              {(["usdc", "fiat"] as const).map((method) => {
                const isSelected = paymentMethod === method;

                return (
                  <button
                    key={method}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    aria-label={`${method === "usdc" ? "USDC" : "Fiat"} payment method`}
                    tabIndex={isSelected ? 0 : -1}
                    onClick={() => setPaymentMethod(method)}
                    onKeyDown={(event) => {
                      if (
                        event.key === "ArrowRight" ||
                        event.key === "ArrowLeft"
                      ) {
                        event.preventDefault();
                        const nextMethod = method === "usdc" ? "fiat" : "usdc";
                        setPaymentMethod(nextMethod);
                      }
                    }}
                    className={cn(
                      "cursor-pointer rounded-lg border-2 p-4 text-left transition-all",
                      isSelected
                        ? "border-[#00ff88] bg-[#00ff88]/10"
                        : "border-[#262626] hover:border-[#404040]",
                    )}
                  >
                    <span className="font-medium text-white">
                      {method === "usdc" ? "USDC" : "Fiat"}
                    </span>
                    <p className="mt-1 text-xs text-neutral-500">
                      {method === "usdc"
                        ? "Pay with stablecoin"
                        : "Card / bank transfer"}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3 rounded-lg border border-[#262626] bg-[#0a0a0a] p-4">
            <div className="flex justify-between text-sm">
              <span className="text-neutral-500">Tokens</span>
              <span className="font-mono text-white">
                {purchaseSummary.tokens}
              </span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-neutral-500">Price per Token</span>
              <span className="font-mono text-white">
                {formatCurrency(pricePerToken)}
              </span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-neutral-500">
                Remaining Shares After Purchase
              </span>
              <span className="font-mono text-white">
                {purchaseSummary.remainingShares.toLocaleString()}
              </span>
            </div>
            <div className="flex justify-between border-t border-[#262626] pt-3">
              <span className="font-medium text-white">Total</span>
              <span className="font-mono text-xl font-bold text-white">
                {formatCurrency(purchaseSummary.totalCost)}
              </span>
            </div>
          </div>

          {error && (
            <div
              className="rounded-lg border border-red-400/50 bg-red-950/70 p-3 text-sm text-red-100"
              role="alert"
              aria-live="assertive"
            >
              {error}
            </div>
          )}

          <div className="flex gap-3">
            <Button
              variant="outline"
              className="flex-1"
              onClick={handleRequestClose}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button
              className="flex-1"
              isSecure
              isLoading={isSubmitting}
              disabled={maxTokens === 0}
              onClick={() => void handleConfirmInvestment()}
              rightIcon={<ArrowRight className="h-4 w-4" />}
            >
              {isConnected ? "Confirm Investment" : "Connect Wallet"}
            </Button>
          </div>

          <p className="flex items-center justify-center gap-1 text-center font-mono text-[10px] text-neutral-600">
            <Lock className="h-3 w-3" />
            Secured by Stellar blockchain with institutional custody
          </p>
        </div>
      )}
    </Modal>
  );
}
