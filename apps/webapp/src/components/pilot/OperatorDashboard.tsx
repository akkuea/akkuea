"use client";

import { useTranslations } from "next-intl";
import {
  ErrorBoundary,
  SectionErrorFallback,
  SkeletonText,
} from "@/components/ui";
import {
  usePayoutPaused,
  usePilotCycles,
  usePilotAllyAddress,
} from "@/hooks/usePilotContract";
import { useWallet } from "@/components/auth/hooks";
import { CycleStatusTimeline } from "./CycleStatusTimeline";
import { EvidenceReviewQueue } from "./EvidenceReviewQueue";
import { RecordEvidenceCosignPanel } from "./RecordEvidenceCosignPanel";
import { ExitCosignPanel } from "./ExitCosignPanel";

/**
 * The operator's view: what still needs a decision, and the record it produces.
 */
export function OperatorDashboard() {
  const t = useTranslations("Pilot");
  const {
    cycles,
    timeline,
    isLoading,
    error,
    lastUpdatedAt,
    connectionStatus,
    refetch,
  } = usePilotCycles();
  const { isPaused } = usePayoutPaused();
  const { address, signTransaction } = useWallet();

  const {
    allyAddress,
    isLoading: isAllyLoading,
    error: allyError,
    refetch: refetchAlly,
  } = usePilotAllyAddress(Boolean(address));

  return (
    <div className="space-y-6">
      <ErrorBoundary fallback={<SectionErrorFallback onReset={refetch} />}>
        <EvidenceReviewQueue
          cycles={cycles}
          isLoading={isLoading}
          error={error}
          lastUpdatedAt={lastUpdatedAt}
          connectionStatus={connectionStatus}
          isPaused={isPaused}
          onRefresh={refetch}
        />
      </ErrorBoundary>

      {address && isAllyLoading && <SkeletonText />}
      {address && allyError && (
        <SectionErrorFallback
          message={t("cosign.allyNotConfigured")}
          onReset={refetchAlly}
        />
      )}
      {address && allyAddress && (
        <ErrorBoundary fallback={<SectionErrorFallback onReset={refetch} />}>
          <RecordEvidenceCosignPanel
            key={allyAddress}
            operatorAddress={address}
            allyAddress={allyAddress}
            signTransaction={signTransaction}
            onRecorded={refetch}
          />
        </ErrorBoundary>
      )}

      <ErrorBoundary fallback={<SectionErrorFallback onReset={refetch} />}>
        <CycleStatusTimeline
          timeline={timeline}
          isLoading={isLoading}
          error={error}
          lastUpdatedAt={lastUpdatedAt}
          connectionStatus={connectionStatus}
          onRefresh={refetch}
        />
      </ErrorBoundary>

      {address && allyAddress && (
        <ErrorBoundary fallback={<SectionErrorFallback onReset={refetch} />}>
          <ExitCosignPanel
            key={allyAddress}
            operatorAddress={address}
            allyAddress={allyAddress}
            signTransaction={signTransaction}
          />
        </ErrorBoundary>
      )}
    </div>
  );
}
