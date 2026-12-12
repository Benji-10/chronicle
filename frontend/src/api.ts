import type { Backlink, NoteDetail, NoteInfo, SearchHit, TreeNode } from "./types";

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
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
  health: () => request<{ status: string; archiveRoot: string }>("/api/health"),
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
