/**
 * Chronicle stopgap backend — a single Netlify Function (v2) implementing the
 * REST API contract of backend/chronicle/main.py, backed by a Neon Postgres
 * table instead of Markdown files on a VM (docs/STOPGAP.md).
 *
 * Reachable through the netlify.toml rewrite /api/* → /.netlify/functions/api/*,
 * so the deployed frontend's same-origin default just works: no connection
 * screen, no VITE_API_BASE_URL, no CORS.
 *
 * Implemented (parity with the Python backend):
 *   health, auth (login/session/logout), notes list/create, note read/write,
 *   notes/tree, notes/rename, daily, quick-capture, backlinks, broken-links,
 *   related, stats.
 * Honestly not implemented (501 with an explanatory message):
 *   search, research, attachments, photographs — those arrive with the real
 *   Phase 2 backend (#2); the stopgap stores and syncs.
 */
import type { Context } from "@netlify/functions";
import { ApiFail, failResponse, jsonResponse, readJsonBody } from "./_lib/http.ts";
import {
  LOGIN_THROTTLE,
  PUBLIC_PATHS,
  authEnabled,
  clearedSessionCookie,
  issueToken,
  readSessionCookie,
  sessionDays,
  sessionSecret,
  sessionCookie,
  verifyPassword,
  verifyToken,
} from "./_lib/auth.ts";
import { requireStore, type Store } from "./_lib/store.ts";
import {
  MdError,
  createNote,
  ensureDailyNote,
  folderTree,
  listNotes,
  quickCapture,
  readNoteDetail,
  safeRelPath,
  todayIso,
  writeNote,
} from "./_lib/notes.ts";
import {
  backlinks,
  brokenLinks,
  outgoingLinks,
  relatedNotes,
  renameNote,
} from "./_lib/links.ts";
import { stats } from "./_lib/stats.ts";

export default async function handler(req: Request, context: Context) {
  return handleRequest({ store: requireStore(), req, context });
}

// The function is served at its default location /.netlify/functions/api and
// mapped there by the netlify.toml /api/* rewrite — no custom path needed.

// ---------------------------------------------------------------------------
// Router

function routePath(pathname: string): string {
  return pathname
    .replace(/^\/\.netlify\/functions\/api(?=\/|$)/, "")
    .replace(/^\/api(?=\/|$)/, "")
    .replace(/^\//, "")
    .replace(/\/+$/, "");
}

function clientIp(req: Request, context?: Context): string {
  const header =
    req.headers.get("x-nf-client-connection-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0] ??
    "";
  return header.trim() || context?.ip || "unknown";
}

async function notImplemented(what: string): Promise<Response> {
  return failResponse(
    501,
    `${what} is not part of the stopgap backend — it arrives with the full Phase 2 deployment (#2). Notes, quick capture and sync work; this does not, yet.`,
  );
}

/** Dispatch one request. Exported for the tests (netlify/functions/_lib). */
export async function handleRequest(options: {
  store: Store;
  req: Request;
  context?: Context;
}): Promise<Response> {
  const { store, req, context } = options;
  const url = new URL(req.url);
  const path = routePath(url.pathname);
  const query = url.searchParams;

  try {
    // --- public endpoints (mirrors auth.py PUBLIC_PATHS) -------------------
    if (path === "health" && req.method === "GET") {
      return jsonResponse({
        status: "ok",
        app: "Chronicle",
        version: "0.1.0-stopgap",
      });
    }

    if (path === "auth/session" && req.method === "GET") {
      // Auth configured → report the real session state. Not configured →
      // still ask for sign-in, so the gate (not an empty app) explains the
      // deployment problem via the login error message.
      const authenticated = authEnabled()
        ? Boolean(sessionSecret()) &&
          verifyToken(readSessionCookie(req.headers.get("cookie")), sessionSecret()!)
        : false;
      return jsonResponse({ auth_required: true, authenticated });
    }

    if (path === "auth/login" && req.method === "POST") {
      if (!authEnabled()) {
        throw new ApiFail(
          503,
          "this deployment has no password configured: set CHRONICLE_PASSWORD_HASH and CHRONICLE_SESSION_SECRET in the Netlify environment (docs/STOPGAP.md)",
        );
      }
      const ip = clientIp(req, context);
      if (!LOGIN_THROTTLE.allowed(ip)) {
        throw new ApiFail(
          429,
          "too many failed attempts; wait a few minutes",
          { "retry-after": "900" },
        );
      }
      const body = await readJsonBody<{ password?: unknown }>(req);
      if (typeof body.password !== "string") {
        throw new ApiFail(400, "password is required");
      }
      if (!verifyPassword(body.password)) {
        LOGIN_THROTTLE.registerFailure(ip);
        throw new ApiFail(401, "incorrect password");
      }
      const secret = sessionSecret();
      if (!secret) {
        throw new ApiFail(
          503,
          "CHRONICLE_SESSION_SECRET is required when authentication is enabled (openssl rand -hex 32)",
        );
      }
      const days = sessionDays();
      return jsonResponse(
        {
          auth_required: true,
          authenticated: true,
          expires_at: new Date(Date.now() + days * 86400000).toISOString(),
        },
        200,
        { "set-cookie": sessionCookie(issueToken(secret, days), days) },
      );
    }

    if (path === "auth/logout" && req.method === "POST") {
      return jsonResponse(
        { authenticated: false },
        200,
        { "set-cookie": clearedSessionCookie() },
      );
    }

    // --- everything else requires a session (a public URL must never serve
    // an open archive) -------------------------------------------------------
    if (!PUBLIC_PATHS.has(`/api/${path}`)) {
      if (!authEnabled()) {
        throw new ApiFail(
          503,
          "this deployment has no password configured: set CHRONICLE_PASSWORD_HASH and CHRONICLE_SESSION_SECRET in the Netlify environment (docs/STOPGAP.md)",
        );
      }
      const secret = sessionSecret();
      const token = readSessionCookie(req.headers.get("cookie"));
      if (!secret || !verifyToken(token, secret)) {
        return failResponse(401, "authentication required");
      }
    }

    switch (`${req.method} ${path}`) {
      case "GET notes":
        return jsonResponse(await listNotes(store));

      case "POST notes": {
        const body = await readJsonBody<{
          path?: unknown;
          content?: unknown;
          meta?: unknown;
        }>(req);
        if (typeof body.path !== "string" || body.path === "") {
          throw new ApiFail(400, "path is required");
        }
        const content = typeof body.content === "string" ? body.content : "";
        const meta =
          body.meta && typeof body.meta === "object" && !Array.isArray(body.meta)
            ? (body.meta as Record<string, unknown>)
            : null;
        return jsonResponse(
          await createNote(store, safeRelPath(body.path), content, meta),
          200,
        );
      }

      case "GET notes/tree":
        return jsonResponse(folderTree(await store.list()));

      case "POST notes/rename": {
        const body = await readJsonBody<{
          old_path?: unknown;
          new_path?: unknown;
        }>(req);
        if (typeof body.old_path !== "string" || typeof body.new_path !== "string") {
          throw new ApiFail(400, "old_path and new_path are required");
        }
        const result = await renameNote(
          store,
          safeRelPath(body.old_path),
          safeRelPath(body.new_path),
        );
        // The frontend reads notesWithUpdatedLinks; Python sends snake_case.
        // Both, so the UI works today and parity stays exact.
        return jsonResponse({
          path: result.path,
          notes_with_updated_links: result.notes_with_updated_links,
          notesWithUpdatedLinks: result.notes_with_updated_links,
        });
      }

      case "GET note": {
        const notePath = query.get("path");
        if (!notePath) throw new ApiFail(400, "path is required");
        const rel = safeRelPath(notePath);
        return jsonResponse(
          await readNoteDetail(store, rel, await backlinks(store, rel)),
        );
      }

      case "PUT note": {
        const body = await readJsonBody<{
          path?: unknown;
          content?: unknown;
          expected_updated?: unknown;
        }>(req);
        if (typeof body.path !== "string" || typeof body.content !== "string") {
          throw new ApiFail(400, "path and content are required");
        }
        const expected =
          typeof body.expected_updated === "string" ? body.expected_updated : null;
        return jsonResponse(
          await writeNote(store, safeRelPath(body.path), body.content, expected),
        );
      }

      case "GET daily": {
        const date = query.get("date");
        const day = date && /^\d{4}-\d{2}-\d{2}$/.test(date)
          ? date
          : todayIso();
        const rel = await ensureDailyNote(store, day);
        return jsonResponse(
          await readNoteDetail(store, rel, await backlinks(store, rel)),
        );
      }

      case "POST quick-capture": {
        const body = await readJsonBody<{
          text?: unknown;
          destination?: unknown;
          client_date?: unknown;
          client_time?: unknown;
        }>(req);
        if (typeof body.text !== "string") {
          throw new ApiFail(400, "text is required");
        }
        return jsonResponse(
          await quickCapture(store, {
            text: body.text,
            destination:
              typeof body.destination === "string" && body.destination !== ""
                ? body.destination
                : null,
            client_date: typeof body.client_date === "string" ? body.client_date : null,
            client_time: typeof body.client_time === "string" ? body.client_time : null,
          }),
        );
      }

      case "GET backlinks": {
        const notePath = query.get("path");
        if (!notePath) throw new ApiFail(400, "path is required");
        const rel = safeRelPath(notePath);
        if (!(await store.get(rel))) {
          throw new ApiFail(404, `note not found: ${rel}`);
        }
        return jsonResponse(await backlinks(store, rel));
      }

      case "GET broken-links":
        return jsonResponse(await brokenLinks(store));

      case "GET related": {
        const notePath = query.get("path");
        if (!notePath) throw new ApiFail(400, "path is required");
        const rel = safeRelPath(notePath);
        if (!(await store.get(rel))) {
          throw new ApiFail(404, `note not found: ${rel}`);
        }
        return jsonResponse({
          outgoing: await outgoingLinks(store, rel),
          related: await relatedNotes(store, rel),
        });
      }

      case "GET stats":
        return jsonResponse(await stats(store, todayIso()));

      case "GET search":
        return notImplemented("Search");

      case "GET research":
      case "GET config":
        return notImplemented("Research mode");

      case "GET attachments":
      case "POST attachments":
      case "GET attachment":
      case "GET photo":
      case "GET photo/thumb":
      case "GET photos":
      case "GET photos/status":
      case "GET photos/similar":
      case "GET photos/search":
      case "POST photos/rebuild":
      case "POST photos/import/takeout":
      case "POST photos/import/takeout-upload":
        return notImplemented("Photographs and attachments");

      default:
        return failResponse(404, "Not found");
    }
  } catch (error) {
    if (error instanceof ApiFail) {
      return failResponse(error.status, error.message, error.headers);
    }
    if (error instanceof MdError) {
      return failResponse(error.status, error.message);
    }
    console.error("chronicle stopgap: unhandled error", error);
    return failResponse(500, "internal server error");
  }
}
