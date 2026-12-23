/**
 * soroban-poller - unit tests
 *
 * Verifies that pollGameEvents:
 *  1. Parses one event built exactly as each contract emits it: the
 *     marketplace PropertyListed, PropertyBought and PropertyListingCancelled
 *     events, game-engine claimed, and game-property-nft transfer_event
 *     (including a mint with from = None). Addresses decode to their G-strkey
 *     form and integer amounts exactly.
 *  2. Skips unknown, non-contract, and malformed events.
 *  3. Decodes i128 amounts above 2^64 without truncation (regression: the
 *     parser used to read only the low 64 bits).
 *  4. Resumes from the RPC paging cursor, so a full page that ends partway
 *     through a ledger does not skip that ledger's remaining events
 *     (regression: the next poll used to start at maxLedger + 1).
 *
 *  5. Takes each event's id from the RPC event id, so the same on-chain event
 *     keeps one id whatever its position in a page (regression: the id used to
 *     embed the page index, so one event got different ids in different pages).
 *
 * rpc.Server is stubbed on its prototype, so no network calls are made and the
 * real SDK stays available to other test files.
 */

import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  Contract,
  StrKey,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { getLatestLedger, pollGameEvents } from "@/lib/soroban-poller";

// ── Shared mock data ─────────────────────────────────────────────────────────

const PLAYER = "GCPRLG7MR6J4WL527RRZ6S55GDZQ7ZDIUB6EQTRX77ETVGFH6FFM2F4M";
const OTHER_PLAYER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const TX_HASH = "ab".repeat(32);
const CLOSED_AT = "2026-10-16T12:00:00Z";
const PAGE_LIMIT = 100;
/** The default RPC event id `makeRawEvent` gives every event. */
const RAW_EVENT_ID = "0000004294967296-0000000001";

const symbol = (value: string) => xdr.ScVal.scvSymbol(value);
const address = (value: string) => nativeToScVal(value, { type: "address" });
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });
const i128 = (value: number | bigint) =>
  nativeToScVal(BigInt(value), { type: "i128" });

/** Build the map data payload a contractevent struct emits. */
const contractMap = (entries: Array<[string, xdr.ScVal]>) =>
  xdr.ScVal.scvMap(
    entries.map(([key, val]) => new xdr.ScMapEntry({ key: symbol(key), val })),
  );

function makeRawEvent(
  topic: xdr.ScVal[],
  overrides: Partial<rpc.Api.EventResponse> = {},
): rpc.Api.EventResponse {
  return {
    id: RAW_EVENT_ID,
    type: "contract",
    ledger: 1000,
    ledgerClosedAt: CLOSED_AT,
    transactionIndex: 1,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: TX_HASH,
    contractId: new Contract(CONTRACT_ID),
    topic,
    value: xdr.ScVal.scvVoid(),
    ...overrides,
  };
}

function makeResponse(
  events: rpc.Api.EventResponse[],
  cursor: string,
): rpc.Api.GetEventsResponse {
  return {
    events,
    cursor,
    latestLedger: 2000,
    oldestLedger: 1,
    latestLedgerCloseTime: CLOSED_AT,
    oldestLedgerCloseTime: CLOSED_AT,
  };
}

const getEventsSpy = spyOn(rpc.Server.prototype, "getEvents");
const getLatestLedgerSpy = spyOn(rpc.Server.prototype, "getLatestLedger");

beforeEach(() => {
  getEventsSpy.mockReset();
  getLatestLedgerSpy.mockReset();
});

afterAll(() => {
  getEventsSpy.mockRestore();
  getLatestLedgerSpy.mockRestore();
});

// ── Event parsing ────────────────────────────────────────────────────────────

describe("pollGameEvents - event parsing", () => {
  const base = {
    ledger: 1000,
    timestamp: CLOSED_AT,
    contractId: CONTRACT_ID,
    id: RAW_EVENT_ID,
  };

  const cases: Array<{
    label: string;
    topic: xdr.ScVal[];
    value: xdr.ScVal;
    expected: Record<string, string>;
  }> = [
    {
      label: "marketplace PropertyListed",
      topic: [symbol("PropertyListed"), u32(7), address(PLAYER)],
      value: i128(2500),
      expected: {
        type: "PropertyListed",
        tileId: "7",
        seller: PLAYER,
        askPrice: "2500",
      },
    },
    {
      label: "marketplace PropertyBought",
      topic: [
        symbol("PropertyBought"),
        u32(7),
        address(PLAYER),
        address(OTHER_PLAYER),
      ],
      value: i128(1500),
      expected: {
        type: "PropertyBought",
        tileId: "7",
        buyer: PLAYER,
        seller: OTHER_PLAYER,
        price: "1500",
      },
    },
    {
      label: "marketplace PropertyListingCancelled",
      topic: [symbol("PropertyListingCancelled"), u32(7), address(PLAYER)],
      value: xdr.ScVal.scvVoid(),
      expected: {
        type: "PropertyListingCancelled",
        tileId: "7",
        seller: PLAYER,
      },
    },
    {
      label: "game-engine claimed",
      topic: [symbol("claimed"), address(PLAYER), u32(7)],
      value: i128(40),
      expected: {
        type: "RentCollected",
        tileId: "7",
        owner: PLAYER,
        amount: "40",
      },
    },
    {
      label: "game-property-nft transfer_event",
      topic: [symbol("transfer_event")],
      value: contractMap([
        ["from", address(PLAYER)],
        ["id", u32(7)],
        ["to", address(OTHER_PLAYER)],
      ]),
      expected: {
        type: "PropertyTransferred",
        tileId: "7",
        from: PLAYER,
        to: OTHER_PLAYER,
      },
    },
    {
      label: "game-property-nft transfer_event mint",
      topic: [symbol("transfer_event")],
      value: contractMap([
        ["from", xdr.ScVal.scvVoid()],
        ["id", u32(7)],
        ["to", address(PLAYER)],
      ]),
      expected: {
        type: "PropertyTransferred",
        tileId: "7",
        from: "",
        to: PLAYER,
      },
    },
  ];

  for (const { label, topic, value, expected } of cases) {
    it(`parses a ${label} event`, async () => {
      getEventsSpy.mockResolvedValue(
        makeResponse([makeRawEvent(topic, { value })], "cursor-1"),
      );

      const { events } = await pollGameEvents({ startLedger: 1000 });

      expect(events).toEqual([{ ...base, ...expected }] as never);
    });
  }

  it("skips unknown, non-contract, and malformed events", async () => {
    const knownTopic = [symbol("PropertyListed"), u32(1), address(PLAYER)];
    const knownValue = i128(10);
    getEventsSpy.mockResolvedValue(
      makeResponse(
        [
          makeRawEvent([symbol("transfer"), address(PLAYER)]),
          makeRawEvent([symbol("RentCollected"), u32(1), address(PLAYER)], {
            value: i128(10),
          }),
          makeRawEvent(
            [
              symbol("PropertyTransferred"),
              u32(1),
              address(PLAYER),
              address(OTHER_PLAYER),
            ],
            { value: xdr.ScVal.scvVoid() },
          ),
          makeRawEvent(knownTopic, { type: "system", value: knownValue }),
          makeRawEvent([
            xdr.ScVal.scvString("PropertyListed"),
            address(PLAYER),
          ]),
          makeRawEvent([]),
          makeRawEvent(knownTopic, { value: knownValue }),
        ],
        "cursor-1",
      ),
    );

    const { events } = await pollGameEvents({ startLedger: 1000 });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "PropertyListed",
      tileId: "1",
      id: RAW_EVENT_ID,
    });
  });

  it("parses an i128 amount above 2^64 exactly", async () => {
    const amount = BigInt(2) ** BigInt(64) + BigInt(123);
    getEventsSpy.mockResolvedValue(
      makeResponse(
        [
          makeRawEvent(
            [
              symbol("PropertyBought"),
              u32(9),
              address(PLAYER),
              address(OTHER_PLAYER),
            ],
            { value: i128(amount) },
          ),
        ],
        "cursor-1",
      ),
    );

    const { events } = await pollGameEvents({ startLedger: 1000 });

    expect(events[0]).toMatchObject({ price: "18446744073709551739" });
  });
});

// ── Event ids ────────────────────────────────────────────────────────────────

describe("pollGameEvents - event ids", () => {
  const listedEvent = (
    n: number,
    overrides: Partial<rpc.Api.EventResponse> = {},
  ) =>
    makeRawEvent([symbol("PropertyListed"), u32(n), address(PLAYER)], {
      value: i128(1),
      ...overrides,
    });

  it("uses the RPC event id as the game event id", async () => {
    getEventsSpy.mockResolvedValue(
      makeResponse(
        [listedEvent(1, { id: "0000004294967296-0000000007" })],
        "cursor-1",
      ),
    );

    const { events } = await pollGameEvents({ startLedger: 1000 });

    expect(events[0].id).toBe("0000004294967296-0000000007");
  });

  it("gives the same raw event the same id at different positions in a page", async () => {
    const target = listedEvent(5, {
      id: "0000004294967296-0000000009",
    });
    const filler = (n: number) =>
      listedEvent(n, {
        id: `0000004294967296-${String(n).padStart(10, "0")}`,
      });

    // The same raw event first at the front of a page, then behind two others
    // (a different page boundary, as happens when polls start at different places).
    getEventsSpy.mockResolvedValueOnce(makeResponse([target], "cursor-1"));
    getEventsSpy.mockResolvedValueOnce(
      makeResponse([filler(1), filler(2), target], "cursor-2"),
    );

    const first = await pollGameEvents({ startLedger: 1000 });
    const second = await pollGameEvents({ startLedger: 1000 });

    expect(first.events[0].id).toBe("0000004294967296-0000000009");
    expect(second.events[2].id).toBe(first.events[0].id);
  });

  it("gives different events different ids", async () => {
    getEventsSpy.mockResolvedValue(
      makeResponse(
        [
          listedEvent(1, { id: "0000004294967296-0000000001" }),
          listedEvent(2, { id: "0000004294967296-0000000002" }),
        ],
        "cursor-1",
      ),
    );

    const { events } = await pollGameEvents({ startLedger: 1000 });

    expect(new Set(events.map((e) => e.id)).size).toBe(2);
  });
});

// ── Paging ───────────────────────────────────────────────────────────────────

describe("pollGameEvents - paging", () => {
  /**
   * A fake getEvents that follows the RPC contract: at most `limit` events per
   * page, starting at `startLedger` or strictly after `cursor`, and a cursor
   * that marks where the page stopped.
   */
  function serveFromChain(chain: rpc.Api.EventResponse[]) {
    getEventsSpy.mockImplementation(async (request) => {
      const from =
        "cursor" in request && request.cursor
          ? chain.findIndex((e) => e.id === request.cursor) + 1
          : chain.findIndex((e) => e.ledger >= (request.startLedger ?? 0));
      const page = chain.slice(from, from + (request.limit ?? PAGE_LIMIT));
      const cursor = page.length > 0 ? page[page.length - 1].id : "end";
      return makeResponse(page, cursor);
    });
  }

  function listedEvent(ledger: number, n: number): rpc.Api.EventResponse {
    return makeRawEvent([symbol("PropertyListed"), u32(n), address(PLAYER)], {
      ledger,
      id: `${ledger}-${String(n).padStart(4, "0")}`,
      value: i128(1),
    });
  }

  it("continues from the cursor after a full page without skipping events", async () => {
    // 101 events in ledger 1000 (one more than a page holds) plus one in 1001.
    const chain = [
      ...Array.from({ length: PAGE_LIMIT + 1 }, (_, n) => listedEvent(1000, n)),
      listedEvent(1001, PAGE_LIMIT + 1),
    ];
    serveFromChain(chain);

    const first = await pollGameEvents({ startLedger: 1000 });
    const second = await pollGameEvents({ cursor: first.cursor });

    expect(first.events).toHaveLength(PAGE_LIMIT);
    expect(getEventsSpy.mock.calls[0][0]).toMatchObject({
      startLedger: 1000,
      limit: PAGE_LIMIT,
    });
    expect(getEventsSpy.mock.calls[1][0]).toMatchObject({
      cursor: first.cursor,
      limit: PAGE_LIMIT,
    });
    expect(getEventsSpy.mock.calls[1][0]).not.toHaveProperty("startLedger");

    const tileIds = [...first.events, ...second.events].map((e) => e.tileId);
    expect(tileIds).toEqual(chain.map((_, n) => String(n)));
  });

  it("returns the RPC cursor even when the page is empty", async () => {
    getEventsSpy.mockResolvedValue(makeResponse([], "cursor-after-1500"));

    const result = await pollGameEvents({ startLedger: 1500 });

    expect(result).toEqual({ events: [], cursor: "cursor-after-1500" });
  });
});

// ── getLatestLedger ──────────────────────────────────────────────────────────

describe("getLatestLedger", () => {
  it("returns the latest ledger sequence from the RPC", async () => {
    getLatestLedgerSpy.mockResolvedValue({
      sequence: 4321,
    } as rpc.Api.GetLatestLedgerResponse);

    expect(await getLatestLedger()).toBe(4321);
  });
});
