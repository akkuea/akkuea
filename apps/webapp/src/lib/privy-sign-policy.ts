import { Address, Transaction, scValToNative } from "@stellar/stellar-sdk";
import { CONTRACT_IDS } from "@akkuea/shared";
import { pilotContractIds, resolvePilotNetwork } from "@/services/pilot/config";

/**
 * How far into the future a transaction's maxTime may be. Five minutes gives
 * the user enough time to review and confirm on the client side while
 * preventing a captured signature from remaining valid indefinitely.
 *
 * Documented here so the client confirmation step can show the same limit.
 */
export const MAX_TIME_FUTURE_SECONDS = 5 * 60;

/** Stable error code for policy rejections, returned with HTTP 400. */
export const SIGNING_POLICY_REJECTED = "SIGNING_POLICY_REJECTED";

export interface SigningPolicyRejection {
  ok: false;
  code: typeof SIGNING_POLICY_REJECTED;
  /** Human-readable reason, logged server-side. Never the raw XDR. */
  reason: string;
}

export interface SigningPolicyAllowed {
  ok: true;
  /** The contract address being invoked. */
  contractId: string;
  /** Human-readable contract label for the confirmation screen. */
  contractLabel: string;
  /** The contract function being invoked. */
  functionName: string;
  /** Decoded invocation arguments, same shape on server and client. */
  args: Record<string, unknown>;
}

export type SigningPolicyResult = SigningPolicyRejection | SigningPolicyAllowed;

// ---------------------------------------------------------------------------
// Allowlist: derived from configuration, never from the request.
// Each entry maps a contract address to the function names the app is
// allowed to sign through the Privy embedded-wallet route, plus a human
// label for the confirmation screen.
// ---------------------------------------------------------------------------

type ContractEntry = {
  functions: string[];
  label: string;
};

const REAL_ESTATE_FUNCTIONS = ["purchase_shares"];
const DEFI_LENDING_FUNCTIONS = ["deposit", "withdraw", "borrow", "repay"];
const PILOT_PAYOUT_SPLIT_FUNCTIONS = [
  "execute_distribution",
  "record_evidence",
  "exit",
];

function buildAllowlist(): Map<string, ContractEntry> {
  const network = resolvePilotNetwork();
  const ids = pilotContractIds();
  const allowlist = new Map<string, ContractEntry>();

  const add = (id: string | undefined, functions: string[], label: string) => {
    if (id) allowlist.set(id, { functions, label });
  };

  // pilotContractIds() already applies NEXT_PUBLIC_PILOT_*_CONTRACT_ID env
  // overrides, falling back to the committed deployment artifacts.
  add(
    CONTRACT_IDS.REAL_ESTATE_TOKEN[network],
    REAL_ESTATE_FUNCTIONS,
    "Real Estate Token",
  );
  add(
    CONTRACT_IDS.DEFI_LENDING[network],
    DEFI_LENDING_FUNCTIONS,
    "DeFi Lending",
  );
  add(ids.payoutSplit, PILOT_PAYOUT_SPLIT_FUNCTIONS, "Pilot Payout Split");

  return allowlist;
}

const ALLOWLIST = buildAllowlist();

/**
 * Validates a transaction against the Privy signing policy before it is sent
 * to Privy for signing.
 *
 * Rejects anything that is not a single invokeContract call to an allowed
 * contract/function with a short maxTime. Returns a decoded summary when
 * allowed so the client can render the same confirmation the server checks.
 *
 * @throws nothing; returns a rejection result instead.
 */
export function validateSigningPolicy(tx: Transaction): SigningPolicyResult {
  // 1. Exactly one operation.
  if (tx.operations.length !== 1) {
    return reject(
      "Transaction must contain exactly one operation. Multi-operation transactions are not supported.",
    );
  }

  const op = tx.operations[0];

  // 3. Must be a single invokeHostFunction of type invokeContract.
  if (op.type !== "invokeHostFunction") {
    return reject(
      `Only contract invocations are allowed. "${op.type}" operations are not supported.`,
    );
  }

  if (op.func.type !== "hostFunctionTypeInvokeContract") {
    return reject(
      "Only invokeContract host functions are allowed. Other host functions are not supported.",
    );
  }

  const invokeArgs = op.func.invokeContract;
  const contractId = Address.fromScAddress(
    invokeArgs.contractAddress,
  ).toString();
  const functionName = invokeArgs.functionName.toStringStrict();

  // 4. Contract must be in the configuration-derived allowlist.
  const entry = ALLOWLIST.get(contractId);
  if (!entry) {
    return reject(`Contract ${contractId} is not in the signing allowlist.`);
  }

  // 5. Function must be in this contract's allowlist.
  if (!entry.functions.includes(functionName)) {
    return reject(
      `Function "${functionName}" is not allowed on contract ${contractId}.`,
    );
  }

  // 6. maxTime must be set and within the allowed future window.
  const timeBounds = tx.timeBounds;
  if (!timeBounds) {
    return reject("Transaction must set a maxTime time bound.");
  }

  const maxTime = Number(timeBounds.maxTime);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(maxTime) || maxTime <= now) {
    return reject("Transaction maxTime must be in the future.");
  }
  if (maxTime - now > MAX_TIME_FUTURE_SECONDS) {
    return reject(
      `Transaction maxTime must be at most ${MAX_TIME_FUTURE_SECONDS} seconds in the future.`,
    );
  }

  // 7. Decode arguments for the confirmation summary (same on server/client).
  const args: Record<string, unknown> = {};
  invokeArgs.args.forEach((arg, index) => {
    args[`arg_${index}`] = scValToNative(arg);
  });

  return {
    ok: true,
    contractId,
    contractLabel: entry.label,
    functionName,
    args,
  };
}

function reject(reason: string): SigningPolicyRejection {
  return { ok: false, code: SIGNING_POLICY_REJECTED, reason };
}

/** Returns the allowlist as a plain object, mostly for tests. */
export function getSigningAllowlist(): Map<string, ContractEntry> {
  return new Map(ALLOWLIST);
}

/** Returns the configured network passphrase's network name. */
export function policyNetworkName(
  networkPassphrase: string,
): "TESTNET" | "MAINNET" {
  return networkPassphrase === "Public Global Stellar Network ; September 2015"
    ? "MAINNET"
    : "TESTNET";
}
