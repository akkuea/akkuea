import type { GameEvent } from "@akkuea/shared";
import { appendEvents } from "@/lib/event-store";
import {
  getLatestLedger,
  pollGameEvents,
  type PollPosition,
  type PollResult,
} from "@/lib/soroban-poller";

/**
 * Process-wide event hub.
 *
 * Every open SSE stream used to run its own Soroban RPC loop, so RPC load grew
 * with the number of viewers and the same events were written to the history
 * once per stream. The hub runs one loop for the whole process instead: one
 * `PollPosition`, one backoff, one `appendEvents` call per batch, and every
 * subscriber gets each new event exactly once.
 *
 * The loop starts when the first subscriber attaches (from the latest ledger)
 * and stops when the last one detaches. History is therefore only recorded while
 * at least one stream is open.
 */

export const POLL_INTERVAL_MS = 5_000;
export const BASE_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 60_000;

export type EventListener = (events: GameEvent[]) => void;

export interface EventHub {
  /**
   * Attach a listener. Resolves with an idempotent unsubscribe function once the
   * poller is running; rejects (and attaches nothing) if the RPC cannot be
   * reached to find the starting ledger.
   *
   * The first poll starts as soon as the hub does, so a listener can be called
   * before this promise has resolved. Be ready to receive events first.
   */
  subscribe(listener: EventListener): Promise<() => void>;
  readonly subscriberCount: number;
}

export interface EventHubOptions {
  getLatestLedger?: () => Promise<number>;
  pollGameEvents?: (position: PollPosition) => Promise<PollResult>;
  /** Stores a batch; returns the events that were new to the history. */
  appendEvents?: (events: GameEvent[]) => GameEvent[];
  pollIntervalMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Timer functions; replaceable so tests can drive the clock by hand. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function createEventHub(options: EventHubOptions = {}): EventHub {
  const latestLedger = options.getLatestLedger ?? getLatestLedger;
  const poll = options.pollGameEvents ?? pollGameEvents;
  const store = options.appendEvents ?? appendEvents;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const baseBackoffMs = options.baseBackoffMs ?? BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const listeners = new Set<EventListener>();
  let running = false;
  let starting: Promise<void> | null = null;
  let position: PollPosition | undefined;
  let backoff = baseBackoffMs;
  let timer: unknown;
  /** Bumped on every stop, so a poll still in flight cannot act after a stop. */
  let generation = 0;

  async function tick(): Promise<void> {
    timer = undefined;
    const current = generation;
    try {
      const { events, cursor } = await poll(position as PollPosition);
      if (current !== generation) return;

      position = { cursor };
      backoff = baseBackoffMs;

      // One write to the history per batch, then fan out only what was new.
      const fresh = store(events);
      if (fresh.length > 0) {
        for (const listener of [...listeners]) {
          try {
            listener(fresh);
          } catch {
            // One failing subscriber must not starve the others.
          }
        }
      }
      timer = setTimer(() => void tick(), pollIntervalMs);
    } catch {
      if (current !== generation) return;
      timer = setTimer(() => void tick(), backoff);
      backoff = Math.min(backoff * 2, maxBackoffMs);
    }
  }

  function start(): Promise<void> {
    if (running) return Promise.resolve();
    starting ??= (async () => {
      try {
        const startLedger = await latestLedger();
        // Everyone who was waiting may have gone by now; do not poll for no one.
        if (listeners.size === 0) return;
        position = { startLedger };
        backoff = baseBackoffMs;
        running = true;
        void tick();
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  function stop(): void {
    running = false;
    generation += 1;
    position = undefined;
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  }

  return {
    async subscribe(listener) {
      listeners.add(listener);
      try {
        await start();
      } catch (error) {
        listeners.delete(listener);
        throw error;
      }

      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) stop();
      };
    },
    get subscriberCount() {
      return listeners.size;
    },
  };
}

/** The hub the SSE route subscribes to. */
export const gameEventHub = createEventHub();
