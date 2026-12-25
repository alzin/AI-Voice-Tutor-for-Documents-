import { readEventStream } from "@/lib/sse";
import { openExtractionStream } from "@/services/documentsApi";
import { useDocumentStore } from "@/store/documentStore";
import type { PageExtractionStreamEvent } from "@/types";

const activeRuns = new Map<string, AbortController>();

const MAX_BACKOFF_MS = 15_000;
// Reconnects in a row with no newly extracted page before the watch gives up.
// Unbounded, an open tab kept re-opening the stream (and re-queueing the
// extraction job behind it) for as long as the page stayed open.
const MAX_STALLED_RECONNECTS = 8;

export function isExtractionWatchActive(documentId: string): boolean {
  return activeRuns.has(documentId);
}

export function stopExtractionWatch(documentId: string): void {
  const controller = activeRuns.get(documentId);
  if (!controller) return;
  activeRuns.delete(documentId);
  controller.abort();
}

export function startExtractionWatch(documentId: string): void {
  if (!documentId || activeRuns.has(documentId)) return;
  if (useDocumentStore.getState().extraction[documentId]?.done) return;

  const controller = new AbortController();
  activeRuns.set(documentId, controller);
  void run(documentId, controller.signal).finally(() => {
    if (activeRuns.get(documentId) === controller) {
      activeRuns.delete(documentId);
    }
  });
}

async function run(documentId: string, signal: AbortSignal): Promise<void> {
  let attempt = 0;
  let extractedSeen = extractedCount(documentId);
  while (!signal.aborted) {
    try {
      const body = await openExtractionStream(documentId, signal);
      await readEventStream<PageExtractionStreamEvent>(body, (event) => {
        if (event.event === "ping") return;
        useDocumentStore.getState().applyExtractionEvent(documentId, event);
        // Only a page that actually finished counts as progress. The snapshot
        // every new connection opens with does not.
        const extracted = extractedCount(documentId);
        if (extracted > extractedSeen) {
          extractedSeen = extracted;
          attempt = 0;
        }
      });
    } catch {
      // Connection failed or dropped — fall through to the retry delay.
    }

    if (signal.aborted || useDocumentStore.getState().extraction[documentId]?.done) {
      return;
    }
    if (attempt >= MAX_STALLED_RECONNECTS) {
      useDocumentStore.getState().applyExtractionEvent(documentId, {
        event: "error",
        data: { error: "Page extraction stalled." }
      });
      return;
    }
    await sleep(Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS), signal);
    attempt += 1;
  }
}

function extractedCount(documentId: string): number {
  return useDocumentStore.getState().extraction[documentId]?.extractedPages.length ?? 0;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
