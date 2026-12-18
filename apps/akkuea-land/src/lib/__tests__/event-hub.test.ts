/**
 * event-hub - unit tests
 *
 * The hub replaces one Soroban RPC loop per open stream with a single
 * process-wide loop. These tests drive it with fake timers and a stubbed
 * poller (no network) and check that:
 *  1. two or more subscribers share ONE poll per interval;
 *  2. each new event reaches every subscriber exactly once and is written to
 *     the history once;
 *  3. the loop starts with the first subscriber, stops with the last, and
 *     restarts from the latest ledger;
 *  4. backoff, failure isolation and in-flight polls behave.
 */

import { describe, expect, it, jest } from "bun:test";
import type { GameEvent } from "@akkuea/shared";
import {
  BASE_BACKOFF_MS,
  MAX_BACKOFF_MS,
  POLL_INTERVAL_MS,
  createEventHub,
} from "@/lib/event-hub";
import type { PollPosition, PollResult } from "@/lib/soroban-poller";

const rent = (id: string): GameEvent => ({
  id,
  ledger: 1000,
  timestamp: "2026-10-16T12:00:00Z",
  contractId: "CCONTRACT",
  tileId: "prop-1",
  type: "RentCollected",
  owner: "GOWNER",
  amount: "40",
});

const ids = (events: GameEvent[]) => events.map((e) => e.id);

/** Run queued promise callbacks without moving the clock. */
async function microtasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/**
 * A manual clock: timers only fire when `advance` moves time past them, so
 * every test controls exactly how many poll intervals pass.
 */
function createClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();

  return {
    setTimer: (run: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number);
    },
    /** Timers waiting to fire. */
    get pending() {
      return timers.size;
    },
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
        await microtasks();
      }
      now = target;
      await microtasks();
    },
  };
}

function setup() {
  let ledger = 5_000;
  const clock = createClock();
  const getLatestLedger = jest.fn(async () => ledger);
  const poll = jest.fn(
    async (_position: PollPosition): Promise<PollResult> => ({
      events: [],
      cursor: "cursor-0",
    }),
  );
  const appendEvents = jest.fn((events: GameEvent[]) => events);
  const hub = createEventHub({
    getLatestLedger,
    pollGameEvents: poll,
    appendEvents,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return {
    hub,
    clock,
    getLatestLedger,
    poll,
    appendEvents,
    setLedger: (n: number) => {
      ledger = n;
    },
  };
}

describe("event-hub - shared polling", () => {
  it("polls once per interval no matter how many subscribers are attached", async () => {
    const { clock, hub, poll, getLatestLedger } = setup();

    await Promise.all([
      hub.subscribe(() => {}),
      hub.subscribe(() => {}),
      hub.subscribe(() => {}),
    ]);
    await microtasks();

    expect(hub.subscriberCount).toBe(3);
    expect(getLatestLedger).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledTimes(1);

    await clock.advance(POLL_INTERVAL_MS);
    expect(poll).toHaveBeenCalledTimes(2);
    await clock.advance(POLL_INTERVAL_MS);
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("does not poll again when a second subscriber joins a running hub", async () => {
    const { hub, poll, getLatestLedger } = setup();
    await hub.subscribe(() => {});
    await microtasks();

    await hub.subscribe(() => {});
    await microtasks();

    expect(getLatestLedger).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("starts from the latest ledger, then resumes from the returned cursor", async () => {
    const { clock, hub, poll } = setup();
    poll.mockResolvedValueOnce({ events: [], cursor: "cursor-1" });
    poll.mockResolvedValueOnce({ events: [], cursor: "cursor-2" });

    await hub.subscribe(() => {});
    await microtasks();
    await clock.advance(POLL_INTERVAL_MS);
    await clock.advance(POLL_INTERVAL_MS);

    expect(poll.mock.calls.map(([position]) => position)).toEqual([
      { startLedger: 5_000 },
      { cursor: "cursor-1" },
      { cursor: "cursor-2" },
    ]);
  });
});

describe("event-hub - fan-out", () => {
  it("delivers each new event to every subscriber exactly once", async () => {
    const { clock, hub, poll } = setup();
    const first: string[] = [];
    const second: string[] = [];
    poll.mockResolvedValueOnce({
      events: [rent("a"), rent("b")],
      cursor: "c1",
    });
    poll.mockResolvedValueOnce({ events: [rent("c")], cursor: "c2" });

    await Promise.all([
      hub.subscribe((events) => first.push(...ids(events))),
      hub.subscribe((events) => second.push(...ids(events))),
    ]);
    await microtasks();
    await clock.advance(POLL_INTERVAL_MS);
    await clock.advance(POLL_INTERVAL_MS);

    expect(first).toEqual(["a", "b", "c"]);
    expect(second).toEqual(["a", "b", "c"]);
  });

  it("writes each batch to the history once, not once per subscriber", async () => {
    const { hub, poll, appendEvents } = setup();
    const batch = [rent("a"), rent("b")];
    poll.mockResolvedValueOnce({ events: batch, cursor: "c1" });

    await hub.subscribe(() => {});
    await hub.subscribe(() => {});
    await hub.subscribe(() => {});
    await microtasks();

    expect(appendEvents).toHaveBeenCalledTimes(1);
    expect(appendEvents).toHaveBeenCalledWith(batch);
  });

  it("only delivers events the history had not stored yet", async () => {
    const { clock, poll, getLatestLedger } = setup();
    const store = jest.fn((events: GameEvent[]) =>
      events.filter((event) => event.id !== "seen"),
    );
    const hub = createEventHub({
      getLatestLedger,
      pollGameEvents: poll,
      appendEvents: store,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const received: string[] = [];
    poll.mockResolvedValueOnce({
      events: [rent("seen"), rent("new")],
      cursor: "c1",
    });

    await hub.subscribe((events) => received.push(...ids(events)));
    await microtasks();

    expect(received).toEqual(["new"]);
  });

  it("does not call listeners for an empty page", async () => {
    const { clock, hub } = setup();
    const listener = jest.fn();

    await hub.subscribe(listener);
    await microtasks();
    await clock.advance(POLL_INTERVAL_MS);

    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps delivering to the others when one listener throws", async () => {
    const { hub, poll } = setup();
    const received: string[] = [];
    poll.mockResolvedValueOnce({ events: [rent("a")], cursor: "c1" });

    await Promise.all([
      hub.subscribe(() => {
        throw new Error("broken stream");
      }),
      hub.subscribe((events) => received.push(...ids(events))),
    ]);
    await microtasks();

    expect(received).toEqual(["a"]);
  });

  it("does not deliver to a subscriber that has unsubscribed", async () => {
    const { clock, hub, poll } = setup();
    const stayed: string[] = [];
    const left: string[] = [];
    poll.mockResolvedValueOnce({ events: [], cursor: "c0" });
    poll.mockResolvedValueOnce({ events: [rent("a")], cursor: "c1" });

    await hub.subscribe((events) => stayed.push(...ids(events)));
    const unsubscribe = await hub.subscribe((events) =>
      left.push(...ids(events)),
    );
    await microtasks();
    unsubscribe();
    await clock.advance(POLL_INTERVAL_MS);

    expect(stayed).toEqual(["a"]);
    expect(left).toEqual([]);
  });
});

describe("event-hub - lifecycle", () => {
  it("keeps polling until the last subscriber leaves, then stops", async () => {
    const { clock, hub, poll } = setup();
    const unsubscribeA = await hub.subscribe(() => {});
    const unsubscribeB = await hub.subscribe(() => {});
    await microtasks();
    expect(poll).toHaveBeenCalledTimes(1);

    unsubscribeA();
    await clock.advance(POLL_INTERVAL_MS);
    expect(hub.subscriberCount).toBe(1);
    expect(poll).toHaveBeenCalledTimes(2);

    unsubscribeB();
    expect(hub.subscriberCount).toBe(0);
    await clock.advance(10 * POLL_INTERVAL_MS);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("restarts from the latest ledger when a new subscriber attaches", async () => {
    const { hub, poll, getLatestLedger, setLedger } = setup();
    const unsubscribe = await hub.subscribe(() => {});
    await microtasks();
    unsubscribe();

    setLedger(9_000);
    await hub.subscribe(() => {});
    await microtasks();

    expect(getLatestLedger).toHaveBeenCalledTimes(2);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(poll.mock.calls[1][0]).toEqual({ startLedger: 9_000 });
  });

  it("treats a second unsubscribe as a no-op", async () => {
    const { hub } = setup();
    const unsubscribeA = await hub.subscribe(() => {});
    await hub.subscribe(() => {});

    unsubscribeA();
    unsubscribeA();

    expect(hub.subscriberCount).toBe(1);
  });

  it("discards a poll that was still in flight when the last subscriber left", async () => {
    const { clock, hub, poll, appendEvents } = setup();
    const received: string[] = [];
    let finish!: (result: PollResult) => void;
    poll.mockImplementationOnce(
      () => new Promise<PollResult>((resolve) => (finish = resolve)),
    );

    const unsubscribe = await hub.subscribe((events) =>
      received.push(...ids(events)),
    );
    await microtasks();
    unsubscribe();
    finish({ events: [rent("late")], cursor: "c1" });
    await clock.advance(10 * POLL_INTERVAL_MS);

    expect(received).toEqual([]);
    expect(appendEvents).not.toHaveBeenCalled();
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("rejects and attaches nothing when the RPC cannot give a starting ledger", async () => {
    const { hub, getLatestLedger, poll } = setup();
    getLatestLedger.mockRejectedValueOnce(new Error("RPC down"));

    await expect(hub.subscribe(() => {})).rejects.toThrow("RPC down");
    expect(hub.subscriberCount).toBe(0);
    expect(poll).not.toHaveBeenCalled();

    // The next subscriber starts it normally.
    await hub.subscribe(() => {});
    await microtasks();
    expect(hub.subscriberCount).toBe(1);
    expect(poll).toHaveBeenCalledTimes(1);
  });
});

describe("event-hub - backoff", () => {
  it("backs off exponentially after failures, capped, then resets on success", async () => {
    const { clock, hub, poll } = setup();
    poll.mockRejectedValue(new Error("rate limited"));
    await hub.subscribe(() => {});
    await microtasks();
    expect(poll).toHaveBeenCalledTimes(1);

    // 1s, 2s, 4s ... between failed polls.
    await clock.advance(BASE_BACKOFF_MS - 1);
    expect(poll).toHaveBeenCalledTimes(1);
    await clock.advance(1);
    expect(poll).toHaveBeenCalledTimes(2);

    await clock.advance(2 * BASE_BACKOFF_MS);
    expect(poll).toHaveBeenCalledTimes(3);
    await clock.advance(4 * BASE_BACKOFF_MS);
    expect(poll).toHaveBeenCalledTimes(4);

    // The delay never exceeds the cap.
    for (let i = 0; i < 10; i++) await clock.advance(MAX_BACKOFF_MS);
    const callsAtCap = poll.mock.calls.length;
    await clock.advance(MAX_BACKOFF_MS);
    expect(poll.mock.calls.length).toBe(callsAtCap + 1);

    // One success resets the delay to the base and returns to the poll interval.
    poll.mockResolvedValue({ events: [], cursor: "ok" });
    await clock.advance(MAX_BACKOFF_MS);
    const callsAfterSuccess = poll.mock.calls.length;
    await clock.advance(POLL_INTERVAL_MS);
    expect(poll.mock.calls.length).toBe(callsAfterSuccess + 1);
  });

  it("uses one backoff for all subscribers, not one each", async () => {
    const { clock, hub, poll } = setup();
    poll.mockRejectedValue(new Error("rate limited"));

    await hub.subscribe(() => {});
    await hub.subscribe(() => {});
    await hub.subscribe(() => {});
    await microtasks();
    await clock.advance(BASE_BACKOFF_MS);
    await clock.advance(2 * BASE_BACKOFF_MS);

    expect(poll).toHaveBeenCalledTimes(3);
  });
});
