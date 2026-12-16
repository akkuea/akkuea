import "@/test/setup-dom";
import { afterAll, afterEach, describe, expect, it, mock } from "bun:test";

const RealCosign = await import("@/services/pilot/cosign");

const OPERATOR = "GBZXN7PIRZGNMHGA728RGRFZAPPWN9G8LYHQ7R8BA53G5Z8K9M8N7O6P";
const ALLY = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGBDQCQZVQQ6BRVV12BKHA";
const PREPARED_DIST_PAYLOAD = "prepared-distribution-payload";
const PREPARED_EXIT_PAYLOAD = "prepared-exit-payload";

type FinalizeArgs = {
  payloadJson: string;
  expectedPayloadJson: string;
  operatorAddress: string;
  signTransaction: (xdr: string, networkPassphrase: string) => Promise<string>;
};

let mockFinalizeDistribution = mock<
  (args: FinalizeArgs) => Promise<{ hash: string }>
>(async () => {
  throw new RealCosign.CosignError(
    "The returned payload does not match the request you prepared. Refusing to sign; ask the ally to co-sign the original payload again.",
    "payload_mismatch",
  );
});

let mockFinalizeExit = mock<(args: FinalizeArgs) => Promise<{ hash: string }>>(
  async () => {
    throw new RealCosign.CosignError(
      "The returned payload does not match the request you prepared. Refusing to sign; ask the ally to co-sign the original payload again.",
      "payload_mismatch",
    );
  },
);

mock.module("@/services/pilot/cosign", () => ({
  ...RealCosign,
  prepareExecuteDistribution: async () => ({
    payloadJson: PREPARED_DIST_PAYLOAD,
    expiresAtLedger: 1_017_280,
  }),
  summarizeExecuteDistribution: () => ({
    contractId: "CPAYOUT1234567890",
    cycleId: "2026-08",
    operator: OPERATOR,
    ally: ALLY,
    minEurcPerUsdc: BigInt(9_108_000),
    distributedTotal: BigInt(1_000_0000000),
    eurcDistributedTotal: BigInt(0),
    holderAmount: BigInt(950_0000000),
    holderCount: 3,
    platformFee: BigInt(50_0000000),
    stillNeedsSignatureFrom: [ALLY],
    readyToFinalize: false,
  }),
  finalizeAndSubmitExecuteDistribution: (
    args: Parameters<typeof mockFinalizeDistribution>[0],
  ) => mockFinalizeDistribution(args),
  prepareExit: async () => ({
    payloadJson: PREPARED_EXIT_PAYLOAD,
    expiresAtLedger: 1_017_280,
  }),
  summarizeExit: () => ({
    contractId: "CPAYOUT1234567890",
    operator: OPERATOR,
    ally: ALLY,
    reason: "Pilot concluded",
    stillNeedsSignatureFrom: [ALLY],
    readyToFinalize: false,
  }),
  finalizeAndSubmitExit: (args: Parameters<typeof mockFinalizeExit>[0]) =>
    mockFinalizeExit(args),
}));

const { cleanup, fireEvent, waitFor, within } =
  await import("@testing-library/react");
const { renderWithIntl: render } = await import("@/test/renderWithIntl");
const { DistributionCosignPanel } = await import("../DistributionCosignPanel");
const { ExitCosignPanel } = await import("../ExitCosignPanel");

afterEach(() => {
  cleanup();
});

afterAll(() => {
  mock.module("@/services/pilot/cosign", () => RealCosign);
});

describe("DistributionCosignPanel", () => {
  it("passes the prepared payload when finalizing, renders the mismatch error, and never calls signTransaction", async () => {
    const signTransaction = mock(async (xdr: string) => xdr);
    const onDistributed = mock(() => {});
    mockFinalizeDistribution = mock(async () => {
      throw new RealCosign.CosignError(
        "The returned payload does not match the request you prepared. Refusing to sign; ask the ally to co-sign the original payload again.",
        "payload_mismatch",
      );
    });

    const view = render(
      <DistributionCosignPanel
        operatorAddress={OPERATOR}
        allyAddress={ALLY}
        cycleId="2026-08"
        totalDistributableUsdc={BigInt(1_000_0000000)}
        signTransaction={signTransaction}
        onDistributed={onDistributed}
      />,
    );
    const scope = within(view.container);

    fireEvent.click(scope.getByRole("button", { name: /prepare/i }));

    await waitFor(() => {
      expect(scope.queryByText("2026-08")).not.toBeNull();
    });

    const textareas = view.container.querySelectorAll("textarea");
    const responseTextarea = textareas[1] as HTMLTextAreaElement;
    fireEvent.change(responseTextarea, {
      target: { value: "tampered-ally-response" },
    });

    const checkButton = scope.getByRole("button", {
      name: /check response/i,
    });
    fireEvent.click(checkButton);

    await waitFor(() => {
      const alert = scope.queryByRole("alert");
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain(
        "The returned payload does not match the request you prepared",
      );
    });

    expect(mockFinalizeDistribution).toHaveBeenCalledTimes(1);
    expect(mockFinalizeDistribution.mock.calls[0]?.[0]).toMatchObject({
      payloadJson: "tampered-ally-response",
      expectedPayloadJson: PREPARED_DIST_PAYLOAD,
      operatorAddress: OPERATOR,
    });
    expect(signTransaction).not.toHaveBeenCalled();
    expect(onDistributed).not.toHaveBeenCalled();
    // Prepared summary remains on screen rather than transitioning to done.
    expect(scope.queryByText("2026-08")).not.toBeNull();
  });

  it("shows an error instead of the done state when the network returns no transaction hash", async () => {
    const signTransaction = mock(async (xdr: string) => xdr);
    const onDistributed = mock(() => {});
    mockFinalizeDistribution = mock(async () => {
      throw new Error(
        "The transaction was signed but the network returned no transaction hash, so it cannot be confirmed as submitted. Check the explorer before trying again.",
      );
    });

    const view = render(
      <DistributionCosignPanel
        operatorAddress={OPERATOR}
        allyAddress={ALLY}
        cycleId="2026-08"
        totalDistributableUsdc={BigInt(1_000_0000000)}
        signTransaction={signTransaction}
        onDistributed={onDistributed}
      />,
    );
    const scope = within(view.container);

    fireEvent.click(scope.getByRole("button", { name: /prepare/i }));

    await waitFor(() => {
      expect(scope.queryByText("2026-08")).not.toBeNull();
    });

    const textareas = view.container.querySelectorAll("textarea");
    fireEvent.change(textareas[1] as HTMLTextAreaElement, {
      target: { value: "signed-ally-response" },
    });

    fireEvent.click(scope.getByRole("button", { name: /check response/i }));

    await waitFor(() => {
      const alert = scope.queryByRole("alert");
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("returned no transaction hash");
    });

    expect(onDistributed).not.toHaveBeenCalled();
    expect(scope.queryByText("2026-08")).not.toBeNull();
  });
});

describe("ExitCosignPanel", () => {
  it("passes the prepared payload when finalizing, renders the mismatch error, and never calls signTransaction", async () => {
    const signTransaction = mock(async (xdr: string) => xdr);
    const onExited = mock(() => {});
    mockFinalizeExit = mock(async () => {
      throw new RealCosign.CosignError(
        "The returned payload does not match the request you prepared. Refusing to sign; ask the ally to co-sign the original payload again.",
        "payload_mismatch",
      );
    });

    const view = render(
      <ExitCosignPanel
        operatorAddress={OPERATOR}
        allyAddress={ALLY}
        signTransaction={signTransaction}
        onExited={onExited}
      />,
    );
    const scope = within(view.container);

    const reasonInput = view.container.querySelector(
      "textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(reasonInput, { target: { value: "Pilot concluded" } });

    fireEvent.click(scope.getByRole("button", { name: /end this pilot/i }));
    fireEvent.click(
      scope.getByRole("button", { name: /yes, end it permanently/i }),
    );

    await waitFor(() => {
      expect(scope.queryByText("Pilot concluded")).not.toBeNull();
    });

    const textareas = view.container.querySelectorAll("textarea");
    fireEvent.change(textareas[1] as HTMLTextAreaElement, {
      target: { value: "tampered-exit-response" },
    });

    fireEvent.click(scope.getByRole("button", { name: /check response/i }));

    await waitFor(() => {
      const alert = scope.queryByRole("alert");
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain(
        "The returned payload does not match the request you prepared",
      );
    });

    expect(mockFinalizeExit).toHaveBeenCalledTimes(1);
    expect(mockFinalizeExit.mock.calls[0]?.[0]).toMatchObject({
      payloadJson: "tampered-exit-response",
      expectedPayloadJson: PREPARED_EXIT_PAYLOAD,
      operatorAddress: OPERATOR,
    });
    expect(signTransaction).not.toHaveBeenCalled();
    expect(onExited).not.toHaveBeenCalled();
  });
});
