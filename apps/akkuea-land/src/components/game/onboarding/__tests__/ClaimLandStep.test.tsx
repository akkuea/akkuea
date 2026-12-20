/**
 * ClaimLandStep - unit tests
 *
 * Verifies the onboarding "Claim your starter LAND" step builds a real
 * GameLandToken.faucet XDR for the connected wallet address and signs it
 * through useGameWallet, instead of the old code path that handed a literal
 * "placeholder-faucet-xdr" string straight to a stubbed signAndSubmitTx.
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
const MOCK_UNSIGNED_XDR = "AAAA_UNSIGNED_XDR_BASE64==";

const mockBuildFaucetClaimXdr =
  // @ts-expect-error Bun provides vi.hoisted at runtime but its bun:test types omit it.
  vi.hoisted(() => vi.fn().mockResolvedValue("AAAA_UNSIGNED_XDR_BASE64=="));
vi.mock("@/lib/soroban-tx", () => ({
  buildFaucetClaimXdr: mockBuildFaucetClaimXdr,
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

import { ClaimLandStep } from "../ClaimLandStep";
import { TxNotConfirmedError } from "@/lib/tx-confirmation";

beforeEach(ensureSharedDom);

beforeEach(() => {
  cleanup();
  mockBuildFaucetClaimXdr.mockClear();
  mockBuildFaucetClaimXdr.mockResolvedValue(MOCK_UNSIGNED_XDR);
  mockSignAndSubmitTx.mockClear();
  mockSignAndSubmitTx.mockResolvedValue(undefined);
  mockUseGameWallet.mockReturnValue({
    address: CONNECTED_ADDRESS,
    signAndSubmitTx: mockSignAndSubmitTx,
  });
});

describe("ClaimLandStep", () => {
  it("builds a real faucet XDR for the connected address and signs it", async () => {
    const onNext = () => {};
    const onSkip = () => {};

    const view = renderWithIntl(
      <ClaimLandStep onNext={onNext} onSkip={onSkip} />,
    );

    fireEvent.click(view.getByRole("button", { name: /Claim 1,000 LAND/i }));

    await waitFor(() => {
      expect(mockBuildFaucetClaimXdr).toHaveBeenCalledWith(CONNECTED_ADDRESS);
    });
    expect(mockSignAndSubmitTx).toHaveBeenCalledWith(MOCK_UNSIGNED_XDR);

    await waitFor(() => {
      expect(
        view.queryByText("Transaction successfully recorded on-chain"),
      ).not.toBeNull();
    });
  });

  it("does not call the faucet builder with a hardcoded placeholder string", async () => {
    const view = renderWithIntl(
      <ClaimLandStep onNext={() => {}} onSkip={() => {}} />,
    );

    fireEvent.click(view.getByRole("button", { name: /Claim 1,000 LAND/i }));

    await waitFor(() => {
      expect(mockBuildFaucetClaimXdr).toHaveBeenCalled();
    });

    expect(mockSignAndSubmitTx).not.toHaveBeenCalledWith(
      "placeholder-faucet-xdr",
    );
  });

  it("shows the error state when the transaction fails", async () => {
    mockSignAndSubmitTx.mockRejectedValueOnce(new Error("User rejected"));

    const view = renderWithIntl(
      <ClaimLandStep onNext={() => {}} onSkip={() => {}} />,
    );

    fireEvent.click(view.getByRole("button", { name: /Claim 1,000 LAND/i }));

    await waitFor(() => {
      expect(view.queryByText("Claim failed. Try again.")).not.toBeNull();
    });
  });

  it("stays on the step when the transaction is not confirmed", async () => {
    mockSignAndSubmitTx.mockRejectedValueOnce(new TxNotConfirmedError("hash"));
    const onNext = vi.fn();

    const view = renderWithIntl(
      <ClaimLandStep onNext={onNext} onSkip={() => {}} />,
    );

    fireEvent.click(view.getByRole("button", { name: /Claim 1,000 LAND/i }));

    await waitFor(() => {
      expect(view.queryByText("Claim failed. Try again.")).not.toBeNull();
    });
    expect(
      view.queryByText("Transaction successfully recorded on-chain"),
    ).toBeNull();
    expect(onNext).not.toHaveBeenCalled();
  });

  it("does not attempt to claim when no wallet address is connected", async () => {
    mockUseGameWallet.mockReturnValue({
      address: null,
      signAndSubmitTx: mockSignAndSubmitTx,
    });

    const view = renderWithIntl(
      <ClaimLandStep onNext={() => {}} onSkip={() => {}} />,
    );

    fireEvent.click(view.getByRole("button", { name: /Claim 1,000 LAND/i }));

    expect(mockBuildFaucetClaimXdr).not.toHaveBeenCalled();
    expect(mockSignAndSubmitTx).not.toHaveBeenCalled();
  });

  it("renders in Spanish", () => {
    const view = renderWithIntl(
      <ClaimLandStep onNext={() => {}} onSkip={() => {}} />,
      { locale: "es" },
    );

    expect(
      view.getByRole("button", { name: /Reclamar 1,000 LAND/i }),
    ).not.toBeNull();
  });

  it("has no axe violations", async () => {
    const view = renderWithIntl(
      <ClaimLandStep onNext={() => {}} onSkip={() => {}} />,
    );

    const results = await axe.run(view.container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });

    expect(results.violations).toEqual([]);
  });
});
