import { gameEventHub } from "@/lib/event-hub";
import type { GameEvent } from "@akkuea/shared";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEARTBEAT_INTERVAL_MS = 30_000;

function sseData(event: GameEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function sseComment(msg: string): string {
  return `: ${msg}\n\n`;
}

/**
 * Server-Sent Events stream of game events.
 *
 * The route does no polling. It subscribes to the process-wide hub (one Soroban
 * RPC loop shared by every open stream), writes its own heartbeats, and
 * unsubscribes when the stream ends.
 */
export async function GET(req: Request): Promise<Response> {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let unsubscribe: (() => void) | undefined;
  let closed = false;

  const heartbeat = setInterval(
    () => enqueue(sseComment("heartbeat")),
    HEARTBEAT_INTERVAL_MS,
  );

  function close(): void {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe?.();
  }

  function enqueue(chunk: string): void {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(chunk));
    } catch {
      // The client is gone; stop receiving events for it.
      close();
    }
  }

  // Build the stream before subscribing. The hub polls as soon as it starts, so
  // it can deliver events before `subscribe` has even returned; the controller
  // must already exist by then or this stream would drop them.
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      close();
    },
  });

  try {
    unsubscribe = await gameEventHub.subscribe((events) => {
      for (const event of events) enqueue(sseData(event));
    });
  } catch {
    close();
    return new Response("RPC unavailable", { status: 503 });
  }

  // The client may have disconnected while the hub was starting.
  if (closed || req.signal.aborted) {
    close();
    unsubscribe();
    return new Response(null, { status: 499 });
  }
  req.signal.addEventListener("abort", close, { once: true });

  enqueue(sseComment("connected"));

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
