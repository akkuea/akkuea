import { rpc as SorobanRpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type {
  GameEvent,
  PropertyBoughtEvent,
  PropertyListedEvent,
  PropertyListingCancelledEvent,
  PropertyTransferredEvent,
  RentCollectedEvent,
} from "@akkuea/shared";

const RPC_URL =
  process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";

const CONTRACT_IDS: string[] = (process.env.GAME_CONTRACT_IDS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const PAGE_LIMIT = 100;

/**
 * Parse a raw Soroban event into a typed GameEvent, or null if unrecognised.
 *
 * The event id is the RPC's own unique event id, so it names the same event in
 * every batch. An id built from the event's position in the current page would
 * give one on-chain event different ids in different pages, which defeats
 * deduplication and history cursors.
 */
function parseEvent(raw: SorobanRpc.Api.EventResponse): GameEvent | null {
  if (raw.type !== "contract") return null;

  const topics = raw.topic;

  const eventTypeTopic = topics[0];
  if (!eventTypeTopic || eventTypeTopic.type !== "scvSymbol") return null;

  const eventType = eventTypeTopic.sym.toString();

  const base = {
    ledger: raw.ledger,
    timestamp: raw.ledgerClosedAt,
    contractId: raw.contractId?.toString() ?? "",
    id: raw.id,
  };

  // scValToNative decodes the full 128-bit integer and the G/C strkey form of
  // an address; reading the raw XDR parts loses the high bits and yields
  // base64 XDR for addresses.
  const str = (v: xdr.ScVal | null | undefined): string => {
    if (!v) return "";
    const native: unknown = scValToNative(v);
    if (
      typeof native === "string" ||
      typeof native === "number" ||
      typeof native === "bigint"
    ) {
      return native.toString();
    }
    return "";
  };

  // Read a map-valued event data payload into a native object.
  const dataObj = (): Record<string, unknown> | null => {
    try {
      const native: unknown = scValToNative(raw.value);
      if (native && typeof native === "object" && !Array.isArray(native)) {
        return native as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
    return null;
  };

  switch (eventType) {
    case "PropertyBought": {
      // topics: [PropertyBought, tileId, buyer, seller], data: price (i128)
      const priceFromData = str(raw.value);
      const price =
        priceFromData !== ""
          ? priceFromData
          : str(topics[4] ?? null);
      return {
        ...base,
        type: "PropertyBought",
        tileId: str(topics[1]),
        buyer: str(topics[2]),
        seller: str(topics[3]),
        price,
      } satisfies PropertyBoughtEvent;
    }

    case "PropertyListed": {
      // topics: [PropertyListed, tileId, seller], data: price (i128)
      const askFromData = str(raw.value);
      const askPrice =
        askFromData !== "" ? askFromData : str(topics[3] ?? null);
      return {
        ...base,
        type: "PropertyListed",
        tileId: str(topics[1]),
        seller: str(topics[2]),
        askPrice,
      } satisfies PropertyListedEvent;
    }

    case "PropertyListingCancelled": {
      // topics: [PropertyListingCancelled, tileId, seller], data: void
      return {
        ...base,
        type: "PropertyListingCancelled",
        tileId: str(topics[1]),
        seller: str(topics[2]),
      } satisfies PropertyListingCancelledEvent;
    }

    case "PropertyTransferred": {
      // topics: [PropertyTransferred, tileId, from, to], data: void
      return {
        ...base,
        type: "PropertyTransferred",
        tileId: str(topics[1]),
        from: str(topics[2]),
        to: str(topics[3]),
      } satisfies PropertyTransferredEvent;
    }

    case "RentCollected": {
      // topics: [RentCollected, tileId, owner], data: amount (i128)
      const amountFromData = str(raw.value);
      const amount =
        amountFromData !== "" ? amountFromData : str(topics[3] ?? null);
      return {
        ...base,
        type: "RentCollected",
        tileId: str(topics[1]),
        owner: str(topics[2]),
        amount,
      } satisfies RentCollectedEvent;
    }

    case "claimed": {
      // game-engine: topics: [claimed, caller(owner), property_id(tileId)], data: income
      const amount = str(raw.value);
      return {
        ...base,
        type: "RentCollected",
        tileId: str(topics[2]),
        owner: str(topics[1]),
        amount: amount !== "" ? amount : str(topics[3] ?? null),
      } satisfies RentCollectedEvent;
    }

    case "transfer_event": {
      // game-property-nft: topics: [transfer_event], data: {from, to, id}
      const obj = dataObj();
      const tileId =
        obj && obj.id !== undefined ? String(obj.id) : "";
      const fromVal = obj ? obj.from : null;
      const toVal = obj ? obj.to : null;
      const from =
        fromVal === null || fromVal === undefined
          ? ""
          : typeof fromVal === "string" ||
              typeof fromVal === "number" ||
              typeof fromVal === "bigint"
            ? String(fromVal)
            : "";
      const to =
        toVal === null || toVal === undefined
          ? ""
          : typeof toVal === "string" ||
              typeof toVal === "number" ||
              typeof toVal === "bigint"
            ? String(toVal)
            : "";
      return {
        ...base,
        type: "PropertyTransferred",
        tileId: tileId !== "" ? tileId : str(topics[1]),
        from: from !== "" ? from : str(topics[2]),
        to: to !== "" ? to : str(topics[3]),
      } satisfies PropertyTransferredEvent;
    }

    default:
      return null;
  }
}

/**
 * Where to resume reading events: a ledger for the first poll, then the
 * cursor returned by the previous poll. Resuming from the cursor (rather than
 * the next ledger) means a page that fills up partway through a ledger
 * continues with that ledger's remaining events instead of skipping them.
 */
export type PollPosition = { startLedger: number } | { cursor: string };

export interface PollResult {
  events: GameEvent[];
  /** Paging cursor to pass back as `{ cursor }` on the next poll. */
  cursor: string;
}

/**
 * Poll Soroban RPC for one page of new game events from `position`.
 * Returns the parsed events and the cursor to resume from.
 */
export async function pollGameEvents(
  position: PollPosition,
): Promise<PollResult> {
  const server = new SorobanRpc.Server(RPC_URL, { allowHttp: true });

  const filters: SorobanRpc.Server.GetEventsRequest["filters"] =
    CONTRACT_IDS.length > 0
      ? CONTRACT_IDS.map((contractId) => ({
          type: "contract" as const,
          contractIds: [contractId],
        }))
      : [{ type: "contract" as const }];

  const response = await server.getEvents({
    ...position,
    filters,
    limit: PAGE_LIMIT,
  });

  const events: GameEvent[] = [];

  for (const raw of response.events) {
    const parsed = parseEvent(raw);
    if (parsed) events.push(parsed);
  }

  return { events, cursor: response.cursor };
}

/**
 * Fetch the latest ledger sequence from the RPC.
 * Used to initialise the poller cursor.
 */
export async function getLatestLedger(): Promise<number> {
  const server = new SorobanRpc.Server(RPC_URL, { allowHttp: true });
  const info = await server.getLatestLedger();
  return info.sequence;
}