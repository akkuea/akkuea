// All land tests share one JSDOM realm (see src/test/setupJsdom.ts).
// axe-core captures window/document when it is first imported, so renders
// and axe.run calls must use the same realm or axe rejects the container.
import { ensureSharedDom } from "@/test/setupJsdom";

import { afterAll, beforeEach, describe, expect, it, mock, vi } from "bun:test";
import React, { forwardRef } from "react";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { renderWithIntl } from "@/test/renderWithIntl";
import { GameProperty, BuildingLevel } from "../../../types/game.types";

// Mock framer-motion to bypass layout/sheet animations for synchronous UI
// assertions. Uses forwardRef, like the real motion components, so the panel's
// own ref (used for focus management) attaches to a real DOM node here too.
mock.module("framer-motion", () => {
  const motionDiv = forwardRef<HTMLDivElement, any>(function MotionDiv(
    { children, ...props },
    ref,
  ) {
    return (
      <div ref={ref} {...props}>
        {children}
      </div>
    );
  });
  const motionButton = forwardRef<HTMLButtonElement, any>(function MotionButton(
    { children, ...props },
    ref,
  ) {
    return (
      <button ref={ref} {...props}>
        {children}
      </button>
    );
  });

  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => (
      <>{children}</>
    ),
    motion: {
      div: motionDiv,
      button: motionButton,
    },
  };
});

const mockSignTransaction = vi
  .fn()
  .mockResolvedValue({ signedTxXdr: "mock-xdr" });

vi.mock("@/lib/walletKit", () => ({
  connectWalletKit: vi.fn(),
  getWalletKit: () => ({ signTransaction: mockSignTransaction }),
  initializeWalletKit: vi.fn(),
}));

// Mock the Soroban XDR builders + RPC calls so clicking an action button
// never makes a real network call to testnet - this test only cares about
// PropertyPanel wiring the right ownership state to the right sub-panel.
const TEST_TREASURY_ADDRESS =
  "GCPRLG7MR6J4WL527RRZ6S55GDZQ7ZDIUB6EQTRX77ETVGFH6FFM2F4M";
const MOCK_UNSIGNED_XDR = "AAAA_UNSIGNED_XDR_BASE64==";

vi.mock("@/lib/soroban-tx", () => ({
  buildBuyFromTreasuryXdr: vi.fn().mockResolvedValue(MOCK_UNSIGNED_XDR),
  buildBuyFromPlayerXdr: vi.fn().mockResolvedValue(MOCK_UNSIGNED_XDR),
  buildImprovePropertyXdr: vi.fn().mockResolvedValue(MOCK_UNSIGNED_XDR),
  buildApproveMarketplaceXdr: vi.fn().mockResolvedValue(MOCK_UNSIGNED_XDR),
  buildListForSaleXdr: vi.fn().mockResolvedValue(MOCK_UNSIGNED_XDR),
  buildClaimIncomeXdr: vi.fn().mockResolvedValue(MOCK_UNSIGNED_XDR),
  submitSorobanTx: vi.fn().mockResolvedValue("mock-tx-hash"),
  waitForSorobanTx: vi.fn().mockResolvedValue("success"),
  fetchLandBalance: vi.fn().mockResolvedValue("0"),
  NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  TREASURY_ADDRESS: TEST_TREASURY_ADDRESS,
}));

import { TREASURY_ADDRESS } from "@/lib/soroban-tx";
import { useWalletStore } from "@/hooks/useGameWallet";

// Panel actions sign through useGameWallet's shared path, which uses the
// wallet store's address, so connected tests put the viewer in the store.
function connectWalletStore(address: string | null) {
  useWalletStore.setState({
    isConnected: address !== null,
    address,
    balance: null,
    error: null,
  });
}

// Bun shares module mocks across test files in one run, and
// CityMap.test.tsx mocks "../PropertyPanel" with a stub that renders only
// the property name. That mock leaks into this file, so importing the panel
// normally would test the stub instead of the real component. Load the real
// component through a query-suffixed specifier, which Bun treats as a
// separate module, the same way soroban-tx.test.ts loads
// "../soroban-tx?unmocked".
const UNMOCKED_PROPERTY_PANEL = "../PropertyPanel/index.tsx?unmocked";
const { PropertyPanel } = (await import(
  UNMOCKED_PROPERTY_PANEL
)) as typeof import("../PropertyPanel");

beforeEach(ensureSharedDom);

const baseProperty: GameProperty = {
  id: "550e8400-e29b-41d4-a716-446655440001",
  name: "Neo Tokyo Quadrant",
  description: "A high-yield residential sector inside Akkuea Land metaverse.",
  propertyType: "residential",
  location: {
    address: "Sector 4B",
    city: "New Tokyo",
    country: "Japan",
    coordinates: {
      latitude: 40.7128,
      longitude: -74.006,
    },
  },
  totalValue: "1500000",
  tokenAddress: "GCCVPYFOHY7ZB7557JKENAX62LUAPLMGIWNZJAFV2MITK6T32V37KEJU",
  totalShares: 10000,
  availableShares: 5000,
  pricePerShare: "150",
  images: ["https://images.unsplash.com/photo-1545324418-cc1a3fa10c00?w=800"],
  documents: [],
  verified: true,
  listedAt: "2026-05-27T00:00:00Z",
  owner: TREASURY_ADDRESS,
  buildingLevel: 0,
  improveCost: 100,
  earnedIncome: 0,
};

describe("PropertyPanel Tests", () => {
  beforeEach(() => {
    cleanup();
    mockSignTransaction.mockClear();
    connectWalletStore(null);
  });

  // State 1: not_connected
  it("renders state 1: not_connected wallet view correctly", () => {
    const onUpdate = mock(() => {});
    const onClose = mock(() => {});
    const onConnect = mock(() => {});

    const view = renderWithIntl(
      <PropertyPanel
        property={{ ...baseProperty, owner: TREASURY_ADDRESS }}
        onPropertyUpdate={onUpdate}
        viewerAddress={null}
        isConnected={false}
        onConnect={onConnect}
        onClose={onClose}
      />,
    );

    // Verify coordinates, name are visible
    expect(view.queryByText("Neo Tokyo Quadrant")).not.toBeNull();
    expect(view.queryByText("[40.7128, -74.0060]")).not.toBeNull();

    // Verify wallet required prompt and connect button are visible
    expect(view.queryByText("Stellar Wallet Required")).not.toBeNull();
    expect(
      view.queryByRole("button", { name: /Connect Wallet/i }),
    ).not.toBeNull();

    // Verify close action triggers onClose callback
    fireEvent.click(view.getAllByRole("button")[0]); // Close button is first icon button
    expect(onClose).toHaveBeenCalled();
  });

  // State 2: unowned (viewer connected, owner is the treasury)
  it("renders state 2: unowned (Treasury owned) tile and allows purchase", async () => {
    const onUpdate = mock(() => {});
    const viewerAddress =
      "GDVIEWER1234567890123456789012345678901234567890123456";
    connectWalletStore(viewerAddress);

    const view = renderWithIntl(
      <PropertyPanel
        property={{ ...baseProperty, owner: TREASURY_ADDRESS }}
        onPropertyUpdate={onUpdate}
        viewerAddress={viewerAddress}
        isConnected={true}
        onClose={() => {}}
      />,
    );

    // Verify treasury property badge
    expect(view.queryByText("Treasury Property")).not.toBeNull();

    // Verify Buy from Treasury button exists
    const buyButton = view.queryByRole("button", {
      name: /Buy from Treasury/i,
    });
    expect(buyButton).not.toBeNull();

    // Trigger purchase and verify signature call + optimistic UI update
    fireEvent.click(buyButton!);

    // Verify optimistic UI callback was triggered with the viewer as owner
    expect(onUpdate).toHaveBeenCalled();
    const updatedProp = (onUpdate.mock as any).calls[0][0] as GameProperty;
    expect(updatedProp.owner).toBe(viewerAddress);

    // Wait for the transaction to complete
    await waitFor(() => {
      expect(mockSignTransaction).toHaveBeenCalled();
    });
  });

  // State 3a: owned_by_viewer - Claiming Rent
  it("renders state 3: owned_by_viewer and allows claiming income", () => {
    const onUpdate = mock(() => {});
    const viewerAddress =
      "GCPRLG7MR6J4WL527RRZ6S55GDZQ7ZDIUB6EQTRX77ETVGFH6FFM2F4M";
    connectWalletStore(viewerAddress);
    const propertyOwned = {
      ...baseProperty,
      owner: viewerAddress,
      buildingLevel: 1 as BuildingLevel,
      earnedIncome: 450,
    };

    const view = renderWithIntl(
      <PropertyPanel
        property={propertyOwned}
        onPropertyUpdate={onUpdate}
        viewerAddress={viewerAddress}
        isConnected={true}
        onClose={() => {}}
      />,
    );

    // Verify "Owned by You" badge
    expect(view.queryByText("Owned by You")).not.toBeNull();

    // Verify development level bar highlighted step (Residential)
    expect(view.queryAllByText("Residential").length).toBeGreaterThan(0);

    // Verify earned rent displays
    expect(view.queryByText(/450 LAND/i)).not.toBeNull();

    // Verify claim button exists and triggers claim
    const claimButton = view.queryByRole("button", { name: /Claim/i });
    expect(claimButton).not.toBeNull();
    fireEvent.click(claimButton!);
    expect(onUpdate).toHaveBeenCalled();
    expect((onUpdate.mock as any).calls[0][0].earnedIncome).toBe(0);
  });

  // State 3b: owned_by_viewer - Improving building
  it("renders state 3: owned_by_viewer and allows improving the building", () => {
    const onUpdate = mock(() => {});
    const viewerAddress =
      "GCPRLG7MR6J4WL527RRZ6S55GDZQ7ZDIUB6EQTRX77ETVGFH6FFM2F4M";
    connectWalletStore(viewerAddress);
    const propertyOwned = {
      ...baseProperty,
      owner: viewerAddress,
      buildingLevel: 1 as BuildingLevel,
      earnedIncome: 0,
    };

    const view = renderWithIntl(
      <PropertyPanel
        property={propertyOwned}
        onPropertyUpdate={onUpdate}
        viewerAddress={viewerAddress}
        isConnected={true}
        onClose={() => {}}
      />,
    );

    // Verify improve button works and increments building level
    const improveButton = view.queryByRole("button", { name: /Improve/i });
    expect(improveButton).not.toBeNull();
    fireEvent.click(improveButton!);
    expect(onUpdate).toHaveBeenCalled();
    expect((onUpdate.mock as any).calls[0][0].buildingLevel).toBe(2);
  });

  // State 4: listed_by_other (viewer connected, owner is another address)
  it("renders state 4: listed_by_other and allows purchase", async () => {
    const onUpdate = mock(() => {});
    const viewerAddress =
      "GDVIEWER1234567890123456789012345678901234567890123456";
    connectWalletStore(viewerAddress);
    const otherAddress =
      "GDOTHER12345678901234567890123456789012345678901234567";
    const propertyListed = {
      ...baseProperty,
      owner: otherAddress,
      pricePerShare: "200",
    };

    const view = renderWithIntl(
      <PropertyPanel
        property={propertyListed}
        onPropertyUpdate={onUpdate}
        viewerAddress={viewerAddress}
        isConnected={true}
        onClose={() => {}}
      />,
    );

    // Verify "Listed for Sale" badge
    expect(view.queryByText("Listed for Sale")).not.toBeNull();

    // Verify Buy button and asking price
    expect(view.queryByText(/200 LAND/i)).not.toBeNull();
    const buyButton = view.queryByRole("button", { name: /Buy Land Tile/i });
    expect(buyButton).not.toBeNull();

    // Trigger purchase and verify signature
    fireEvent.click(buyButton!);
    expect(onUpdate).toHaveBeenCalled();
    expect((onUpdate.mock as any).calls[0][0].owner).toBe(viewerAddress);

    await waitFor(() => {
      expect(mockSignTransaction).toHaveBeenCalled();
    });
  });

  it("renders in Spanish", () => {
    const view = renderWithIntl(
      <PropertyPanel
        property={{ ...baseProperty, owner: TREASURY_ADDRESS }}
        onPropertyUpdate={mock(() => {})}
        viewerAddress={null}
        isConnected={false}
        onConnect={mock(() => {})}
        onClose={mock(() => {})}
      />,
      { locale: "es" },
    );

    expect(view.queryByText("Detalles del Terreno")).not.toBeNull();
    expect(view.queryByText("Se Requiere Billetera Stellar")).not.toBeNull();
    expect(
      view.queryByRole("button", { name: /Conectar Billetera/i }),
    ).not.toBeNull();
  });

  it("has no axe violations", async () => {
    const viewerAddress =
      "GCPRLG7MR6J4WL527RRZ6S55GDZQ7ZDIUB6EQTRX77ETVGFH6FFM2F4M";
    connectWalletStore(viewerAddress);
    const view = renderWithIntl(
      <PropertyPanel
        property={{
          ...baseProperty,
          owner: viewerAddress,
          buildingLevel: 1 as BuildingLevel,
          earnedIncome: 450,
        }}
        onPropertyUpdate={mock(() => {})}
        viewerAddress={viewerAddress}
        isConnected={true}
        onClose={mock(() => {})}
      />,
    );

    const results = await axe.run(view.container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });

    expect(results.violations).toEqual([]);
  });

  describe("focus management", () => {
    it("moves focus into the panel when it opens, and closes on Escape", () => {
      const onClose = mock(() => {});
      const trigger = document.createElement("button");
      trigger.textContent = "open panel";
      document.body.appendChild(trigger);
      trigger.focus();
      expect(document.activeElement).toBe(trigger);

      const view = renderWithIntl(
        <PropertyPanel
          property={{ ...baseProperty, owner: TREASURY_ADDRESS }}
          onPropertyUpdate={mock(() => {})}
          viewerAddress={null}
          isConnected={false}
          onConnect={mock(() => {})}
          onClose={onClose}
        />,
      );

      const dialog = view.getByRole("dialog");
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(document.activeElement).toBe(dialog);

      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);

      trigger.remove();
    });
  });
});
