import { api, ApiError } from "./api";

/**
 * Offline capture queue (spec §5.6): quick captures made while the backend
 * is unreachable are stored locally and replayed automatically once
 * connectivity returns. Quick captures are append-only, so replaying them is
 * conflict-free by design.
 *
 * localStorage is deliberately sufficient: entries are short text snippets,
 * and anything richer (offline editing) is out of scope for Phase 4.
 */

export interface QueuedCapture {
  id: string;
  text: string;
  destination: string;
  /** Device-local date (YYYY-MM-DD) and time (HH:MM) at capture time. */
  clientDate: string;
  clientTime: string;
  queuedAt: string;
}

const KEY = "chronicle-capture-queue";

type Listener = (count: number) => void;
const listeners = new Set<Listener>();

function read(): QueuedCapture[] {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as QueuedCapture[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function write(items: QueuedCapture[]): void {
  localStorage.setItem(KEY, JSON.stringify(items));
  const count = items.length;
  listeners.forEach((listener) => listener(count));
}

export function localDateIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate(),
  ).padStart(2, "0")}`;
}

export function localTimeHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(
    now.getMinutes(),
  ).padStart(2, "0")}`;
}

export function queuedCount(): number {
  return read().length;
}

/** All queued captures, oldest first — shown by the offline queue viewer. */
export function queuedItems(): QueuedCapture[] {
  return read();
}

/** Drop a single queued capture (the offline queue viewer's delete button). */
export function removeQueued(id: string): void {
  write(read().filter((item) => item.id !== id));
}

export function enqueue(
  entry: Omit<QueuedCapture, "id" | "queuedAt">,
): QueuedCapture {
  const item: QueuedCapture = {
    ...entry,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    queuedAt: new Date().toISOString(),
  };
  write([...read(), item]);
  return item;
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface DrainResult {
  synced: number;
  /** Dropped because the server rejected them permanently (e.g. destination deleted). */
  dropped: number;
}

/**
 * Replay queued captures in order. Stops at the first transient failure
 * (offline again, session expired, server error) and keeps the remainder;
 * permanently rejected entries are dropped so they cannot poison the queue.
 */
export async function drainQueue(): Promise<DrainResult> {
  let synced = 0;
  let dropped = 0;
  for (const item of read()) {
    try {
      await api.quickCapture(
        item.text,
        item.destination || undefined,
        item.clientDate,
        item.clientTime,
      );
      removeQueued(item.id);
      synced += 1;
    } catch (err) {
      const permanent =
        err instanceof ApiError &&
        err.kind === "http" &&
        (err.status === 400 || err.status === 404 || err.status === 409);
      if (permanent) {
        removeQueued(item.id);
        dropped += 1;
        continue;
      }
      // Offline again, not signed in, or a server hiccup: keep the rest.
      break;
    }
  }
  return { synced, dropped };
}
