import type { GameEvent } from "@akkuea/shared";

const MAX_EVENTS = 1_000;

/** Module-level ring buffer - persists across requests in the same Node.js process. */
const store: GameEvent[] = [];

/** Ids currently in `store`, so a repeated event is recognised in O(1). */
const storedIds = new Set<string>();

/**
 * Add events to the history, skipping any whose id is already stored (including
 * a repeat within the same batch). Returns the events that were actually added,
 * in order, so a caller can act on new events only.
 */
export function appendEvents(events: GameEvent[]): GameEvent[] {
  const added: GameEvent[] = [];
  for (const event of events) {
    if (storedIds.has(event.id)) continue;
    storedIds.add(event.id);
    store.push(event);
    added.push(event);
  }

  if (store.length > MAX_EVENTS) {
    const evicted = store.splice(0, store.length - MAX_EVENTS);
    for (const event of evicted) storedIds.delete(event.id);
  }
  return added;
}

export interface HistoryQuery {
  player?: string;
  limit: number;
  cursor?: string; // event id to start after
}

export interface HistoryResult {
  events: GameEvent[];
  cursor: string | null;
  total: number;
}

export function queryHistory({
  player,
  limit,
  cursor,
}: HistoryQuery): HistoryResult {
  let filtered = player
    ? store.filter((e) => {
        if (e.type === "PropertyBought") return e.buyer === player;
        if (e.type === "PropertyListed") return e.seller === player;
        if (e.type === "PropertyTransferred")
          return e.from === player || e.to === player;
        if (e.type === "RentCollected") return e.owner === player;
        return false;
      })
    : [...store];

  // newest first
  filtered = filtered.reverse();

  const startIdx = cursor ? filtered.findIndex((e) => e.id === cursor) + 1 : 0;

  const page = filtered.slice(startIdx, startIdx + limit);
  const nextCursor = page.length === limit ? page[page.length - 1].id : null;

  return { events: page, cursor: nextCursor, total: filtered.length };
}
