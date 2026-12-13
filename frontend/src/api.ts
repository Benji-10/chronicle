import type { Backlink, NoteDetail, NoteInfo, SearchHit, TreeNode } from "./types";

/**
 * Base URL of the Chronicle backend (spec v1.1 §3.2). Empty string means
 * same origin, which covers:
 *  - local development (the Vite dev server proxies /api to the backend)
 *  - single-process mode (the backend serves the built frontend itself)
 * When the frontend is deployed separately (e.g. Netlify), set
 * VITE_API_BASE_URL to the backend's HTTPS origin at build time. This is the
 * single boundary that lets the backend move without frontend changes.
 */
export const API_BASE = (
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? ""
).replace(/\/+$/, "");

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Credentials are included so the API can require authentication once it is
  // deployed (Phase 2); same-origin requests are unaffected.
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: "include",
  });
  if (!response.ok) {
    let detail = response.statusText;
    const body = (await response.json().catch(() => null)) as {
      detail?: unknown;
    } | null;
    if (body && typeof body.detail === "string") {
      detail = body.detail;
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

export const api = {
  health: () =>
    request<{ status: string; app: string; version: string }>(
      "/api/health"
    ),
  notes: () => request<NoteInfo[]>("/api/notes"),
  tree: () => request<TreeNode>("/api/notes/tree"),
  note: (path: string) =>
    request<NoteDetail>(`/api/note?path=${encodeURIComponent(path)}`),
  daily: (dateIso: string) =>
    request<NoteDetail>(`/api/daily?date=${encodeURIComponent(dateIso)}`),
  saveNote: (path: string, content: string) =>
    request<{ path: string; updated: string }>(
      "/api/note",
      jsonInit("PUT", { path, content }),
    ),
  createNote: (path: string, content = "", meta?: Record<string, unknown>) =>
    request<{ path: string; id: string }>(
      "/api/notes",
      jsonInit("POST", { path, content, meta: meta ?? null }),
    ),
  renameNote: (oldPath: string, newPath: string) =>
    request<{ path: string; notesWithUpdatedLinks: number }>(
      "/api/notes/rename",
      jsonInit("POST", { old_path: oldPath, new_path: newPath }),
    ),
  quickCapture: (text: string, destination?: string) =>
    request<{ path: string }>(
      "/api/quick-capture",
      jsonInit("POST", { text, destination: destination ?? null }),
    ),
  backlinks: (path: string) =>
    request<Backlink[]>(`/api/backlinks?path=${encodeURIComponent(path)}`),
  search: (query: string) =>
    request<SearchHit[]>(`/api/search?q=${encodeURIComponent(query)}`),
};
