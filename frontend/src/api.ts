import type {
  AiStatus,
  ArchiveStats,
  Backlink,
  BrokenLink,
  ChatCitation,
  ChatResponse,
  GraphData,
  MediaPhoto,
  MediaPhotoDetail,
  MediaStatus,
  NoteDetail,
  NoteInfo,
  PhotoSearchResult,
  RelatedResult,
  ResearchJob,
  SearchHit,
  TakeoutImportResult,
  TreeNode,
} from "./types";

/**
 * Base URL of the Chronicle backend (spec v1.1 §3.2). Resolved at runtime,
 * first match wins:
 *  1. a user-set origin in localStorage — written by the in-app connection
 *     screen, so a deployed frontend (e.g. Netlify) can be pointed at any
 *     reachable backend without a rebuild
 *  2. VITE_API_BASE_URL from the build environment
 *  3. "" (same origin): local development (the Vite dev server proxies /api
 *     to the backend) or single-process mode (the backend serves the built
 *     frontend itself)
 * This is the single boundary that lets the backend move without frontend
 * changes — before the cloud VM exists, the connection screen can point the
 * deployed PWA at a backend running on the user's own machine.
 */
const STORAGE_KEY = "chronicle-api-base";
const API_BASE_EVENT = "chronicle:api-base-change";

function normaliseBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function readStoredBase(): string {
  try {
    return normaliseBase(localStorage.getItem(STORAGE_KEY) ?? "");
  } catch {
    return "";
  }
}

function envBase(): string {
  return normaliseBase(
    (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "",
  );
}

/** The API origin every request currently uses ("" = same origin). */
export function apiBase(): string {
  return readStoredBase() || envBase();
}

/** Where the current API origin came from — shown by the connection screen. */
export function apiBaseSource(): "user" | "build" | "same-origin" {
  if (readStoredBase()) return "user";
  if (envBase()) return "build";
  return "same-origin";
}

/**
 * Point the app at a different API origin. Persisted locally, so no rebuild
 * is needed; dispatches an event the app root listens for to re-probe the
 * session against the new origin.
 */
export function setApiBase(url: string): void {
  const value = normaliseBase(url);
  if (value && !/^https?:\/\//i.test(value)) {
    throw new Error("The API origin must start with http:// or https://");
  }
  localStorage.setItem(STORAGE_KEY, value);
  window.dispatchEvent(new Event(API_BASE_EVENT));
}

/** Forget the user-set origin; fall back to the build-time default. */
export function clearApiBase(): void {
  localStorage.removeItem(STORAGE_KEY);
  window.dispatchEvent(new Event(API_BASE_EVENT));
}

/** Subscribe to API-origin changes (the app root re-probes the session). */
export function onApiBaseChange(listener: () => void): () => void {
  window.addEventListener(API_BASE_EVENT, listener);
  return () => window.removeEventListener(API_BASE_EVENT, listener);
}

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
  "Cannot reach the Chronicle API. It may not be running, or no API origin is connected for this build — use the connection settings to point it at your backend.";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Credentials are included so the API can require authentication once it is
  // deployed (Phase 2); same-origin requests are unaffected.
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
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
  // A Chronicle API answer is always JSON — including its errors. Any HTML
  // response (200 SPA fallback, 404 page, 502 proxy page…) means this origin
  // is not the API, regardless of status: classify as protocol, so static
  // hosts and misrouted proxies are all reported the same friendly way.
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ApiError(UNREACHABLE, "protocol");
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
  try {
    return (await response.json()) as T;
  } catch {
    // Content-Type claimed JSON but the body is not JSON (e.g. an HTML
    // error page from a proxy): never leak a raw SyntaxError to the UI.
    throw new ApiError(UNREACHABLE, "protocol");
  }
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * fetch for LLM-backed endpoints: they can legitimately take many seconds,
 * so the abort signal only catches stuck requests (the function itself
 * answers with a clean JSON error inside its own ~9 s budget), and proxy
 * error pages (502/504) from the platform's function limit get honest
 * wording instead of the generic network message.
 */
async function slowFetch(path: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      ...init,
      credentials: "include",
      signal: AbortSignal.timeout(45000),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new ApiError(
        "The request is taking unusually long — try again, or rephrase.",
        "network",
      );
    }
    throw new ApiError(UNREACHABLE, "network");
  }
  if (response.status === 502 || response.status === 504) {
    const parsed = (await response.json().catch(() => null)) as {
      detail?: unknown;
    } | null;
    const detail =
      parsed && typeof parsed.detail === "string"
        ? parsed.detail
        : "The AI request took too long and was cut off — try again.";
    throw new ApiError(detail, "http", response.status);
  }
  if (response.status === 401) {
    throw new ApiError("Not signed in.", "auth", 401);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ApiError(UNREACHABLE, "protocol");
  }
  return response;
}

/** Read a slowFetch response as JSON, mapping non-2xx to ApiError. */
async function parseJsonBody<T>(
  response: Response,
  validate: (body: unknown) => boolean,
): Promise<T> {
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      detail?: unknown;
    } | null;
    const detail =
      body && typeof body.detail === "string" ? body.detail : `HTTP ${response.status}`;
    throw new ApiError(detail, "http", response.status);
  }
  const parsed = (await response.json().catch(() => null)) as unknown;
  if (!validate(parsed)) {
    throw new ApiError(UNREACHABLE, "protocol");
  }
  return parsed as T;
}

/**
 * Probe a candidate API origin with /api/health — used by the connection
 * screen's Test button *before* the origin is saved. On success returns the
 * health payload; on failure throws an ApiError with a message that helps
 * distinguish "not running" from "running but CORS-blocked".
 */
export async function probeOrigin(
  origin: string,
): Promise<{ status: string; app: string; version: string }> {
  const base = normaliseBase(origin);
  let response: Response;
  try {
    response = await fetch(`${base}/api/health`, { credentials: "omit" });
  } catch {
    throw new ApiError(
      `No response from ${base}. If the backend is running there, it may be blocking this page's origin (${
        window.location.origin
      }) — add it to CHRONICLE_CORS_ORIGINS on the backend.`,
      "network",
    );
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok || !contentType.toLowerCase().includes("application/json")) {
    throw new ApiError(
      `${base} answered, but not with the Chronicle API (HTTP ${response.status}).`,
      "protocol",
    );
  }
  try {
    return (await response.json()) as { status: string; app: string; version: string };
  } catch {
    throw new ApiError(
      `${base} answered, but not with the Chronicle API.`,
      "protocol",
    );
  }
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
  /** Delete a note (DELETE /api/note?path=…). Links to it stay as text. */
  deleteNote: (path: string) =>
    request<{ path: string }>(
      `/api/note?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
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
  /** Every note as a node, every resolved wikilink as an edge (graph view). */
  graph: () => request<GraphData>("/api/graph"),
  search: (query: string) =>
    request<SearchHit[]>(`/api/search?q=${encodeURIComponent(query)}`),
  /** Which AI capabilities the backend has configured (gates the UI). */
  aiStatus: () => request<AiStatus>("/api/ai/status"),
  /**
   * AI retouch (POST /api/ai/retouch): the server rewrites the entry body
   * through an OpenAI-compatible provider. Kept out of request() because
   * LLM calls are slow: the long timeout and the platform's function
   * timeout need their own error wording, not the generic network message.
   */
  retouch: async (text: string): Promise<{ text: string; model: string | null }> => {
    let response: Response;
    try {
      response = await fetch(`${apiBase()}/api/ai/retouch`, {
        ...jsonInit("POST", { text }),
        // Retouches finish in a few seconds; 45 s only catches a stuck
        // request (the function itself gives up at ~9 s with a JSON error).
        signal: AbortSignal.timeout(45000),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "TimeoutError") {
        throw new ApiError(
          "The retouch is taking unusually long — try again, or shorten the entry.",
          "network",
        );
      }
      throw new ApiError(UNREACHABLE, "network");
    }
    if (response.status === 502 || response.status === 504) {
      // A cut-off function (Netlify's synchronous limit) answers with a
      // proxy error page, not the API's JSON — translate for the user.
      const parsed = (await response.json().catch(() => null)) as {
        detail?: unknown;
      } | null;
      const detail =
        parsed && typeof parsed.detail === "string"
          ? parsed.detail
          : "The AI rewrite took too long and was cut off — try again, or shorten the entry.";
      throw new ApiError(detail, "http", response.status);
    }
    if (response.status === 401) {
      throw new ApiError("Not signed in.", "auth", 401);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      throw new ApiError(UNREACHABLE, "protocol");
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        detail?: unknown;
        text?: unknown;
      } | null;
      const detail =
        body && typeof body.detail === "string" ? body.detail : `HTTP ${response.status}`;
      throw new ApiError(detail, "http", response.status);
    }
    const parsed = (await response.json().catch(() => null)) as {
      text?: unknown;
      model?: unknown;
    } | null;
    if (!parsed || typeof parsed.text !== "string") {
      throw new ApiError(UNREACHABLE, "protocol");
    }
    return {
      text: parsed.text,
      model: typeof parsed.model === "string" ? parsed.model : null,
    };
  },
  /**
   * AI chat (POST /api/ai/chat): retrieval-grounded answers over the
   * archive, with citations linking back to their notes. Kept out of
   * request() because LLM calls are slow — the long timeout and the
   * platform's function timeout need their own error wording.
   */
  chat: async (
    message: string,
    history: { role: "user" | "assistant"; content: string }[] = [],
  ): Promise<ChatResponse> => {
    const response = await slowFetch("/api/ai/chat", jsonInit("POST", {
      message,
      history,
    }));
    return parseJsonBody<ChatResponse>(
      response,
      (body) => typeof (body as ChatResponse).reply === "string",
    );
  },
  /**
   * The retrieval half of chat (POST /api/ai/chat/sources): the numbered
   * sources a question will be answered from, before — and independently
   * of — the LLM reply. slowFetch too: a busy embeddings provider can
   * make even retrieval take seconds (it falls back to keyword there).
   */
  chatSources: async (message: string): Promise<ChatCitation[]> => {
    const response = await slowFetch(
      "/api/ai/chat/sources",
      jsonInit("POST", { message }),
    );
    const parsed = await parseJsonBody<{ citations: ChatCitation[] }>(
      response,
      (body) => Array.isArray((body as { citations?: unknown }).citations),
    );
    return parsed.citations;
  },
  /** Research mode (spec §6.4): durable jobs — create, step, cancel, list. */
  researchCreate: async (query: string, includeWeb: boolean): Promise<ResearchJob> => {
    const response = await slowFetch("/api/research", jsonInit("POST", {
      query,
      include_web: includeWeb,
    }));
    return parseJsonBody<ResearchJob>(
      response,
      (body) => typeof (body as ResearchJob).id === "string",
    );
  },
  /** Advance a research job by one unit of work (the runner loop). */
  researchStep: async (id: string): Promise<ResearchJob> => {
    const response = await slowFetch(
      `/api/research/jobs/${encodeURIComponent(id)}/step`,
      jsonInit("POST", {}),
    );
    return parseJsonBody<ResearchJob>(
      response,
      (body) => typeof (body as ResearchJob).id === "string",
    );
  },
  /** Cancel a running job (or dismiss a finished one). */
  researchCancel: (id: string) =>
    request<{ cancelled: boolean }>(
      `/api/research/jobs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  /** Recent research jobs (the panel reopens or resumes one). */
  researchJobs: () =>
    request<{ jobs: ResearchJob[] }>("/api/research/jobs"),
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
      response = await fetch(`${apiBase()}/api/attachments`, {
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
    `${apiBase()}/api/attachment?path=${encodeURIComponent(path)}`,
  /**
   * The photo API returns URL fragments like "/api/attachment?path=…";
   * the deployed frontend may live on another origin, so prefix the base.
   */
  mediaUrl: (url: string) => `${apiBase()}${url}`,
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
      response = await fetch(`${apiBase()}/api/photos/import/takeout-upload`, {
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
