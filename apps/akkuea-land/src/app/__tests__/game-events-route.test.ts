/**
 * GET /api/game/events - route tests
 *
 * Runs the real route against the real process-wide hub, stubbing only the
 * Soroban RPC (rpc.Server on its prototype, as soroban-poller.test.ts does).
 * Checks the issue's acceptance criteria end to end: with several streams open
 * the RPC is polled once, every stream gets each event exactly once, and
 * closing the last stream stops the hub.
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import {
  Contract,
  StrKey,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { GET } from "@/app/api/game/events/route";
import { gameEventHub } from "@/lib/event-hub";

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
const PLAYER = "GCPRLG7MR6J4WL527RRZ6S55GDZQ7ZDIUB6EQTRX77ETVGFH6FFM2F4M";
const CLOSED_AT = "2026-10-16T12:00:00Z";

const getEventsSpy = spyOn(rpc.Server.prototype, "getEvents");
const getLatestLedgerSpy = spyOn(rpc.Server.prototype, "getLatestLedger");

function rentEvent(id: string): rpc.Api.EventResponse {
  return {
    id,
    type: "contract",
    ledger: 1000,
    ledgerClosedAt: CLOSED_AT,
    transactionIndex: 1,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: "ab".repeat(32),
    contractId: new Contract(CONTRACT_ID),
    topic: [
      xdr.ScVal.scvSymbol("RentCollected"),
      xdr.ScVal.scvString("prop-1"),
      nativeToScVal(PLAYER, { type: "address" }),
      nativeToScVal(BigInt(40), { type: "i128" }),
    ],
    value: xdr.ScVal.scvVoid(),
  };
}

function respondWith(...events: rpc.Api.EventResponse[]) {
  getEventsSpy.mockResolvedValue({
    events,
    cursor: "cursor-1",
    latestLedger: 2000,
    oldestLedger: 1,
    latestLedgerCloseTime: CLOSED_AT,
    oldestLedgerCloseTime: CLOSED_AT,
  });
}

/** Reads the stream and resolves once `count` event ids have been seen. */
class StreamProbe {
  readonly ids: string[] = [];
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = "";

  constructor(response: Response) {
    this.reader = response.body!.getReader();
  }

  async read(count: number): Promise<void> {
    const decoder = new TextDecoder();
    while (this.ids.length < count) {
      const { value, done } = await this.reader.read();
      if (done) return;
      this.buffer += decoder.decode(value);
      const frames = this.buffer.split("\n\n");
      this.buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (frame.startsWith("data: ")) {
          this.ids.push(JSON.parse(frame.slice(6)).id as string);
        }
      }
    }
  }

  cancel(): Promise<void> {
    return this.reader.cancel();
  }
}

let open: StreamProbe[] = [];

async function connect(signal?: AbortSignal): Promise<StreamProbe> {
  const response = await GET(
    new Request("http://localhost/api/game/events", { signal }),
  );
  expect(response.status).toBe(200);
  const probe = new StreamProbe(response);
  open.push(probe);
  return probe;
}

beforeEach(() => {
  getEventsSpy.mockReset();
  getLatestLedgerSpy.mockReset();
  getLatestLedgerSpy.mockResolvedValue({
    sequence: 1000,
  } as rpc.Api.GetLatestLedgerResponse);
  respondWith();
});

afterEach(async () => {
  await Promise.all(open.map((probe) => probe.cancel().catch(() => {})));
  open = [];
});

afterAll(() => {
  getEventsSpy.mockRestore();
  getLatestLedgerSpy.mockRestore();
});

describe("GET /api/game/events", () => {
  it("serves an SSE stream", async () => {
    const response = await GET(new Request("http://localhost/api/game/events"));
    open.push(new StreamProbe(response));

    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(response.headers.get("Cache-Control")).toContain("no-cache");
  });

  it("polls the RPC once for several open streams and sends each event once", async () => {
    respondWith(rentEvent("route-1-a"), rentEvent("route-1-b"));

    const streams = await Promise.all([connect(), connect(), connect()]);
    await Promise.all(streams.map((stream) => stream.read(2)));

    expect(getLatestLedgerSpy).toHaveBeenCalledTimes(1);
    expect(getEventsSpy).toHaveBeenCalledTimes(1);
    expect(gameEventHub.subscriberCount).toBe(3);
    for (const stream of streams) {
      expect(stream.ids).toEqual(["route-1-a", "route-1-b"]);
    }
  });

  it("keeps the hub running until the last stream closes", async () => {
    const [first, second] = await Promise.all([connect(), connect()]);
    expect(gameEventHub.subscriberCount).toBe(2);

    await first.cancel();
    expect(gameEventHub.subscriberCount).toBe(1);

    await second.cancel();
    expect(gameEventHub.subscriberCount).toBe(0);
  });

  it("unsubscribes when the client aborts the request", async () => {
    const controller = new AbortController();
    await connect(controller.signal);
    expect(gameEventHub.subscriberCount).toBe(1);

    controller.abort();

    expect(gameEventHub.subscriberCount).toBe(0);
  });

  it("restarts from the latest ledger when a stream opens after all closed", async () => {
    const first = await connect();
    await first.cancel();
    expect(gameEventHub.subscriberCount).toBe(0);
    getLatestLedgerSpy.mockResolvedValue({
      sequence: 4321,
    } as rpc.Api.GetLatestLedgerResponse);
    getEventsSpy.mockClear();

    await connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(getLatestLedgerSpy).toHaveBeenCalledTimes(2);
    expect(getEventsSpy.mock.calls[0][0]).toMatchObject({ startLedger: 4321 });
  });

  it("answers 503 and attaches nothing when the RPC is unavailable", async () => {
    getLatestLedgerSpy.mockRejectedValue(new Error("RPC down"));

    const response = await GET(new Request("http://localhost/api/game/events"));

    expect(response.status).toBe(503);
    expect(gameEventHub.subscriberCount).toBe(0);
  });
});
