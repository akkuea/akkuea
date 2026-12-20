/**
 * ClaimPropertyStep - unit tests
 *
 * Verifies the onboarding "Claim your first property" step builds a real
 * PropertyNft.transfer (treasury → viewer) XDR for the selected starter tile
 * and the connected wallet address, instead of the old code path that handed
 * a literal "placeholder-starter-claim-xdr" string straight to a stubbed
 * signAndSubmitTx.
 */

// All land tests share one JSDOM realm (see src/test/setupJsdom.ts).
// axe-core captures window/document when it is first imported, so renders
// and axe.run calls must use the same realm or axe rejects the container.
import { ensureSharedDom } from "@/test/setupJsdom";

import { beforeEach, describe, expect, it, mock, vi } from "bun:test";
import React from "react";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { renderWithIntl } from "@/test/renderWithIntl";

mock.module("framer-motion", () => {
  const passthrough = new Proxy(
    {},
    {
      get:
        (_target, tagName: string) =>
        ({ children, ...props }: any) =>
          React.createElement(tagName, props, children),
    },
  );
  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    motion: passthrough,
  };
});

const CONNECTED_ADDRESS =
  "GDVIEWER1234567890123456789012345678901234567890123456";
const TEST_TREASURY_ADDRESS =
  "GCPRLG7MR6J4WL527RRZ6S55GDZQ7ZDIUB6EQTRX77ETVGFH6FFM2F4M";
const MOCK_UNSIGNED_XDR = "AAAA_UNSIGNED_XDR_BASE64==";

const mockBuildBuyFromTreasuryXdr =
  // @ts-expect-error Bun provides vi.hoisted at runtime but its bun:test types omit it.
  vi.hoisted(() => vi.fn().mockResolvedValue("AAAA_UNSIGNED_XDR_BASE64=="));
vi.mock("@/lib/soroban-tx", () => ({
  buildBuyFromTreasuryXdr: mockBuildBuyFromTreasuryXdr,
  TREASURY_ADDRESS: TEST_TREASURY_ADDRESS,
}));

const { mockSignAndSubmitTx, mockUseGameWallet } =
  // @ts-expect-error Bun provides vi.hoisted at runtime but its bun:test types omit it.
  vi.hoisted(() => {
    const signAndSubmitTx = vi.fn().mockResolvedValue(undefined);
    return {
      mockSignAndSubmitTx: signAndSubmitTx,
      mockUseGameWallet: vi.fn(
        (): {
          address: string | null;
          signAndSubmitTx: typeof signAndSubmitTx;
        } => ({
          address: CONNECTED_ADDRESS,
          signAndSubmitTx,
        }),
      ),
    };
  });
vi.mock("@/hooks/useGameWallet", () => ({
  useGameWallet: mockUseGameWallet,
}));

import { ClaimPropertyStep } from "../ClaimPropertyStep";
import { TxNotConfirmedError } from "@/lib/tx-confirmation";

beforeEach(ensureSharedDom);

beforeEach(() => {
  cleanup();
  mockBuildBuyFromTreasuryXdr.mockClear();
  mockBuildBuyFromTreasuryXdr.mockResolvedValue(MOCK_UNSIGNED_XDR);
  mockSignAndSubmitTx.mockClear();
  mockSignAndSubmitTx.mockResolvedValue(undefined);
  mockUseGameWallet.mockReturnValue({
    address: CONNECTED_ADDRESS,
    signAndSubmitTx: mockSignAndSubmitTx,
  });
});

/** Selects the first tile marked claimable ("(i * 7 + 3) % 2 === 0"). */
function selectFirstClaimableTile(
  view: ReturnType<typeof renderWithIntl>,
): HTMLElement {
  const buttons = view.container.querySelectorAll("button[type='button']");
  const enabled = Array.from(buttons).find(
    (btn) => !(btn as HTMLButtonElement).disabled,
  ) as HTMLElement | undefined;
  if (!enabled) throw new Error("No claimable starter tile found in grid");
  return enabled;
}

describe("ClaimPropertyStep", () => {
  it("builds a real treasury-transfer XDR for the selected tile and signs it", async () => {
    const view = renderWithIntl(
      <ClaimPropertyStep onComplete={() => {}} onSkip={() => {}} />,
    );

    fireEvent.click(selectFirstClaimableTile(view));
    fireEvent.click(view.getByRole("button", { name: /Claim Free Property/i }));

    await waitFor(() => {
      expect(mockBuildBuyFromTreasuryXdr).toHaveBeenCalled();
    });

    const [buyer, propertyId, treasury] =
      mockBuildBuyFromTreasuryXdr.mock.calls[0];
    expect(buyer).toBe(CONNECTED_ADDRESS);
    expect(treasury).toBe(TEST_TREASURY_ADDRESS);
    expect(typeof propertyId).toBe("string");

    expect(mockSignAndSubmitTx).toHaveBeenCalledWith(MOCK_UNSIGNED_XDR);
  });

  it("does not sign a hardcoded placeholder string", async () => {
    const view = renderWithIntl(
      <ClaimPropertyStep onComplete={() => {}} onSkip={() => {}} />,
    );

    fireEvent.click(selectFirstClaimableTile(view));
    fireEvent.click(view.getByRole("button", { name: /Claim Free Property/i }));

    await waitFor(() => {
      expect(mockSignAndSubmitTx).toHaveBeenCalled();
    });

    expect(mockSignAndSubmitTx).not.toHaveBeenCalledWith(
      "placeholder-starter-claim-xdr",
    );
  });

  it("stays on the step when the transaction is not confirmed", async () => {
    mockSignAndSubmitTx.mockRejectedValueOnce(new TxNotConfirmedError("hash"));
    const onComplete = vi.fn();

    const view = renderWithIntl(
      <ClaimPropertyStep onComplete={onComplete} onSkip={() => {}} />,
    );

    fireEvent.click(selectFirstClaimableTile(view));
    fireEvent.click(view.getByRole("button", { name: /Claim Free Property/i }));

    await waitFor(() => {
      expect(mockSignAndSubmitTx).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(
        view.getByRole("button", { name: /Claim Free Property/i }),
      ).not.toBeNull();
    });
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("does not attempt to claim when no wallet address is connected", () => {
    mockUseGameWallet.mockReturnValue({
      address: null,
      signAndSubmitTx: mockSignAndSubmitTx,
    });

    const view = renderWithIntl(
      <ClaimPropertyStep onComplete={() => {}} onSkip={() => {}} />,
    );

    fireEvent.click(selectFirstClaimableTile(view));
    fireEvent.click(view.getByRole("button", { name: /Claim Free Property/i }));

    expect(mockBuildBuyFromTreasuryXdr).not.toHaveBeenCalled();
    expect(mockSignAndSubmitTx).not.toHaveBeenCalled();
  });

  it("renders in Spanish", () => {
    const view = renderWithIntl(
      <ClaimPropertyStep onComplete={() => {}} onSkip={() => {}} />,
      { locale: "es" },
    );

    expect(
      view.getByRole("button", { name: /Reclamar Propiedad Gratis/i }),
    ).not.toBeNull();
  });

  it("has no axe violations", async () => {
    const view = renderWithIntl(
      <ClaimPropertyStep onComplete={() => {}} onSkip={() => {}} />,
    );

    const results = await axe.run(view.container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });

    expect(results.violations).toEqual([]);
  });
});
