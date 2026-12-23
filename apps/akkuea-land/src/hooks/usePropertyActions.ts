import { useState } from "react";
import { IMPROVEMENT_LEVELS, IMPROVEMENT_UPGRADE_COST } from "@akkuea/shared";
import { GameProperty } from "../types/game.types";
import { useGameWallet } from "@/hooks/useGameWallet";
import {
  buildBuyFromTreasuryXdr,
  buildBuyFromPlayerXdr,
  buildImprovePropertyXdr,
  buildApproveMarketplaceXdr,
  buildListForSaleXdr,
  buildClaimIncomeXdr,
  TREASURY_ADDRESS,
} from "@/lib/soroban-tx";
import { TxNotConfirmedError } from "@/lib/tx-confirmation";

export const usePropertyActions = (
  property: GameProperty,
  onPropertyUpdate: (updated: GameProperty) => void,
  viewerAddress: string | null,
  isConnected: boolean,
) => {
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  // Shared signing path: signs with the connected wallet, submits, waits for
  // confirmation, then refreshes the LAND balance shown in the header.
  // Throws on signing failure, submission error, on-chain failure, or when
  // the transaction is not confirmed in time (TxNotConfirmedError).
  const { signAndSubmitTx } = useGameWallet();

  const handleAction = async (
    actionName: string,
    pendingMsg: string,
    optimisticUpdate: () => GameProperty,
    txLogic: () => Promise<void>,
  ) => {
    if (!isConnected || !viewerAddress) {
      setError("Wallet not connected");
      return;
    }

    const previousProperty = { ...property };
    setPendingAction(pendingMsg);
    setError(null);
    setSuccess(null);

    try {
      onPropertyUpdate(optimisticUpdate());
      await txLogic();
      setSuccess(`${actionName} completed successfully!`);
    } catch (err) {
      onPropertyUpdate(previousProperty);
      if (err instanceof TxNotConfirmedError) {
        setError(
          `${actionName} was not confirmed yet (transaction ${err.hash}). Check it on a Stellar explorer before retrying.`,
        );
      } else {
        setError(err instanceof Error ? err.message : `${actionName} failed.`);
      }
    } finally {
      setPendingAction(null);
    }
  };

  // ── Actions ──────────────────────────────────────────────────────────────

  const buyFromTreasury = async () => {
    await handleAction(
      "Buy from Treasury",
      "Signing treasury purchase on Stellar...",
      () => ({
        ...property,
        owner: viewerAddress!,
        availableShares: 0,
      }),
      async () => {
        const xdr = await buildBuyFromTreasuryXdr(
          viewerAddress!,
          property.id,
          TREASURY_ADDRESS,
        );
        await signAndSubmitTx(xdr);
      },
    );
  };

  const improveProperty = async () => {
    if (property.buildingLevel >= 3) {
      setError("Property is already at maximum level (Skyscraper).");
      return;
    }
    const nextLevel = (property.buildingLevel + 1) as 0 | 1 | 2 | 3;
    // Cost of the following upgrade (from nextLevel), per the game engine's
    // constants; 0 once the property reaches Skyscraper.
    const nextImproveCost =
      IMPROVEMENT_UPGRADE_COST[IMPROVEMENT_LEVELS[nextLevel]] ?? 0;

    await handleAction(
      "Improve Property",
      `Signing level improvement to ${
        nextLevel === 1
          ? "Residential"
          : nextLevel === 2
            ? "Commercial"
            : "Skyscraper"
      } on Stellar...`,
      () => ({
        ...property,
        buildingLevel: nextLevel,
        improveCost: nextImproveCost,
      }),
      async () => {
        const xdr = await buildImprovePropertyXdr(viewerAddress!, property.id);
        await signAndSubmitTx(xdr);
      },
    );
  };

  const listForSale = async (price: number) => {
    if (price <= 0) {
      setError("Listing price must be greater than zero.");
      return;
    }

    await handleAction(
      "List for Sale",
      "Signing listing creation on Stellar...",
      () => ({
        ...property,
        pricePerShare: price.toString(),
        isListed: true,
      }),
      async () => {
        // The marketplace escrows the NFT via transfer_from, so it must be
        // approved as spender before list() will succeed. signAndSubmitTx
        // throws unless approve confirmed, so list is never built without it.
        // Each confirmed transaction refreshes the balance, so the header is
        // current once the listing confirms.
        const approveXdr = await buildApproveMarketplaceXdr(
          viewerAddress!,
          property.id,
        );
        await signAndSubmitTx(approveXdr);

        const listXdr = await buildListForSaleXdr(
          viewerAddress!,
          property.id,
          price,
        );
        await signAndSubmitTx(listXdr);
      },
    );
  };

  const claimIncome = async () => {
    const earned = property.earnedIncome || 0;
    if (earned <= 0) {
      setError("No income available to claim.");
      return;
    }

    await handleAction(
      "Claim Income",
      "Claiming accrued rental income on Stellar...",
      () => ({
        ...property,
        earnedIncome: 0,
      }),
      async () => {
        const xdr = await buildClaimIncomeXdr(viewerAddress!, property.id);
        await signAndSubmitTx(xdr);
      },
    );
  };

  const buyFromPlayer = async () => {
    await handleAction(
      "Buy Property",
      "Signing purchase on Stellar...",
      () => ({
        ...property,
        owner: viewerAddress!,
        isListed: false,
      }),
      async () => {
        const xdr = await buildBuyFromPlayerXdr(viewerAddress!, property.id);
        await signAndSubmitTx(xdr);
      },
    );
  };

  return {
    buyFromTreasury,
    improveProperty,
    listForSale,
    claimIncome,
    buyFromPlayer,
    pendingAction,
    error,
    success,
    clearStates: () => {
      setError(null);
      setSuccess(null);
    },
  };
};
