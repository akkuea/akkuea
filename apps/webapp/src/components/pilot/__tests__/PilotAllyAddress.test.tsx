import "@/test/setup-dom";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from "bun:test";
import { cleanup, fireEvent, within } from "@testing-library/react";
import { renderWithIntl as render } from "@/test/renderWithIntl";
import { paidOnTimeCycle } from "../fixtures";
import type { OperatorWallet } from "../EvidenceReviewQueue";

const RealHooks = await import("@/hooks/usePilotContract");
const RealWallet = await import("@/components/auth/hooks");
const RealRecordPanel = await import("../RecordEvidenceCosignPanel");
const RealExitPanel = await import("../ExitCosignPanel");
const RealDistributionPanel = await import("../DistributionCosignPanel");

const refetchAlly = mock(() => {});
let allyState: ReturnType<typeof RealHooks.usePilotAllyAddress>;
const wallet: OperatorWallet = {
  address: "GOPERATOR",
  isConnected: true,
  connect: () => {},
  signTransaction: async (xdr) => xdr,
};

mock.module("@/hooks/usePilotContract", () => ({
  ...RealHooks,
  usePilotAllyAddress: () => allyState,
  usePilotCycles: () => ({
    cycles: [],
    timeline: {
      entries: [],
      escalated: false,
      consecutiveMissed: 0,
      totalDistributed: BigInt(0),
    },
    isLoading: false,
    error: null,
    lastUpdatedAt: null,
    connectionStatus: "connected",
    refetch: () => {},
  }),
  usePayoutPaused: () => ({ isPaused: false }),
}));
mock.module("@/components/auth/hooks", () => ({
  ...RealWallet,
  useWallet: () => wallet,
}));
mock.module("@/components/pilot/RecordEvidenceCosignPanel", () => ({
  RecordEvidenceCosignPanel: ({ allyAddress }: { allyAddress: string }) => (
    <div data-testid="record-ally">{allyAddress}</div>
  ),
}));
mock.module("@/components/pilot/ExitCosignPanel", () => ({
  ExitCosignPanel: ({ allyAddress }: { allyAddress: string }) => (
    <div data-testid="exit-ally">{allyAddress}</div>
  ),
}));
mock.module("@/components/pilot/DistributionCosignPanel", () => ({
  DistributionCosignPanel: ({ allyAddress }: { allyAddress: string }) => (
    <div data-testid="distribution-ally">{allyAddress}</div>
  ),
}));

const dashboardSpecifier: string = "../OperatorDashboard.tsx?ally-read-test";
const { OperatorDashboard }: typeof import("../OperatorDashboard") =
  await import(dashboardSpecifier);
const queueSpecifier: string = "../EvidenceReviewQueue.tsx?ally-read-test";
const { EvidenceReviewQueueView }: typeof import("../EvidenceReviewQueue") =
  await import(queueSpecifier);

beforeEach(() => {
  refetchAlly.mockClear();
  allyState = {
    allyAddress: null,
    isLoading: true,
    error: null,
    refetch: refetchAlly,
  };
});
afterEach(cleanup);
afterAll(() => {
  mock.module("@/hooks/usePilotContract", () => RealHooks);
  mock.module("@/components/auth/hooks", () => RealWallet);
  mock.module(
    "@/components/pilot/RecordEvidenceCosignPanel",
    () => RealRecordPanel,
  );
  mock.module("@/components/pilot/ExitCosignPanel", () => RealExitPanel);
  mock.module(
    "@/components/pilot/DistributionCosignPanel",
    () => RealDistributionPanel,
  );
});

const views = [
  {
    name: "OperatorDashboard",
    component: () => <OperatorDashboard />,
    panels: ["record-ally", "exit-ally"],
  },
  {
    name: "EvidenceReviewQueue",
    component: () => (
      <EvidenceReviewQueueView
        wallet={wallet}
        cycles={[
          {
            ...paidOnTimeCycle,
            distribution: undefined,
            evidenceLink: undefined,
          },
        ]}
        isLoading={false}
        error={null}
        lastUpdatedAt={null}
        connectionStatus="connected"
        onRefresh={() => {}}
      />
    ),
    panels: ["distribution-ally"],
  },
];

for (const view of views) {
  describe(`${view.name} ally configuration`, () => {
    it("shows loading and waits before rendering signing panels", () => {
      const rendered = render(view.component());
      const scope = within(rendered.container);
      expect(scope.queryByLabelText(/loading text/i)).not.toBeNull();
      for (const panel of view.panels)
        expect(scope.queryByTestId(panel)).toBeNull();
    });

    it("passes the resolved ally to every signing panel", () => {
      allyState = { ...allyState, allyAddress: "GCHAINALLY", isLoading: false };
      const rendered = render(view.component());
      const scope = within(rendered.container);
      for (const panel of view.panels) {
        expect(scope.getByTestId(panel).textContent).toBe("GCHAINALLY");
      }
      expect(scope.queryByLabelText(/loading text/i)).toBeNull();
    });

    it("shows a retryable error and withholds signing panels", () => {
      allyState = {
        ...allyState,
        isLoading: false,
        error: "Configuration unavailable",
      };
      const rendered = render(view.component());
      const scope = within(rendered.container);
      expect(scope.queryByText(/ally address is unavailable/i)).not.toBeNull();
      for (const panel of view.panels)
        expect(scope.queryByTestId(panel)).toBeNull();
      fireEvent.click(scope.getByRole("button", { name: /retry/i }));
      expect(refetchAlly).toHaveBeenCalledTimes(1);
    });
  });
}
