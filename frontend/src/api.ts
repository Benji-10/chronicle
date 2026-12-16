import type {
  ArchiveStats,
  Backlink,
  BrokenLink,
  MediaPhoto,
  MediaPhotoDetail,
  MediaStatus,
  NoteDetail,
  NoteInfo,
  PhotoSearchResult,
  RelatedResult,
  ResearchResult,
  SearchHit,
  TakeoutImportResult,
  TreeNode,
} from "./types";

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

/** Error classifications the UI can react to (e.g. the Phase 2 sign-in gate). */
export type ApiErrorKind = "network" | "auth" | "http" | "protocol";

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;

  constructor(message: string, kind: ApiErrorKind, status?: number) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

const UNREACHABLE =
  "Cannot reach the Chronicle API. It may not be running, or VITE_API_BASE_URL is not set for this deployment.";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Credentials are included so the API can require authentication once it is
  // deployed (Phase 2); same-origin requests are unaffected.
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "include",
    });
  } catch {
    // fetch() itself failed: DNS, connection refused, blocked preflight…
    throw new ApiError(UNREACHABLE, "network");
  }
  if (response.status === 401) {
    throw new ApiError("Not signed in.", "auth", 401);
  }
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    const body = (await response.json().catch(() => null)) as {
      detail?: unknown;
    } | null;
    if (body && typeof body.detail === "string") {
      detail = body.detail;
    }
    throw new ApiError(detail, "http", response.status);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    // Typical case: an SPA fallback served index.html for an /api path
    // because no backend lives at this origin.
    throw new ApiError(UNREACHABLE, "protocol");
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
  authSession: () =>
    request<{ auth_required: boolean; authenticated: boolean }>(
      "/api/auth/session"
    ),
  authLogin: (password: string) =>
    request<{ authenticated: boolean; expires_at?: string }>(
      "/api/auth/login",
      jsonInit("POST", { password })
    ),
  authLogout: () =>
    request<{ authenticated: boolean }>(
      "/api/auth/logout",
      jsonInit("POST", {})
    ),
  notes: () => request<NoteInfo[]>("/api/notes"),
  tree: () => request<TreeNode>("/api/notes/tree"),
  note: (path: string) =>
    request<NoteDetail>(`/api/note?path=${encodeURIComponent(path)}`),
  daily: (dateIso: string) =>
    request<NoteDetail>(`/api/daily?date=${encodeURIComponent(dateIso)}`),
  saveNote: (path: string, content: string, expectedUpdated?: string) =>
    request<{ path: string; updated: string }>("/api/note", {
      ...jsonInit("PUT", {
        path,
        content,
        expected_updated: expectedUpdated ?? null,
      }),
    }),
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
  quickCapture: (
    text: string,
    destination?: string,
    clientDate?: string,
    clientTime?: string,
  ) =>
    request<{ path: string }>("/api/quick-capture", {
      ...jsonInit("POST", {
        text,
        destination: destination ?? null,
        client_date: clientDate ?? null,
        client_time: clientTime ?? null,
      }),
    }),
  backlinks: (path: string) =>
    request<Backlink[]>(`/api/backlinks?path=${encodeURIComponent(path)}`),
  brokenLinks: () => request<BrokenLink[]>("/api/broken-links"),
  related: (path: string) =>
    request<RelatedResult>(`/api/related?path=${encodeURIComponent(path)}`),
  stats: () => request<ArchiveStats>("/api/stats"),
  search: (query: string) =>
    request<SearchHit[]>(`/api/search?q=${encodeURIComponent(query)}`),
  /** Research mode (spec §6.4): evidence-first answers with citations. */
  research: (query: string) =>
    request<ResearchResult>(
      `/api/research?q=${encodeURIComponent(query)}`,
    ),
  /**
   * Upload a binary attachment (multipart). Kept out of request() because
   * request() is JSON-only. Returns the stored path and its kind, which the
   * caller turns into an Obsidian-compatible embed link in the note.
   */
  uploadAttachment: async (
    file: File,
  ): Promise<{ path: string; kind: "image" | "document" | "other" }> => {
    const body = new FormData();
    body.append("file", file);
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/api/attachments`, {
        method: "POST",
        body,
        credentials: "include",
      });
    } catch {
      throw new ApiError(UNREACHABLE, "network");
    }
    if (response.status === 401) {
      throw new ApiError("Not signed in.", "auth", 401);
    }
    const parsed = (await response.json().catch(() => null)) as {
      path?: string;
      kind?: string;
      detail?: unknown;
    } | null;
    if (!response.ok) {
      const detail =
        parsed && typeof parsed.detail === "string"
          ? parsed.detail
          : `HTTP ${response.status}`;
      throw new ApiError(detail, "http", response.status);
    }
    if (!parsed || typeof parsed.path !== "string" || !parsed.kind) {
      throw new ApiError(UNREACHABLE, "protocol");
    }
    return parsed as { path: string; kind: "image" | "document" | "other" };
  },
  /** Authenticated URL for serving a stored attachment (img src etc.). */
  attachmentUrl: (path: string) =>
    `${API_BASE}/api/attachment?path=${encodeURIComponent(path)}`,
  /**
   * The photo API returns URL fragments like "/api/attachment?path=…";
   * the deployed frontend may live on another origin, so prefix API_BASE.
   */
  mediaUrl: (url: string) => `${API_BASE}${url}`,
  /** Photograph listing (spec §7.3): date-based retrieval with a range. */
  photos: (params?: { date?: string; range?: number; limit?: number }) => {
    const search = new URLSearchParams();
    if (params?.date) search.set("date_iso", params.date);
    if (params?.range !== undefined) search.set("range", String(params.range));
    if (params?.limit !== undefined) search.set("limit", String(params.limit));
    const suffix = search.size ? `?${search.toString()}` : "";
    return request<{ photos: MediaPhoto[]; total: number }>(`/api/photos${suffix}`);
  },
  photo: (path: string) =>
    request<MediaPhotoDetail>(`/api/photo?path=${encodeURIComponent(path)}`),
  photoStatus: () => request<MediaStatus>("/api/photos/status"),
  similarPhotos: (path: string, limit = 12) =>
    request<MediaPhoto[]>(
      `/api/photos/similar?path=${encodeURIComponent(path)}&limit=${limit}`,
    ),
  photoSearch: (query: string) =>
    request<PhotoSearchResult>(
      `/api/photos/search?q=${encodeURIComponent(query)}`,
    ),
  rebuildPhotos: () =>
    request<{ added: number; updated: number; removed: number }>(
      "/api/photos/rebuild",
      jsonInit("POST", {}),
    ),
  /** Import a Takeout export already on the server (folder or zip path). */
  importTakeout: (sourcePath: string, copyFiles: boolean) =>
    request<TakeoutImportResult>("/api/photos/import/takeout", {
      ...jsonInit("POST", { source_path: sourcePath, copy_files: copyFiles }),
    }),
  /** Upload and import a Takeout .zip from the browser (streamed server-side). */
  importTakeoutUpload: async (file: File): Promise<TakeoutImportResult> => {
    const body = new FormData();
    body.append("file", file);
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/api/photos/import/takeout-upload`, {
        method: "POST",
        body,
        credentials: "include",
      });
    } catch {
      throw new ApiError(UNREACHABLE, "network");
    }
    const parsed = (await response.json().catch(() => null)) as
      | TakeoutImportResult
      | { detail?: unknown }
      | null;
    if (!response.ok) {
      const detail =
        parsed && typeof (parsed as { detail?: unknown }).detail === "string"
          ? ((parsed as { detail: string }).detail)
          : `HTTP ${response.status}`;
      throw new ApiError(detail, "http", response.status);
    }
    if (!parsed || typeof (parsed as TakeoutImportResult).imported !== "number") {
      throw new ApiError(UNREACHABLE, "protocol");
    }
    return parsed as TakeoutImportResult;
  },
};
