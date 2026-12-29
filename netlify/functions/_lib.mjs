/**
 * Chronicle — Neon-backed notes API on Netlify Functions (spec v1.1 §3.2/§3.3).
 *
 * This module is the portable core of the Functions backend: the same
 * API contract as the Python backend (backend/chronicle), with notes
 * stored as Markdown rows in Neon Postgres instead of files on a VM.
 * It has no Netlify-specific imports so the test suite (test/functions)
 * can exercise it end to end against an in-memory repository.
 *
 * Deliberate divergences from the Python backend, both fail-closed
 * because this deployment is public by definition:
 *  - Authentication is REQUIRED. The Python backend stays open until a
 *    password variable is set (the localhost default, spec §8); here an
 *    unconfigured deployment answers 401 with setup guidance instead of
 *    serving notes to anyone with the link.
 *  - Login throttling lives in Postgres (login_failures) so the counter
 *    survives serverless instance churn; Python throttles in memory.
 *
 * Not implemented here (501): attachments, photographs — they need the
 * full backend on the VM (see README). Research mode and the AI layer
 * (semantic search, chat) ARE implemented here (see docs/STOPGAP.md,
 * "AI capabilities").
 */

import {
  createHash,
  createHmac,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

export const APP_NAME = "Chronicle";
export const APP_VERSION = "0.1.0";
export const SESSION_COOKIE = "chronicle_session";
export const USER_ID = "chronicle"; // single user by design; Identity can subdivide later

const TOKEN_VERSION = "v1";
const TOKEN_CONTEXT = "chronicle-session-v1";
const TOKEN_LEEWAY_SECONDS = 60;
const SCRYPT_DKLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const THROTTLE_WINDOW_SECONDS = 900;
const THROTTLE_MAX_FAILURES = 10;
const SYSTEM_PREFIX = "System/";

// Paths reachable without a session — mirrors auth.PUBLIC_PATHS in Python.
const PUBLIC_PATHS = new Set([
  "/health",
  "/auth/login",
  "/auth/session",
  "/auth/logout",
]);

// API surface intentionally answered with 501 (needs the full backend).
const NOT_IMPLEMENTED_PREFIXES = [
  "/photos",
  "/photo",
  "/attachments",
  "/attachment",
];

const WIKILINK_RE = /\[\[([^\[\]|]+?)(?:\|([^\[\]]+?))?\]\]/g;
const OPEN_FRONTMATTER_RE = /^---[ \t]*\n/;
const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n?/;
const CLIENT_TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

/** Error carrying an HTTP status and a `detail` message, like FastAPI. */
export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} detail
   * @param {Record<string, string>} headers
   */
  constructor(status, detail, headers = {}) {
    super(detail);
    this.status = status;
    this.detail = detail;
    this.headers = headers;
  }
}

// ---------------------------------------------------------------------------
// Environment (names are looked up case-insensitively, so DATABASE_URL,
// database_url and Database_Url all work — Netlify UI casing varies)

/** Case-insensitive environment lookup. */
export function envValue(env, name) {
  if (!env || typeof env !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

function trimmed(env, name) {
  const value = envValue(env, name);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Auth configuration from environment variables — same variable names and
 * semantics as the Python backend (backend/chronicle/auth.py), so a
 * CHRONICLE_PASSWORD_HASH generated with `python -m chronicle.auth`
 * works unchanged here.
 */
export function readAuthConfig(env) {
  const passwordHash = trimmed(env, "CHRONICLE_PASSWORD_HASH") || null;
  const password = trimmed(env, "CHRONICLE_PASSWORD") || null;
  const sessionSecret = trimmed(env, "CHRONICLE_SESSION_SECRET") || null;
  let sessionDays = parseInt(trimmed(env, "CHRONICLE_SESSION_DAYS") || "30", 10);
  if (!Number.isFinite(sessionDays) || sessionDays < 1) sessionDays = 30;
  const cookieSecure = trimmed(env, "CHRONICLE_COOKIE_SECURE") !== "0";
  const corsOrigins = trimmed(env, "CHRONICLE_CORS_ORIGINS")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return {
    passwordHash,
    password,
    sessionSecret,
    sessionDays,
    cookieSecure,
    corsOrigins,
    cronSecret: trimmed(env, "CHRONICLE_CRON_SECRET") || null,
    authEnabled: Boolean(passwordHash || password),
  };
}

// ---------------------------------------------------------------------------
// Password and token crypto (formats identical to the Python backend)

function timingSafeEqualStrings(a, b) {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

/** Verify `scrypt:N:r:p:salt_b64url:digest_b64url` as produced by Python. */
export function checkScryptHash(password, encoded) {
  const parts = String(encoded).split(":");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = parseInt(parts[1], 10);
  const r = parseInt(parts[2], 10);
  const p = parseInt(parts[3], 10);
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) return false;
  if (n <= 0 || r <= 0 || p <= 0 || n * r * p > 1024 * 1024 * 1024) return false;
  try {
    const salt = Buffer.from(parts[4], "base64url");
    const expected = Buffer.from(parts[5], "base64url");
    const digest = scryptSync(password, salt, SCRYPT_DKLEN, {
      N: n,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    return digest.length === expected.length && timingSafeEqual(digest, expected);
  } catch {
    return false;
  }
}

export function verifyPassword(candidate, config) {
  if (config.passwordHash) return checkScryptHash(candidate, config.passwordHash);
  if (config.password) return timingSafeEqualStrings(candidate, config.password);
  return false;
}

/** `v1.<exp>.<b64url hmac>` over "chronicle-session-v1|<exp>" — as in Python. */
export function issueToken(secret, days, nowSeconds) {
  const exp = Math.floor(nowSeconds + days * 86400);
  const sig = createHmac("sha256", secret)
    .update(`${TOKEN_CONTEXT}|${exp}`)
    .digest();
  return `${TOKEN_VERSION}.${exp}.${sig.toString("base64url")}`;
}

export function verifyToken(token, secret, nowSeconds) {
  if (!token || !secret) return false;
  const parts = String(token).split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return false;
  const exp = parseInt(parts[1], 10);
  if (!Number.isFinite(exp) || exp < nowSeconds - TOKEN_LEEWAY_SECONDS) return false;
  try {
    const sig = Buffer.from(parts[2], "base64url");
    const expected = createHmac("sha256", secret)
      .update(`${TOKEN_CONTEXT}|${exp}`)
      .digest();
    return sig.length === expected.length && timingSafeEqual(sig, expected);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Small helpers

export function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function getCookie(req, name) {
  const header = req.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return "";
}

/** Naive local timestamp `YYYY-MM-DDTHH:MM:SS` (UTC) — the Python format. */
export function nowIso(nowSeconds) {
  return new Date(nowSeconds * 1000).toISOString().slice(0, 19);
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function utcDay(nowSeconds) {
  const d = new Date(nowSeconds * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function isoOf(day) {
  return `${day.y}-${pad2(day.m)}-${pad2(day.d)}`;
}

/** Strict `YYYY-MM-DD` (Python date.fromisoformat) → day object or null. */
export function toDate(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    return null;
  }
  return { y, m, d };
}

function dayDiff(a, b) {
  // whole days between two calendar dates (both UTC-midnight)
  return Math.round(
    (Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000,
  );
}

function addDays(day, n) {
  const probe = new Date(Date.UTC(day.y, day.m - 1, day.d + n));
  return {
    y: probe.getUTCFullYear(),
    m: probe.getUTCMonth() + 1,
    d: probe.getUTCDate(),
  };
}

// ---------------------------------------------------------------------------
// Frontmatter — a YAML subset sufficient for Chronicle notes, plus the exact
// Python formatting for values Chronicle writes itself.

export function parseNote(text) {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return [{}, text];
  const meta = parseYamlBlock(match[1]);
  if (meta === null) return [{}, text];
  return [meta, text.slice(match[0].length)];
}

/** Flat mappings, block/flow lists, quoted scalars; null when unparsable. */
function parseYamlBlock(block) {
  const result = {};
  let currentListKey = null;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (line.startsWith("- ")) {
      if (currentListKey === null) return null;
      const list = result[currentListKey];
      if (Array.isArray(list)) list.push(scalar(line.slice(2).trim()));
      continue;
    }
    if (/^\s/.test(line)) return null; // nested maps: not Chronicle frontmatter
    const colon = line.indexOf(":");
    if (colon === -1) return null;
    const key = line.slice(0, colon).trim();
    if (!key) return null;
    const value = line.slice(colon + 1).trim();
    if (value === "") {
      currentListKey = key; // `key:` — may be followed by block-list items
      result[key] = [];
    } else {
      currentListKey = null;
      result[key] = scalar(value);
    }
  }
  return result;
}

function scalar(text) {
  if (/^'.*'$/s.test(text) || /^".*"$/s.test(text)) {
    return text.slice(1, -1);
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    return text
      .slice(1, -1)
      .split(",")
      .map((item) => (item.trim() ? scalar(item.trim()) : ""))
      .filter((item) => item !== "");
  }
  if (text === "null" || text === "~") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/.test(text)) return parseInt(text, 10);
  if (/^-?\d+\.\d+$/.test(text)) return parseFloat(text);
  return text;
}

function yamlScalar(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  const s = String(value);
  if (
    s === "" ||
    /[\n]/.test(s) ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(s) ||
    /:(\s|$)/.test(s) ||
    /^\s|\s$/.test(s) ||
    /^(true|false|null|~)$/i.test(s) ||
    /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

/** Same output shape as yaml.safe_dump(..., default_flow_style=False). */
export function dumpNote(meta, body) {
  const lines = [];
  for (const [key, value] of Object.entries(meta)) {
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const item of value) lines.push(`- ${yamlScalar(item)}`);
    } else {
      lines.push(`${key}: ${yamlScalar(value)}`);
    }
  }
  return `---\n${lines.join("\n")}\n---\n\n${body}`;
}

/**
 * Set the `updated:` line in frontmatter, preserving everything else
 * byte-for-byte (Python archive._patch_updated).
 */
export function patchUpdated(content, now) {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return `---\nupdated: ${now}\n---\n\n${content}`;
  const open = OPEN_FRONTMATTER_RE.exec(content);
  const start = open[0].length;
  const end = start + match[1].length;
  const block = match[1];
  const newBlock = /^updated:/m.test(block)
    ? block.replace(/^updated:.*$/m, `updated: ${now}`)
    : block.replace(/\n+$/, "") + `\nupdated: ${now}`;
  return content.slice(0, start) + newBlock + content.slice(end);
}

// ---------------------------------------------------------------------------
// Path and note-shape helpers (ports of archive.py)

/** Join and validate a note path, refusing escapes (archive.safe_join). */
export function safeRelPath(raw) {
  const rel = String(raw).trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = rel.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new HttpError(400, `path escapes the archive: '${raw}'`);
    }
  }
  return parts.join("/");
}

export function asList(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.map((item) => String(item));
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function pathStem(rel) {
  const base = rel.split("/").pop();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

export function noteTitle(rel, meta, body) {
  const heading = /^#\s+(.+?)\s*$/m.exec(body);
  if (heading) return heading[1];
  const aliases = asList(meta.aliases);
  if (aliases.length) return aliases[0];
  return pathStem(rel);
}

export function defaultType(rel) {
  const first = rel.split("/")[0];
  return first ? first.toLowerCase() : "note";
}

function noteType(meta, rel) {
  const type = meta.type;
  return String(
    type === null || type === undefined || type === "" ? defaultType(rel) : type,
  );
}

/** NoteInfo rows (archive.list_notes) from raw note rows. */
export function noteInfo(path, content) {
  const [meta, body] = parseNote(content);
  return {
    path,
    title: noteTitle(path, meta, body),
    type: noteType(meta, path),
    date: String(meta.date ?? ""),
    created: String(meta.created ?? ""),
    updated: String(meta.updated ?? ""),
    tags: asList(meta.tags),
    aliases: asList(meta.aliases),
    headings: noteHeadings(body),
  };
}

const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;

/**
 * ATX headings in order, skipping fenced code blocks
 * (archive.note_headings) — powers the editor's [[Note# autocomplete.
 */
export function noteHeadings(body) {
  const headings = [];
  let fenced = false;
  for (const line of body.split("\n")) {
    const stripped = line.replace(/^\s+/, "");
    if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const match = HEADING_RE.exec(line);
    if (match) headings.push(match[2].trim());
  }
  return headings;
}

/** Excerpt around [start, end) — archive._snippet. */
export function snippet(text, start, end, radius = 48) {
  const lo = Math.max(0, start - radius);
  const hi = Math.min(text.length, end + radius);
  const fragment = text.slice(lo, hi).replace(/\n/g, " ");
  const prefix = lo > 0 ? "…" : "";
  const suffix = hi < text.length ? "…" : "";
  return `${prefix}${fragment}${suffix}`.trim();
}

// ---------------------------------------------------------------------------
// Wikilinks (archive.py §Wikilinks)

export function normTarget(target) {
  let value = String(target).trim().replace(/\\/g, "/");
  if (value.toLowerCase().endsWith(".md")) value = value.slice(0, -3);
  return value;
}

/**
 * Split a wikilink target into [note, anchor] at the first "#" (Obsidian
 * syntax: [[Note#Heading]], nested #H1#H2, block [[Note#^id]], and
 * [[#Heading]] — a heading of the current note — with an empty note part).
 */
export function splitTarget(target) {
  const text = String(target).trim();
  const hash = text.indexOf("#");
  if (hash === -1) return [text, ""];
  return [text.slice(0, hash), text.slice(hash + 1)];
}

/** Index of the archive for link resolution (archive._build_index). */
export function buildIndex(notes) {
  const byPath = new Set();
  const byName = new Map();
  const byAlias = new Map();
  for (const { path, content } of notes) {
    const norm = normTarget(path);
    byPath.add(norm);
    const name = norm.split("/").pop();
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(norm);
    const [meta] = parseNote(content);
    for (const alias of asList(meta.aliases)) {
      if (!byAlias.has(alias)) byAlias.set(alias, norm);
    }
  }
  return { byPath, byName, byAlias };
}

/**
 * Resolve a wikilink target: exact path → alias → unique bare name.
 * Targets may carry an anchor ([[Note#Heading]], [[Note#^block]]): only the
 * note part resolves; [[#Heading]] resolves to source, the note holding
 * the link, so same-note heading links never read as broken.
 */
export function resolveTarget(target, index, source = null) {
  const [noteTarget] = splitTarget(target);
  if (!noteTarget) return source === null ? null : source;
  const norm = normTarget(noteTarget);
  if (index.byPath.has(norm)) return norm;
  if (index.byAlias.has(norm)) return index.byAlias.get(norm);
  const matches = index.byName.get(norm.split("/").pop()) ?? [];
  return matches.length === 1 ? matches[0] : null;
}

// ---------------------------------------------------------------------------
// Repositories — the only place that talks to a database. Handlers depend on
// this small interface, which the test suite fakes in memory.

/**
 * @param {{ query(text: string, params?: unknown[]): Promise<{rows: any[]}> }} db
 * @param {string} [userId]
 */
export function makeSqlRepo(db, userId = USER_ID) {
  let schemaPromise = null;
  const ready = () => (schemaPromise ??= ensureSchema(db, userId));
  // Separate bootstraps for the AI-side tables, created lazily so a database
  // without pgvector keeps serving every notes endpoint untouched.
  let vectorPromise = null;
  const vectorReady = () => (vectorPromise ??= ensureVectorSchema(db));
  let jobsPromise = null;
  const jobsReady = () => (jobsPromise ??= ensureJobsSchema(db));
  return {
    async listNotes() {
      await ready();
      const { rows } = await db.query(
        "select path, content from notes where user_id = $1 order by path",
        [userId],
      );
      return rows;
    },
    async getNote(path) {
      await ready();
      const { rows } = await db.query(
        "select path, content from notes where user_id = $1 and path = $2",
        [userId, path],
      );
      return rows[0] ?? null;
    },
    async insertNote(path, content) {
      await ready();
      await db.query(
        "insert into notes (user_id, path, content) values ($1, $2, $3)",
        [userId, path, content],
      );
    },
    async updateNote(path, content) {
      await ready();
      await db.query(
        "update notes set content = $3, updated = now() where user_id = $1 and path = $2",
        [userId, path, content],
      );
    },
    async renameNote(oldPath, newPath) {
      await ready();
      await db.query(
        "update notes set path = $3, updated = now() where user_id = $1 and path = $2",
        [userId, oldPath, newPath],
      );
    },
    async deleteNote(path) {
      await ready();
      await db.query(
        "delete from notes where user_id = $1 and path = $2",
        [userId, path],
      );
    },
    // --- semantic index (note_chunks, pgvector) ---------------------------
    async listChunkRows(path) {
      await vectorReady();
      const { rows } = await db.query(
        "select chunk_index, content, chunk_hash, embedding from note_chunks" +
          " where user_id = $1 and path = $2 order by chunk_index",
        [userId, path],
      );
      return rows.map((row) => ({
        chunk_index: row.chunk_index,
        content: row.content,
        chunk_hash: row.chunk_hash,
        embedding: parsePgVector(row.embedding),
      }));
    },
    async replaceChunks(path, rows) {
      await vectorReady();
      await db.query(
        "delete from note_chunks where user_id = $1 and path = $2",
        [userId, path],
      );
      for (const row of rows) {
        await db.query(
          "insert into note_chunks (user_id, path, chunk_index, content," +
            " chunk_hash, embedding) values ($1, $2, $3, $4, $5, $6::vector)",
          [
            userId,
            path,
            row.index,
            row.content,
            row.hash,
            row.embedding ? vectorLiteral(row.embedding) : null,
          ],
        );
      }
    },
    async deleteChunks(path) {
      await vectorReady();
      await db.query(
        "delete from note_chunks where user_id = $1 and path = $2",
        [userId, path],
      );
    },
    async renameChunks(oldPath, newPath) {
      await vectorReady();
      await db.query(
        "update note_chunks set path = $3 where user_id = $1 and path = $2",
        [userId, oldPath, newPath],
      );
    },
    // --- overnight indexing (index_pending) ------------------------------
    // The durable "needs work" set: every note mutation marks its path
    // before the save response returns; the background pass and the nightly
    // tick clear it once the note's chunks match its content again.
    async markPending(path, reason = "changed") {
      await ready();
      await db.query(
        "insert into index_pending (user_id, path, reason, since)" +
          " values ($1, $2, $3, now())" +
          " on conflict (user_id, path) do update set reason = excluded.reason",
        [userId, path, reason],
      );
    },
    async listPending(limit) {
      await ready();
      const { rows } = await db.query(
        "select path, reason from index_pending where user_id = $1" +
          " order by since, path limit $2",
        [userId, limit],
      );
      return rows;
    },
    async countPending() {
      await ready();
      const { rows } = await db.query(
        "select count(*)::int as count from index_pending where user_id = $1",
        [userId],
      );
      return rows[0].count;
    },
    async clearPending(path) {
      await ready();
      await db.query(
        "delete from index_pending where user_id = $1 and path = $2",
        [userId, path],
      );
    },
    /** Reconcile: any note with no chunk rows at all joins the set. */
    async markUnindexedNotesPending() {
      await vectorReady();
      await db.query(
        "insert into index_pending (user_id, path, reason, since)" +
          " select $1, n.path, 'changed', now() from notes n" +
          " where n.user_id = $1 and not exists (" +
          "  select 1 from note_chunks c" +
          "  where c.user_id = n.user_id and c.path = n.path" +
          " )" +
          " on conflict (user_id, path) do nothing",
        [userId],
      );
    },
    async countChunks() {
      await vectorReady();
      const { rows } = await db.query(
        "select count(*)::int as count from note_chunks" +
          " where user_id = $1 and embedding is not null",
        [userId],
      );
      return rows[0].count;
    },
    async searchChunksByVector(vector, limit) {
      await vectorReady();
      const { rows } = await db.query(
        "select path, chunk_index, content, 1 - (embedding <=> $1::vector) as sim" +
          " from note_chunks where user_id = $2 and embedding is not null" +
          " order by embedding <=> $1::vector limit $3",
        [vectorLiteral(vector), userId, limit],
      );
      return rows;
    },
    // --- research jobs (durable, serverless-safe stepping) ----------------
    async createResearchJob(job) {
      await jobsReady();
      await db.query(
        "insert into research_jobs (id, user_id, query, include_web, status," +
          " progress, plan, sources, report, error, attempts)" +
          " values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11)",
        [
          job.id,
          userId,
          job.query,
          job.include_web,
          job.status,
          JSON.stringify(job.progress ?? {}),
          job.plan === null || job.plan === undefined
            ? null
            : JSON.stringify(job.plan),
          JSON.stringify(job.sources ?? []),
          job.report ?? null,
          job.error ?? null,
          job.attempts ?? 0,
        ],
      );
    },
    async getResearchJob(id) {
      await jobsReady();
      const { rows } = await db.query(
        "select * from research_jobs where user_id = $1 and id = $2",
        [userId, id],
      );
      return rows[0] ?? null;
    },
    async updateResearchJob(id, patch) {
      await jobsReady();
      const columns = {
        status: "status",
        progress: "progress",
        plan: "plan",
        sources: "sources",
        report: "report",
        error: "error",
        attempts: "attempts",
        lease_expires_at: "lease_expires_at",
      };
      const sets = [];
      const params = [userId, id];
      let n = 3;
      for (const [key, column] of Object.entries(columns)) {
        if (!(key in patch)) continue;
        let value = patch[key];
        if (key === "progress" || key === "plan" || key === "sources") {
          value = value === null || value === undefined ? null : JSON.stringify(value);
          sets.push(`${column} = $${n}::jsonb`);
        } else if (key === "lease_expires_at") {
          value = value ? new Date(value).toISOString() : null;
          sets.push(`${column} = $${n}`);
        } else {
          sets.push(`${column} = $${n}`);
        }
        params.push(value);
        n += 1;
      }
      if (!sets.length) return;
      await db.query(
        `update research_jobs set ${sets.join(", ")}, updated_at = now()` +
          ` where user_id = $1 and id = $2`,
        params,
      );
    },
    async listResearchJobs(limit) {
      await jobsReady();
      const { rows } = await db.query(
        "select id, query, status, progress, report, error, created_at, updated_at" +
          " from research_jobs where user_id = $1 order by updated_at desc limit $2",
        [userId, limit],
      );
      return rows;
    },
    async deleteResearchJob(id) {
      await jobsReady();
      await db.query(
        "delete from research_jobs where user_id = $1 and id = $2",
        [userId, id],
      );
    },
    async countRecentFailures(ip, windowSeconds) {
      await ready();
      const { rows } = await db.query(
        "select count(*)::int as count from login_failures where ip = $1 and at > now() - make_interval(secs => $2)",
        [ip, windowSeconds],
      );
      return rows[0].count;
    },
    async recordLoginFailure(ip) {
      await ready();
      await db.query("insert into login_failures (ip) values ($1)", [ip]);
      await db.query(
        "delete from login_failures where at < now() - interval '1 hour'",
      );
    },
    async clearLoginFailures(ip) {
      await ready();
      await db.query("delete from login_failures where ip = $1", [ip]);
    },
  };
}

/**
 * Idempotent schema + first-run structure (mirrors init_archive's two Inbox
 * notes; folders are implicit in note paths here). One retry absorbs the rare
 * concurrent `create table if not exists` race between cold starts.
 */
async function ensureSchema(db, userId) {
  const ddl = [
    `create table if not exists notes (
      user_id  text not null default '${USER_ID}',
      path     text not null,
      content  text not null,
      created  timestamptz not null default now(),
      updated  timestamptz not null default now(),
      primary key (user_id, path)
    )`,
    "create index if not exists notes_updated_idx on notes (user_id, updated)",
    `create table if not exists login_failures (
      ip text not null,
      at timestamptz not null default now(),
      primary key (ip, at)
    )`,
    // The overnight-index "needs work" set (docs/STOPGAP.md, "Overnight
    // indexing"). Base schema, not the pgvector side: the mark must stay
    // writable even while the semantic layer is down or unconfigured.
    `create table if not exists index_pending (
      user_id text not null,
      path    text not null,
      reason  text not null default 'changed',
      since   timestamptz not null default now(),
      primary key (user_id, path)
    )`,
  ];
  const today = new Date().toISOString().slice(0, 10);
  const seeds = [
    ["Inbox/Quick Entries.md", "---\ntype: index\n---\n\n# Quick Entries\n"],
    [
      "Inbox/Retrospective Memories.md",
      "---\ntype: index\n---\n\n# Retrospective Memories\n\n" +
        "Memories whose dates are unknown or approximate. Give each memory its\n" +
        "own note in this folder using metadata like:\n\n" +
        "```yaml\ntype: retrospective\nevent_date: null\ndate_precision: unknown\n" +
        `recorded_at: ${today}\n\`\`\`\n\n` +
        "Retrospective notes are never forced into the chronological diary.\n",
    ],
  ];
  for (let attempt = 0; ; attempt++) {
    try {
      for (const statement of ddl) await db.query(statement);
      for (const [path, content] of seeds) {
        await db.query(
          "insert into notes (user_id, path, content) values ($1, $2, $3) " +
            "on conflict (user_id, path) do nothing",
          [userId, path, content],
        );
      }
      return;
    } catch (err) {
      if (attempt >= 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
}

/**
 * pgvector bootstrap for the semantic index. Failures never touch the notes
 * endpoints — this only runs from the AI paths (indexing, hybrid search,
 * chat, research), which answer 503 with guidance instead.
 */
async function ensureVectorSchema(db) {
  try {
    await db.query("create extension if not exists vector");
    await db.query(
      `create table if not exists note_chunks (
        user_id    text not null,
        path       text not null,
        chunk_index int not null,
        content    text not null,
        chunk_hash text not null,
        embedding  vector(${EMBEDDING_DIM}),
        primary key (user_id, path, chunk_index)
      )`,
    );
    // HNSW answers well at personal-archive scale; older pgvector builds
    // only know ivfflat; a missing index just means sequential scans.
    try {
      await db.query(
        "create index if not exists note_chunks_hnsw_idx on note_chunks" +
          " using hnsw (embedding vector_cosine_ops)",
      );
    } catch {
      try {
        await db.query(
          "create index if not exists note_chunks_ivf_idx on note_chunks" +
            " using ivfflat (embedding vector_cosine_ops) with (list = 100)",
        );
      } catch {
        // No ANN index: cosine search still works, just slower.
      }
    }
  } catch (err) {
    throw new HttpError(
      503,
      "the semantic index is unavailable: " +
        `${err?.message ?? err} — pgvector must be enabled on the Neon ` +
        "database (it is supported on every Neon plan; run " +
        "'create extension if not exists vector' in the Neon SQL editor)",
    );
  }
}

/** The research-jobs table (durable stepping, no pgvector dependency). */
async function ensureJobsSchema(db) {
  try {
    await db.query(
      `create table if not exists research_jobs (
        id                text primary key,
        user_id           text not null,
        query             text not null,
        include_web       boolean not null default true,
        status            text not null default 'queued',
        progress          jsonb not null default '{}'::jsonb,
        plan              jsonb,
        sources           jsonb not null default '[]'::jsonb,
        report            text,
        error             text,
        attempts          int not null default 0,
        lease_expires_at  timestamptz,
        created_at        timestamptz not null default now(),
        updated_at        timestamptz not null default now()
      )`,
    );
    await db.query(
      "create index if not exists research_jobs_updated_idx" +
        " on research_jobs (user_id, updated)",
    );
  } catch (err) {
    throw new HttpError(
      503,
      "the research-jobs store is unavailable: " +
        `${err?.message ?? err} — check the DATABASE_URL connection`,
    );
  }
}

/** pgvector wire form "[0.1,0.2]" → number[] (unchanged for arrays). */
function parsePgVector(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** number[] → pgvector literal "[0.1,0.2]". */
function vectorLiteral(vector) {
  return `[${vector.map((n) => Number(n)).join(",")}]`;
}

// ---------------------------------------------------------------------------
// Domain operations (ports of the archive endpoints)

async function allNotes(repo) {
  const rows = await repo.listNotes();
  return rows.filter((row) => !row.path.startsWith(SYSTEM_PREFIX));
}

async function getNoteRowOr404(repo, rawPath) {
  const rel = safeRelPath(rawPath);
  if (!rel.toLowerCase().endsWith(".md")) {
    throw new HttpError(404, `note not found: ${rawPath}`);
  }
  const row = await repo.getNote(rel);
  if (!row) throw new HttpError(404, `note not found: ${rawPath}`);
  return row;
}

async function backlinksFor(repo, rel) {
  const target = normTarget(rel);
  const notes = await allNotes(repo);
  const index = buildIndex(notes);
  const results = [];
  for (const { path: sourceRel, content } of notes) {
    if (normTarget(sourceRel) === target) continue;
    const contexts = [];
    for (const match of content.matchAll(WIKILINK_RE)) {
      if (
        resolveTarget(match[1], index, normTarget(sourceRel)) === target
      ) {
        contexts.push(
          snippet(content, match.index, match.index + match[0].length),
        );
      }
    }
    if (contexts.length) {
      const [meta, body] = parseNote(content);
      results.push({
        path: sourceRel,
        title: noteTitle(sourceRel, meta, body),
        contexts: contexts.slice(0, 3),
      });
    }
  }
  return results;
}

function dailyNoteRelPath(day) {
  return `Daily/${day.y}/${pad2(day.m)}/${isoOf(day)}.md`;
}

function dailyTitle(day) {
  const weekday =
    WEEKDAYS[new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay()];
  return `${weekday}, ${day.d} ${MONTHS[day.m - 1]} ${day.y}`;
}

/** Return the daily note's path, creating it from the template if missing. */
async function ensureDailyNote(repo, nowSeconds, day) {
  const rel = dailyNoteRelPath(day);
  const existing = await repo.getNote(rel);
  if (!existing) {
    const now = nowIso(nowSeconds);
    const content =
      `---\nid: ${day.y}${pad2(day.m)}${pad2(day.d)}\ntype: daily\n` +
      `date: ${isoOf(day)}\ncreated: ${now}\n---\n\n# ${dailyTitle(day)}\n\n`;
    await repo.insertNote(rel, content);
  }
  return rel;
}

async function readNoteDetail(repo, rawPath) {
  const rel = safeRelPath(rawPath);
  const row = await getNoteRowOr404(repo, rel);
  const [meta, body] = parseNote(row.content);
  return {
    path: rel,
    content: row.content,
    meta,
    title: noteTitle(rel, meta, body),
    backlinks: await backlinksFor(repo, rel),
  };
}

async function writeNote(repo, nowSeconds, rawPath, content, expectedUpdated) {
  const rel = safeRelPath(rawPath);
  if (!rel.toLowerCase().endsWith(".md")) {
    throw new HttpError(400, "only .md notes are supported");
  }
  const existing = await repo.getNote(rel);
  if (!existing) throw new HttpError(404, `note not found: ${rel}`);
  if (expectedUpdated !== undefined && expectedUpdated !== null) {
    const [meta] = parseNote(existing.content);
    if (String(meta.updated ?? "") !== String(expectedUpdated)) {
      throw new HttpError(
        409,
        `note was changed elsewhere while you were editing: ${rel}`,
      );
    }
  }
  const now = nowIso(nowSeconds);
  await repo.updateNote(rel, patchUpdated(content, now));
  return { path: rel, updated: now };
}

async function createNote(repo, nowSeconds, rawPath, content, meta) {
  const rel = safeRelPath(rawPath);
  if (!rel.toLowerCase().endsWith(".md")) {
    throw new HttpError(400, "only .md notes are supported");
  }
  if (await repo.getNote(rel)) {
    throw new HttpError(409, `note already exists: ${rel}`);
  }
  const now = nowIso(nowSeconds);
  let noteId = pathStem(rel)
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  if (!noteId) {
    noteId = new Date(nowSeconds * 1000)
      .toISOString()
      .replace(/[-:TZ.]/g, "")
      .slice(0, 14);
  }
  const frontmatter = {
    id: noteId,
    type: defaultType(rel),
    created: now,
    updated: now,
    ...(meta ?? {}),
  };
  const body = content.endsWith("\n") || !content ? content : `${content}\n`;
  await repo.insertNote(rel, dumpNote(frontmatter, body));
  return { path: rel, id: frontmatter.id };
}

async function updateLinksAfterRename(repo, oldRel, newRel) {
  const oldTarget = normTarget(oldRel);
  const newTarget = normTarget(newRel);
  const oldName = oldTarget.split("/").pop();
  const newName = newTarget.split("/").pop();
  const notes = await allNotes(repo);
  const nameCounts = new Map();
  for (const { path } of notes) {
    const stem = pathStem(path);
    nameCounts.set(stem, (nameCounts.get(stem) ?? 0) + 1);
  }
  const bareLinksSafe = (nameCounts.get(newName) ?? 0) === 1;
  const touchedPaths = [];
  for (const note of notes) {
    let touched = false;
    const text = note.content.replace(WIKILINK_RE, (whole, target, alias) => {
      const [noteTarget, anchor] = splitTarget(target);
      const norm = normTarget(noteTarget);
      const suffix =
        (anchor ? `#${anchor}` : "") + (alias ? `|${alias}` : "");
      if (norm === oldTarget) {
        touched = true;
        return `[[${newTarget}${suffix}]]`;
      }
      if (bareLinksSafe && norm === oldName) {
        touched = true;
        return `[[${newName}${suffix}]]`;
      }
      return whole;
    });
    if (touched) {
      await repo.updateNote(note.path, text);
      touchedPaths.push(note.path);
    }
  }
  return touchedPaths;
}

async function renameNote(repo, rawOldPath, rawNewPath) {
  const oldRel = safeRelPath(rawOldPath);
  const newRel = safeRelPath(rawNewPath);
  if (!(await repo.getNote(oldRel))) {
    throw new HttpError(404, `note not found: ${oldRel}`);
  }
  if (await repo.getNote(newRel)) {
    throw new HttpError(409, `destination already exists: ${newRel}`);
  }
  await repo.renameNote(oldRel, newRel);
  const updated = await updateLinksAfterRename(repo, oldRel, newRel);
  return { path: newRel, notes_with_updated_links: updated.length, _touched: updated };
}

/**
 * Delete a note (DELETE /api/note?path=…). Wikilinks pointing at it stay as
 * written — they surface in the broken-links report instead.
 */
async function removeNote(repo, rawPath) {
  const rel = safeRelPath(rawPath);
  if (!rel.toLowerCase().endsWith(".md")) {
    throw new HttpError(400, "only .md notes are supported");
  }
  if (!(await repo.getNote(rel))) {
    throw new HttpError(404, `note not found: ${rel}`);
  }
  await repo.deleteNote(rel);
  return { path: rel };
}

async function quickCapture(repo, nowSeconds, body) {
  const entryText = String(body.text ?? "").trim();
  if (!entryText) throw new HttpError(400, "quick capture text is empty");
  let rel;
  if (body.destination) {
    rel = safeRelPath(body.destination);
    if (!(await repo.getNote(rel))) {
      throw new HttpError(
        404,
        `destination note not found: ${body.destination}`,
      );
    }
  } else {
    const day = toDate(body.client_date ?? null) ?? utcDay(nowSeconds);
    rel = await ensureDailyNote(repo, nowSeconds, day);
  }
  const row = await repo.getNote(rel);
  let existing = row.content;
  if (existing && !existing.endsWith("\n")) existing += "\n";
  const clientTime =
    typeof body.client_time === "string" ? body.client_time.trim() : "";
  const stamp = CLIENT_TIME_RE.test(clientTime)
    ? clientTime
    : new Date(nowSeconds * 1000).toISOString().slice(11, 16);
  const now = nowIso(nowSeconds);
  const appended = `${existing}\n- ${stamp} — ${entryText}\n`;
  await repo.updateNote(rel, patchUpdated(appended, now));
  return { path: rel, appended: entryText };
}

function linkSummary(notes, resolved) {
  const row = notes.find((note) => note.path === `${resolved}.md`);
  if (row) {
    const [meta, body] = parseNote(row.content);
    return { path: row.path, title: noteTitle(row.path, meta, body) };
  }
  return { path: `${resolved}.md`, title: resolved.split("/").pop() };
}

function currentStreak(days, today) {
  let end = days.has(isoOf(today)) ? today : addDays(today, -1);
  let streak = 0;
  while (days.has(isoOf(end))) {
    streak += 1;
    end = addDays(end, -1);
  }
  return streak;
}

function longestStreak(sortedDays) {
  let best = 0;
  let current = 0;
  let previous = null;
  for (const day of sortedDays) {
    current = previous && dayDiff(previous, day) === 1 ? current + 1 : 1;
    if (current > best) best = current;
    previous = day;
  }
  return best;
}

async function computeStats(repo, nowSeconds) {
  const notes = await allNotes(repo);
  const index = buildIndex(notes);
  const byType = {};
  const dailyDays = new Set();
  let words = 0;
  const linkCounts = new Map();
  for (const { path, content } of notes) {
    const [meta, body] = parseNote(content);
    const type = noteType(meta, path);
    byType[type] = (byType[type] ?? 0) + 1;
    if (type === "daily") {
      const day = toDate(String(meta.date ?? ""));
      if (day) dailyDays.add(isoOf(day));
    }
    words += body.split(/\s+/).filter(Boolean).length;
    for (const match of content.matchAll(WIKILINK_RE)) {
      const resolved = resolveTarget(match[1], index, normTarget(path));
      if (resolved !== null) {
        linkCounts.set(resolved, (linkCounts.get(resolved) ?? 0) + 1);
      }
    }
  }
  const sortedDays = [...dailyDays].sort();
  const mentions = {};
  for (const [resolved, count] of linkCounts) {
    if (notes.some((note) => note.path === `${resolved}.md`)) {
      mentions[`${resolved}.md`] = count;
    }
  }
  const topLinked = [...linkCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 10)
    .map(([resolved, count]) => ({
      ...linkSummary(notes, resolved),
      target: resolved,
      count,
    }));
  return {
    notes: notes.length,
    by_type: byType,
    daily_count: sortedDays.length,
    first_day: sortedDays[0] ?? null,
    last_day: sortedDays[sortedDays.length - 1] ?? null,
    current_streak: currentStreak(dailyDays, utcDay(nowSeconds)),
    longest_streak: longestStreak(sortedDays.map((key) => toDate(key))),
    words,
    top_linked: topLinked,
    mentions,
  };
}

/** Phase 1 substring baseline (retrieval.SubstringRetriever). */
async function searchNotes(repo, query, limit) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const notes = await allNotes(repo);
  const hits = [];
  for (const { path, content } of notes) {
    const position = content.toLowerCase().indexOf(needle);
    if (position === -1) continue;
    const [meta, body] = parseNote(content);
    hits.push({
      path,
      title: noteTitle(path, meta, body),
      snippet: snippet(content, position, position + needle.length),
      score: 0,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Semantic index (pgvector) — chunking, embeddings, hybrid retrieval
//
// Markdown stays the source of truth (spec §2): note_chunks is a derived,
// regenerable index. Chunks are computed deterministically from a note's
// body, compared by hash on every save, and only changed chunks are
// re-embedded. POST /ai/reindex rebuilds everything in batches sized for
// the function time limit. Without an embeddings provider the whole layer
// stays off and search remains the keyword baseline above.

/** One dimensionality everywhere: the vector column is vector(768). */
export const EMBEDDING_DIM = 768;
/** Cosine below this is "unrelated" (pgvector always returns k nearest). */
export const EMBEDDING_MIN_SIMILARITY = 0.2;
const CHUNK_TARGET_CHARS = 900;
const CHUNK_MAX_CHARS = 1400;
const CHUNK_OVERLAP_CHARS = 120;

/** Pack paragraphs into ~target-sized chunks; hard-split oversized ones. */
function chunkText(text) {
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  const push = (piece) => {
    if (piece && piece.trim()) chunks.push(piece.trim());
  };
  for (const para of paras) {
    if (para.length > CHUNK_MAX_CHARS) {
      push(current);
      current = "";
      let rest = para;
      while (rest.length > CHUNK_MAX_CHARS) {
        let cut = -1;
        for (const boundary of [/[.!?](\s|$)/, /[,;:](\s|$)/, /\s/]) {
          const window = rest.slice(0, CHUNK_MAX_CHARS);
          let last = -1;
          boundary.lastIndex = 0;
          let m;
          while ((m = boundary.exec(window)) !== null) last = m.index + 1;
          if (last > CHUNK_OVERLAP_CHARS) {
            cut = last;
            break;
          }
        }
        if (cut <= 0) cut = CHUNK_MAX_CHARS;
        push(rest.slice(0, cut));
        rest = rest.slice(Math.max(0, cut - CHUNK_OVERLAP_CHARS));
      }
      current = rest;
      continue;
    }
    if (current && current.length + para.length + 2 > CHUNK_TARGET_CHARS) {
      push(current);
      current = para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  push(current);
  return chunks;
}

/**
 * Split a note into embedding units: frontmatter is stripped, every chunk
 * is prefixed with the note title plus its heading trail so each carries
 * enough context to stand alone. Deterministic — same input, same chunks,
 * same hashes — which is what makes the index diffable and regenerable.
 */
export function chunkNoteBody(path, content) {
  const [meta, body] = parseNote(content);
  const title = noteTitle(path, meta, body) || pathStem(path);
  const sections = [];
  let trail = [];
  let current = [];
  let fenced = false;
  for (const line of body.split("\n")) {
    const stripped = line.replace(/^\s+/, "");
    if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
      fenced = !fenced;
    }
    const heading = fenced ? null : /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      if (current.join("\n").trim()) {
        sections.push({ trail: [...trail], text: current.join("\n") });
      }
      // A level-1 heading is the note itself; deeper ones build the trail.
      if (heading[1].length === 1) trail = [];
      else {
        while (trail.length >= heading[1].length) trail.pop();
        trail.push(heading[2].trim());
      }
      current = [line];
      continue;
    }
    current.push(line);
  }
  if (current.join("\n").trim()) {
    sections.push({ trail: [...trail], text: current.join("\n") });
  }
  const rows = [];
  for (const section of sections) {
    const prefix = `# ${title}${section.trail.length ? " > " + section.trail.join(" > ") : ""}\n\n`;
    for (const piece of chunkText(section.text)) {
      const full = `${prefix}${piece}`;
      rows.push({
        content: full,
        hash: createHash("sha256").update(full).digest("hex"),
      });
    }
  }
  if (!rows.length) {
    const full = `# ${title}\n\n${body.trim()}`;
    rows.push({
      content: full,
      hash: createHash("sha256").update(full).digest("hex"),
    });
  }
  return rows.map((row, index) => ({ ...row, index }));
}

/**
 * Embeddings provider configuration. Falls back to the retouch AI vars, so
 * a Google AI Studio (Gemini) key configured once powers retouch, chat,
 * research AND embeddings — the free default. Any OpenAI-compatible
 * /embeddings endpoint works by pointing CHRONICLE_EMBEDDINGS_* at it.
 */
export function readEmbeddingsConfig(env) {
  const apiKey =
    trimmed(env, "CHRONICLE_EMBEDDINGS_API_KEY") ||
    trimmed(env, "CHRONICLE_AI_API_KEY") ||
    null;
  const baseUrl = (
    trimmed(env, "CHRONICLE_EMBEDDINGS_BASE_URL") ||
    trimmed(env, "CHRONICLE_AI_BASE_URL") ||
    "https://api.openai.com/v1"
  ).replace(/\/+$/, "");
  const model =
    trimmed(env, "CHRONICLE_EMBEDDINGS_MODEL") ||
    (isGeminiBaseUrl(baseUrl) ? "text-embedding-004" : "text-embedding-3-small");
  let timeoutMs = parseInt(
    trimmed(env, "CHRONICLE_EMBEDDINGS_TIMEOUT_MS") || "9000",
    10,
  );
  if (!Number.isFinite(timeoutMs)) timeoutMs = 9000;
  timeoutMs = Math.max(1000, Math.min(timeoutMs, 55000));
  return {
    apiKey,
    baseUrl,
    model,
    dim: EMBEDDING_DIM,
    timeoutMs,
    maxBatch: 64,
  };
}

/** True when embeddings can run: an injected embedder or a configured key. */
export function embeddingsAvailable(config) {
  return Boolean(
    config &&
      (typeof config.embed === "function" ||
        (config.apiKey && config.model)),
  );
}

/**
 * Chat retrieval (the links-first sources call and the chat turn) runs on
 * a much tighter embeddings budget than indexing: a hanging provider
 * falls back to keyword ranking after ~2.5 s instead of eating the ~10 s
 * serverless limit — the links land even while the provider is busy, and
 * the completion keeps most of the budget for itself.
 */
export const CHAT_RETRIEVAL_EMBEDDINGS_TIMEOUT_MS = 2500;

/**
 * Clamp a provider embeddings config to that budget. A tighter operator
 * setting is respected, never widened; injected embedders are in-process
 * (tests) and pass through untouched.
 */
export function tightenEmbeddings(config) {
  if (!config || typeof config.embed === "function") return config;
  return {
    ...config,
    timeoutMs: Math.min(
      config.timeoutMs ?? 9000,
      CHAT_RETRIEVAL_EMBEDDINGS_TIMEOUT_MS,
    ),
  };
}

async function embedWithProvider(config, texts, taskType, fetchImpl) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const batch = texts.slice(0, config.maxBatch ?? 64);
  if (isGeminiBaseUrl(config.baseUrl)) {
    return embedGeminiBatch(config, batch, taskType, fetchImpl);
  }
  const body = { model: config.model, input: batch };
  // The 3-series models are MRL: force the column's dimensionality so a
  // model swap can never write a vector the index cannot store.
  if (/^text-embedding-3-(small|large)$/.test(config.model)) {
    body.dimensions = EMBEDDING_DIM;
  }
  const response = await providerFetch(
    `${config.baseUrl}/embeddings`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
    },
    config.timeoutMs,
    fetchImpl,
  );
  if (!response.ok) await providerHttpError(response);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new HttpError(502, "invalid JSON from the embeddings provider");
  }
  const byIndex = new Map();
  for (const item of Array.isArray(data?.data) ? data.data : []) {
    if (Array.isArray(item?.embedding)) {
      byIndex.set(item.index ?? 0, item.embedding);
    }
  }
  const vectors = [];
  for (let i = 0; i < batch.length; i += 1) {
    const vec = byIndex.get(i);
    if (!vec || vec.length !== EMBEDDING_DIM) {
      throw new HttpError(
        502,
        `the embeddings provider returned ${vec ? vec.length : "no"} ` +
          `dimensions for input ${i} (${config.model}); Chronicle's index ` +
          `is ${EMBEDDING_DIM}-dimensional — point ` +
          "CHRONICLE_EMBEDDINGS_MODEL at a matching model",
      );
    }
    vectors.push(vec);
  }
  return vectors;
}

/** Google AI Studio's native batch endpoint (accepts the AQ.-format keys). */
async function embedGeminiBatch(config, texts, taskType, fetchImpl) {
  const model = encodeURIComponent(config.model);
  const requests = texts.map((text) => {
    const request = {
      model: `models/${config.model}`,
      content: { parts: [{ text }] },
      taskType,
    };
    if (/^gemini-embedding/.test(config.model)) {
      request.outputDimensionality = EMBEDDING_DIM;
    }
    return request;
  });
  const response = await providerFetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" +
      `${model}:batchEmbedContents`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": config.apiKey ?? "",
      },
      body: JSON.stringify({ requests }),
    },
    config.timeoutMs,
    fetchImpl,
  );
  if (!response.ok) await providerHttpError(response);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new HttpError(502, "invalid JSON from the embeddings provider");
  }
  const embeddings = Array.isArray(data?.embeddings) ? data.embeddings : [];
  const vectors = [];
  for (let i = 0; i < texts.length; i += 1) {
    const values = embeddings[i]?.values;
    if (!Array.isArray(values) || values.length !== EMBEDDING_DIM) {
      throw new HttpError(
        502,
        `the embeddings provider returned ${values ? values.length : "no"} ` +
          `dimensions for input ${i} (${config.model}); Chronicle's index ` +
          `is ${EMBEDDING_DIM}-dimensional — point ` +
          "CHRONICLE_EMBEDDINGS_MODEL at a matching model",
      );
    }
    vectors.push(values);
  }
  return vectors;
}

/** Embed through the injected embedder or the configured provider. */
async function embedTexts(config, texts, options = {}, fetchImpl) {
  if (config && typeof config.embed === "function") {
    const out = await config.embed(texts);
    if (!Array.isArray(out) || out.length !== texts.length) {
      throw new HttpError(502, "the injected embedder returned wrong output");
    }
    return out;
  }
  return embedWithProvider(
    config,
    texts,
    options.taskType === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
    fetchImpl,
  );
}

/** Latin words and single CJK characters are the searchable tokens. */
export function tokenizeForSearch(text) {
  const tokens = [];
  const re = /[A-Za-z0-9][A-Za-z0-9'’_-]*|[\u4e00-\u9fff]/g;
  let m;
  while ((m = re.exec(String(text))) !== null) tokens.push(m[0].toLowerCase());
  return tokens;
}

/**
 * BM25 core shared by note-level (hybrid search) and chunk-level
 * (retrieval fallback) ranking. Every doc carries a `tokens` array; equal
 * scores keep the given order, so path- or chunk-ordered inputs give
 * deterministic output. Returns [{doc, score}], best first.
 */
function bm25Rank(docs, query, k1, b) {
  const terms = [...new Set(tokenizeForSearch(query))];
  if (!terms.length || !docs.length) return [];
  const N = docs.length;
  const avgdl = docs.reduce((sum, doc) => sum + doc.tokens.length, 0) / N;
  const df = new Map();
  for (const doc of docs) {
    const unique = new Set(doc.tokens);
    for (const term of terms) {
      if (unique.has(term)) df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  const termSet = new Set(terms);
  const results = [];
  for (const doc of docs) {
    const tf = new Map();
    for (const token of doc.tokens) {
      if (termSet.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    if (!tf.size) continue;
    const dl = doc.tokens.length || 1;
    let score = 0;
    for (const [term, freq] of tf) {
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score +=
        (idf * freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * dl) / avgdl));
    }
    results.push({ doc, score });
  }
  results.sort((a, c) => c.score - a.score);
  return results;
}

/** In-memory BM25 over the whole archive (personal scale: hundreds of notes). */
export function bm25Scores(notes, query, k1 = 1.5, b = 0.75) {
  return bm25Rank(
    notes.map((note) => ({
      path: note.path,
      tokens: tokenizeForSearch(note.content),
    })),
    query,
    k1,
    b,
  ).map(({ doc, score }) => ({ path: doc.path, score }));
}

/**
 * Chunk-level BM25 — the retrieval fallback when no embeddings provider is
 * configured. Notes are split with the same chunker the semantic index
 * uses, and the chunks (each prefixed with its note title and heading
 * trail so it can stand alone) compete for the query. A fact buried
 * 5,000 characters into a long note is its own retrievable unit instead
 * of hiding behind the note's opening. Returns ranked
 * [{path, title, chunkIndex, text, score}].
 */
export function bm25ChunkScores(notes, query, k1 = 1.5, b = 0.75) {
  const docs = [];
  for (const note of notes) {
    const title = noteInfo(note.path, note.content).title;
    for (const chunk of chunkNoteBody(note.path, note.content)) {
      docs.push({
        path: note.path,
        title,
        chunkIndex: chunk.index,
        text: chunk.content,
        tokens: tokenizeForSearch(chunk.content),
      });
    }
  }
  return bm25Rank(docs, query, k1, b).map(({ doc, score }) => ({
    path: doc.path,
    title: doc.title,
    chunkIndex: doc.chunkIndex,
    text: doc.text,
    score,
  }));
}

function excerptOf(text, length = 200) {
  const collapsed = String(text).replace(/\s+/g, " ").trim();
  return collapsed.length > length
    ? `${collapsed.slice(0, length)}…`
    : collapsed;
}

/** Keyword fallback: chunks one note may contribute to one context window. */
const FALLBACK_CHUNKS_PER_NOTE = 3;
/** Keyword fallback: ceiling on total retrieved characters (safety net). */
const FALLBACK_MAX_CONTEXT_CHARS = 12000;

/**
 * Retrieval shared by hybrid search, chat and research: the k most relevant
 * context units — chunks, vector-ranked when the semantic index is live,
 * BM25-ranked over the same chunks when it is not. Every unit carries its
 * source path so answers can link back to the note.
 */
async function retrieveContext(repo, embeddings, query, k, fetchImpl) {
  const notes = await allNotes(repo);
  const infos = new Map(
    notes.map((note) => [note.path, noteInfo(note.path, note.content)]),
  );
  const results = [];
  if (embeddingsAvailable(embeddings)) {
    try {
      const [queryVector] = await embedTexts(
        embeddings,
        [query],
        { taskType: "query" },
        fetchImpl,
      );
      if (queryVector) {
        const hits = await repo.searchChunksByVector(
          queryVector,
          Math.max(k * 3, 12),
        );
        for (const hit of hits) {
          if (!infos.has(hit.path)) continue;
          if (hit.sim < EMBEDDING_MIN_SIMILARITY) break; // ranked: rest is worse
          results.push({
            path: hit.path,
            title: infos.get(hit.path).title,
            chunkIndex: hit.chunk_index,
            text: hit.content,
            score: hit.sim,
          });
          if (results.length >= k) break;
        }
      }
    } catch (err) {
      // A provider hiccup must not kill retrieval — fall back to keyword.
      if (!(err instanceof HttpError)) throw err;
      console.warn(
        "chronicle: embedding search degraded to keyword:",
        err.detail,
      );
    }
  }
  if (!results.length) {
    // No vector index: BM25 over the same chunks the index would use, so
    // retrieval reaches the relevant part of a long note, not just its
    // opening. At most FALLBACK_CHUNKS_PER_NOTE chunks per note keeps one
    // long note from crowding out the rest of the archive.
    const perNote = new Map();
    let usedChars = 0;
    for (const chunk of bm25ChunkScores(notes, query)) {
      if (results.length >= k) break;
      if ((perNote.get(chunk.path) ?? 0) >= FALLBACK_CHUNKS_PER_NOTE) continue;
      if (usedChars + chunk.text.length > FALLBACK_MAX_CONTEXT_CHARS) break;
      perNote.set(chunk.path, (perNote.get(chunk.path) ?? 0) + 1);
      usedChars += chunk.text.length;
      results.push({
        path: chunk.path,
        title: chunk.title,
        chunkIndex: chunk.chunkIndex,
        text: chunk.text,
        score: chunk.score,
      });
    }
  }
  return results;
}

/**
 * Hybrid search: pgvector cosine neighbours (grouped to their best chunk)
 * merged with BM25 keyword ranks by reciprocal-rank fusion. Returns the
 * same SearchHit shape the frontend already renders, so /api/search stays
 * contract-stable while gaining meaning behind `score`.
 */
export async function hybridSearchNotes(repo, embeddings, query, limit, fetchImpl) {
  const notes = await allNotes(repo);
  const infos = new Map(
    notes.map((note) => [note.path, noteInfo(note.path, note.content)]),
  );
  const keyword = bm25Scores(notes, query);

  const vectorHits = [];
  if (embeddingsAvailable(embeddings)) {
    try {
      const [queryVector] = await embedTexts(
        embeddings,
        [query],
        { taskType: "query" },
        fetchImpl,
      );
      if (queryVector) {
        const chunkHits = await repo.searchChunksByVector(
          queryVector,
          Math.max(limit * 3, 12),
        );
        const seen = new Set();
        for (const hit of chunkHits) {
          if (hit.sim < EMBEDDING_MIN_SIMILARITY) break; // ranked: rest is worse
          if (seen.has(hit.path) || !infos.has(hit.path)) continue;
          seen.add(hit.path);
          vectorHits.push(hit);
        }
        vectorHits.sort((a, c) => c.sim - a.sim);
      }
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      console.warn(
        "chronicle: embedding search degraded to keyword:",
        err.detail,
      );
    }
  }

  const RRF_K = 60;
  const merged = new Map();
  vectorHits.forEach((hit, rank) => {
    const entry = merged.get(hit.path) ?? { rrf: 0 };
    entry.rrf += 1 / (RRF_K + rank + 1);
    entry.sim = hit.sim;
    entry.snippet = excerptOf(hit.content);
    merged.set(hit.path, entry);
  });
  keyword.forEach((hit, rank) => {
    const entry = merged.get(hit.path) ?? { rrf: 0 };
    entry.rrf += 1 / (RRF_K + rank + 1);
    merged.set(hit.path, entry);
  });

  return [...merged.entries()]
    .filter(([path]) => infos.has(path))
    .map(([path, entry]) => ({
      path,
      title: infos.get(path).title,
      snippet: entry.snippet ?? keywordSnippet(notes, path, query),
      score: Math.round(entry.rrf * 10000) / 10000,
    }))
    .sort((a, c) => c.score - a.score || (a.path < c.path ? -1 : 1))
    .slice(0, limit);
}

/** First occurrence of any query term, as a snippet around the match. */
function keywordSnippet(notes, path, query) {
  const note = notes.find((n) => n.path === path);
  if (!note) return "";
  const [meta, body] = parseNote(note.content);
  const lower = `${meta.title ?? ""}\n${body}`.toLowerCase();
  const terms = [...new Set(tokenizeForSearch(query))].sort(
    (a, b) => b.length - a.length,
  );
  let position = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found !== -1 && (position === -1 || found < position)) position = found;
  }
  if (position === -1) return excerptOf(body);
  return snippet(body, position, position + 1);
}

/**
 * Index (or re-index) one note: compute chunks, keep vectors for chunks
 * whose hash already exists, embed the rest, and swap the note's rows in.
 * Returns the number of chunks written and vectors computed.
 */
export async function indexNoteChunks(repo, embeddings, path, content, fetchImpl) {
  if (!embeddingsAvailable(embeddings)) {
    return { chunks: 0, embedded: 0, reason: "embeddings not configured" };
  }
  const chunks = chunkNoteBody(path, content);
  const existing = await repo.listChunkRows(path);
  const byHash = new Map(
    existing
      .filter((row) => Array.isArray(row.embedding))
      .map((row) => [row.chunk_hash, row.embedding]),
  );
  const stale = chunks.filter(
    (chunk) => !byHash.has(chunk.hash) || byHash.get(chunk.hash).length !== EMBEDDING_DIM,
  );
  const staleSet = new Set(stale.map((chunk) => chunk.hash));
  if (!stale.length && existing.length === chunks.length) {
    return { chunks: 0, embedded: 0 };
  }
  const vectors = stale.length
    ? await embedTexts(embeddings, stale.map((chunk) => chunk.content), {}, fetchImpl)
    : [];
  const fresh = new Map(stale.map((chunk, i) => [chunk.hash, vectors[i]]));
  const rows = chunks.map((chunk) => ({
    index: chunk.index,
    content: chunk.content,
    hash: chunk.hash,
    embedding: staleSet.has(chunk.hash)
      ? fresh.get(chunk.hash)
      : byHash.get(chunk.hash) ?? null,
  }));
  await repo.replaceChunks(path, rows);
  return { chunks: rows.length, embedded: vectors.length };
}

/**
 * One batch of a full-index rebuild. The endpoint is called repeatedly
 * (each call stays inside the function time limit) until remaining is 0 —
 * the same durable-stepping pattern research mode uses.
 */
export async function reindexNotes(repo, embeddings, batchSize = 5, fetchImpl) {
  if (!embeddingsAvailable(embeddings)) {
    throw new HttpError(
      503,
      "the semantic index is not configured: set CHRONICLE_EMBEDDINGS_API_KEY " +
        "(or a matching CHRONICLE_EMBEDDINGS_MODEL), then redeploy — " +
        "keyword search keeps working meanwhile",
    );
  }
  const notes = (await allNotes(repo)).slice();
  let processed = 0;
  let changed = 0;
  let failed = 0;
  let remaining = 0;
  for (const note of notes) {
    if (processed < batchSize) {
      processed += 1;
      try {
        const result = await indexNoteChunks(
          repo,
          embeddings,
          note.path,
          note.content,
          fetchImpl,
        );
        if (result.chunks) changed += 1;
      } catch (err) {
        failed += 1;
        console.warn(
          `chronicle: reindex failed for ${note.path}:`,
          err?.detail ?? err?.message ?? err,
        );
      }
    } else {
      remaining += 1;
    }
  }
  return { processed, changed, failed, remaining, total: notes.length };
}

/**
 * One pass over the pending set (docs/STOPGAP.md, "Overnight indexing"):
 * every marked note is re-indexed — unchanged chunks keep their vectors by
 * hash, so this is cheap for notes that turn out to be fine — leftover
 * chunks of deleted notes are cleaned up, and a reconcile first pulls in
 * any note with no chunks at all (e.g. written before embeddings were
 * configured). Bounded by `batch` per round and by `maxNotes` overall for
 * HTTP callers (the same one-batch-per-call shape /ai/reindex uses), and
 * optionally by a wall-clock budget for the scheduled tick, which gets
 * 30 s; the return reports what remains, so a caller repeats until
 * `remaining` is 0.
 */
export async function indexPendingNotes(
  repo,
  embeddings,
  { fetchImpl, batch = 5, timeBudgetMs = 0, maxNotes = 0 } = {},
) {
  if (!embeddingsAvailable(embeddings)) {
    throw new HttpError(
      503,
      "the semantic index is not configured: set CHRONICLE_EMBEDDINGS_API_KEY " +
        "(or a matching CHRONICLE_EMBEDDINGS_MODEL), then redeploy — " +
        "keyword search keeps working meanwhile",
    );
  }
  await repo.markUnindexedNotesPending();
  const started = Date.now();
  let processed = 0;
  let indexed = 0;
  let cleaned = 0;
  let failed = 0;
  for (;;) {
    const rows = await repo.listPending(batch);
    if (!rows.length) break;
    let cleared = 0;
    for (const row of rows) {
      processed += 1;
      try {
        const note = await repo.getNote(row.path);
        if (note) {
          await indexNoteChunks(
            repo,
            embeddings,
            row.path,
            note.content,
            fetchImpl,
          );
          indexed += 1;
        } else {
          // Deleted or renamed away: the mark may be all that outlived the
          // background cleanup pass.
          await repo.deleteChunks(row.path);
          cleaned += 1;
        }
        await repo.clearPending(row.path);
        cleared += 1;
      } catch (err) {
        failed += 1;
        console.warn(
          `chronicle: index-pending failed for ${row.path}:`,
          err?.detail ?? err?.message ?? err,
        );
      }
    }
    // A whole round without a single clear (a permanently failing note at
    // the head, say): stop instead of spinning — the next pass retries it.
    if (cleared === 0) break;
    // One bounded batch per HTTP call, like /ai/reindex.
    if (maxNotes > 0 && processed >= maxNotes) break;
    if (rows.length < batch) break;
    if (timeBudgetMs > 0 && Date.now() - started > timeBudgetMs) break;
  }
  const remaining = await repo.countPending();
  return { processed, indexed, cleaned, failed, remaining };
}

/**
 * Indexing hook for api.mjs: mutations mark their path in index_pending
 * (awaited, so the durable "needs work" note exists before the save
 * response returns), then enqueue the index work on a serial queue so
 * rapid saves cannot race each other; the platform keeps the function
 * alive via `waitUntil` while it runs. A failure is logged and swallowed
 * — saving a note must never fail because the embedding provider is down
 * — and the mark simply stays for the nightly tick to retry
 * (docs/STOPGAP.md, "Overnight indexing").
 */
export function makeNoteIndexer({ repo, embeddings, waitUntil }) {
  let chain = Promise.resolve();
  const enqueue = (work) => {
    const run = chain.then(work).catch((err) => {
      console.warn(
        "chronicle: background indexing skipped:",
        err?.detail ?? err?.message ?? err,
      );
    });
    chain = run;
    if (typeof waitUntil === "function") waitUntil(run);
  };
  return {
    async noteChanged(path) {
      await repo.markPending(path, "changed");
      enqueue(async () => {
        const row = await repo.getNote(path);
        if (row) {
          await indexNoteChunks(repo, embeddings, path, row.content);
        } else {
          await repo.deleteChunks(path);
        }
        await repo.clearPending(path);
      });
    },
    async noteDeleted(path) {
      await repo.markPending(path, "deleted");
      enqueue(async () => {
        await repo.deleteChunks(path);
        await repo.clearPending(path);
      });
    },
    async noteRenamed(oldPath, newPath) {
      // Chunk rows move with the note (vectors stay valid); the mark stays
      // for the next pass, which re-verifies the new path's chunks against
      // its content and clears it — cheap, and it self-heals a note that
      // was already stale before the rename.
      await repo.markPending(newPath, "renamed");
      enqueue(() => repo.renameChunks(oldPath, newPath));
    },
    flush() {
      return chain;
    },
  };
}

// ---------------------------------------------------------------------------
// AI retouch (POST /ai/retouch) — rewrite rough notes into good prose

/**
 * Entry length and completion caps. The input cap keeps prompts small and
 * fast; the output cap stops runaway generations. Netlify's synchronous
 * functions are cut at ~10 s by default, so the default provider timeout
 * (readAiConfig) is 9 s to fail with a clean JSON error before the
 * platform replaces it with an HTML 502.
 */
export const RETOUCH_MAX_CHARS = 16000;
export const RETOUCH_MAX_TOKENS = 3000;

/**
 * The system prompt for a retouch. Written for a *journal*: faithfulness
 * beats elegance. The model may only rephrase, correct and reformat what
 * the author actually wrote; wikilinks and headings are app plumbing and
 * must survive untouched (broken links, note titles and [[Note#Heading]]
 * anchors all depend on them).
 */
export const RETOUCH_SYSTEM_PROMPT = [
  "You retouch entries in Chronicle, a personal journal. The user writes",
  "rough, quick notes — often bullet fragments — and you return the same",
  "entry, well written and well formatted.",
  "",
  "Hard rules:",
  "- Faithfulness above all. Never invent or guess facts, dates, names,",
  "  numbers, places, feelings or opinions, and never drop information:",
  "  every fact, task, question and aside in the source must survive.",
  "- Spell check and fix grammar and punctuation. Match the author's own",
  "  English variant (British or American) where it shows.",
  "- Tighten repetition and filler, but keep the author's voice: first",
  "  person, plain and honest. No motivational commentary, no added",
  "  conclusions, no summary of your own.",
  "- Preserve [[wikilinks]] — including [[Note#Heading]] and display forms",
  "  like [[Note|label]] — and ![[embeds]] exactly as written: they are app",
  "  links, not prose. Preserve #tags and URLs too.",
  "- Keep heading wording stable: other entries may link to a heading, so",
  "  fix only obvious typos. Never rename, add or remove a level-1 heading.",
  "- Write in the same language as the source entry.",
  "",
  "Formatting guidance:",
  "- Turn fragmented notes and bullet lists into flowing paragraphs when",
  "  they narrate the day. Keep a list as a list when the items are",
  "  parallel records (tasks, shopping, meals).",
  "- Use markdown where it genuinely helps: ## section headings for",
  "  distinct topics, **bold** for key names and places, - bullets for",
  "  true lists, > quotes for things worth pulling out.",
  "- When the notes record repeated or comparable values (times, meals,",
  "  expenses, scores), a | table | is usually the clearest form.",
  "",
  "Return ONLY the rewritten entry as markdown. No preamble, no",
  "  explanations, no code fences.",
].join("\n");

/**
 * AI provider configuration from environment variables. Any
 * OpenAI-compatible chat-completions API works:
 *   CHRONICLE_AI_API_KEY    required to enable the feature
 *   CHRONICLE_AI_BASE_URL   default https://api.openai.com/v1 — a Google
 *                           AI Studio URL (generativelanguage.googleapis.com)
 *                           is detected and called through Gemini's native
 *                           API, because the new AQ.-format keys don't
 *                           authenticate on the OpenAI-compatible route
 *   CHRONICLE_AI_MODEL      default gpt-4o-mini (for Gemini e.g.
 *                           gemini-3.1-flash-lite)
 *   CHRONICLE_AI_TIMEOUT_MS default 9000 (raise it after Netlify bumps
 *                           the function timeout for the site) — also the
 *                           wall-clock budget the whole completion chain
 *                           shares (see completeChatMessages)
 *
 * Reliability fallbacks — free-tier providers are busy sometimes, so one
 * completion walks a chain of targets inside that budget (busy servers
 * retry, fallback models and a fallback provider take over):
 *   CHRONICLE_AI_FALLBACK_MODELS    comma-separated extra model IDs tried
 *                                   on the primary key (e.g. a second,
 *                                   lighter Gemini model)
 *   CHRONICLE_AI_FALLBACK_API_KEY   a second provider key — its own quota
 *                                   pool (another Google account's AI
 *                                   Studio key, Groq, OpenRouter, …)
 *   CHRONICLE_AI_FALLBACK_BASE_URL  default: the primary base URL
 *   CHRONICLE_AI_FALLBACK_MODEL     default: the primary model
 *   CHRONICLE_AI_FALLBACK_TIMEOUT_MS default: the primary timeout
 */
export function readAiConfig(env) {
  const apiKey = trimmed(env, "CHRONICLE_AI_API_KEY") || null;
  const baseUrl = (
    trimmed(env, "CHRONICLE_AI_BASE_URL") || "https://api.openai.com/v1"
  ).replace(/\/+$/, "");
  const model = trimmed(env, "CHRONICLE_AI_MODEL") || "gpt-4o-mini";
  let timeoutMs = parseInt(trimmed(env, "CHRONICLE_AI_TIMEOUT_MS") || "9000", 10);
  if (!Number.isFinite(timeoutMs)) timeoutMs = 9000;
  timeoutMs = Math.max(1000, Math.min(timeoutMs, 55000));
  const fallbackModels = (trimmed(env, "CHRONICLE_AI_FALLBACK_MODELS") || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry && entry !== model);
  let fallbackTimeoutMs = parseInt(
    trimmed(env, "CHRONICLE_AI_FALLBACK_TIMEOUT_MS") || String(timeoutMs),
    10,
  );
  if (!Number.isFinite(fallbackTimeoutMs)) fallbackTimeoutMs = timeoutMs;
  const fallbackKey = trimmed(env, "CHRONICLE_AI_FALLBACK_API_KEY") || null;
  const fallback = fallbackKey
    ? {
        apiKey: fallbackKey,
        baseUrl: (
          trimmed(env, "CHRONICLE_AI_FALLBACK_BASE_URL") || baseUrl
        ).replace(/\/+$/, ""),
        model: trimmed(env, "CHRONICLE_AI_FALLBACK_MODEL") || model,
        timeoutMs: Math.max(1000, Math.min(fallbackTimeoutMs, 55000)),
      }
    : null;
  return {
    apiKey,
    baseUrl,
    model,
    timeoutMs,
    maxTokens: RETOUCH_MAX_TOKENS,
    fallbackModels,
    fallback,
  };
}

/** True when `ai` is usable: an injected completer or a configured key. */
export function aiAvailable(ai) {
  return Boolean(
    ai && (typeof ai.complete === "function" || ai.apiKey),
  );
}

/** Strip a whole-response code fence the model was told not to add. */
function stripResponseFence(text) {
  const match = /^```[a-zA-Z]*\n([\s\S]*?)\n?```$/.exec(text);
  return match ? match[1] : text;
}

/**
 * One provider fetch with the shared error mapping: timeouts become
 * HttpError(504), network failures HttpError(502). `fetchImpl` is
 * injectable for tests.
 */
async function providerFetch(url, init, timeoutMs, fetchImpl = globalThis.fetch) {
  try {
    return await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs ?? 9000),
    });
  } catch (err) {
    if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new HttpError(
        504,
        "the AI provider timed out; try again or shorten the entry",
      );
    }
    throw new HttpError(502, `the AI provider request failed: ${err.message}`);
  }
}

/**
 * Raise HttpError(502) for a non-2xx provider response, passing the
 * provider's own answer through. 401/403 gets a setup hint: the usual
 * cause is a key from one provider sent to another provider's endpoint
 * (e.g. a Google AI Studio key with the default OpenAI base URL).
 */
async function providerHttpError(response) {
  const detail = await response.text().catch(() => "");
  let message =
    `the AI provider answered HTTP ${response.status}` +
    (detail ? `: ${detail.slice(0, 300)}` : "");
  if (response.status === 401 || response.status === 403) {
    message +=
      " — check that CHRONICLE_AI_API_KEY is a valid key for the provider " +
      "at CHRONICLE_AI_BASE_URL (a key from a different provider will be " +
      "rejected)";
  }
  throw new HttpError(502, message);
}

/**
 * True for Google AI Studio (Gemini) base URLs, whatever path they carry
 * (bare host, .../v1beta, or the OpenAI-compatible .../v1beta/openai).
 * Google's new AQ.-format keys — the only kind AI Studio issues now —
 * don't authenticate against Google's OpenAI-compatible route with a
 * Bearer header, so those setups are routed to the native endpoint
 * instead (see completeGemini).
 */
export function isGeminiBaseUrl(baseUrl) {
  try {
    return new URL(baseUrl).host === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Provider chain — busy servers must not silence the AI features
//
// Free-tier providers (Google AI Studio above all) answer 429 or 503 for
// a while most days, and time out under load. One completion therefore
// walks a chain of targets — the primary model, its fallback models, a
// whole fallback provider; a lone target gets one immediate retry —
// inside ONE shared wall-clock budget, so a request can never spend the
// platform's ~10 s on a provider that is not answering.

/** Pause before repeating the same provider+model (busy spikes pass). */
const AI_CHAIN_RETRY_DELAY_MS = 400;
/** A further attempt needs at least this much of the budget left. */
const AI_CHAIN_MIN_ATTEMPT_MS = 1500;
/** Floor for one target's share when the budget splits across targets. */
const AI_CHAIN_MIN_SHARE_MS = 2500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The completion targets in order: the primary model, the fallback models
 * on the same key, then the fallback provider. A lone target gets one
 * immediate retry appended — a single fast refusal need not fail the
 * request when busy providers usually recover within seconds.
 */
function aiProviderTargets(config) {
  const primary = {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    timeoutMs: config.timeoutMs,
  };
  const targets = [primary];
  for (const model of config.fallbackModels ?? []) {
    if (model !== primary.model) targets.push({ ...primary, model });
  }
  if (config.fallback && config.fallback.apiKey) {
    targets.push({
      apiKey: config.fallback.apiKey,
      baseUrl: config.fallback.baseUrl,
      model: config.fallback.model,
      timeoutMs: config.fallback.timeoutMs,
    });
  }
  const distinct = targets.length;
  if (distinct === 1) targets.push({ ...primary });
  return { targets, distinct };
}

/** Same provider key, endpoint and model — i.e. an immediate retry. */
function sameProviderTarget(a, b) {
  return (
    a.apiKey === b.apiKey && a.baseUrl === b.baseUrl && a.model === b.model
  );
}

/**
 * A failure worth another attempt: busy (429), overloaded (5xx), timed
 * out, or the network broke. Request-shape errors (bad key, invalid JSON,
 * empty completions) are not — repeating them cannot change the answer.
 */
function isTransientProviderError(err) {
  if (!(err instanceof HttpError)) return true;
  if (err.status === 503 || err.status === 504) return true;
  const detail = err.detail ?? "";
  return (
    err.status === 502 &&
    (/HTTP (429|5\d\d)/.test(detail) || /request failed/.test(detail))
  );
}

/**
 * The per-attempt timeout: the last target of a chain may spend whatever
 * budget is left; earlier targets get an even share (with a floor) so a
 * slow provider cannot eat the fallbacks' turn.
 */
function aiAttemptTimeoutMs(
  target,
  targets,
  index,
  distinct,
  deadline,
  overallMs,
) {
  let cap = target.timeoutMs ?? 9000;
  if (distinct > 1 && index < targets.length - 1) {
    cap = Math.min(
      cap,
      Math.max(AI_CHAIN_MIN_SHARE_MS, Math.floor(overallMs / distinct)),
    );
  }
  return Math.max(0, Math.min(cap, deadline - Date.now()));
}

/**
 * The error after every target failed. A single target rethrows its own
 * error untouched (those messages are already user-facing); a chain
 * answers one honest summary the UI can show next to a retry button.
 */
function aiChainError(failures, distinct) {
  const last = failures[failures.length - 1];
  if (!last) return new HttpError(502, "the AI provider failed");
  if (distinct === 1) return last;
  const detail = String(last.detail ?? last.message ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 220);
  return new HttpError(
    isTransientProviderError(last) ? 503 : 502,
    `the AI provider is busy right now — ${failures.length} attempts failed ` +
      `across ${distinct} targets; the last said: ${detail}. This is ` +
      `usually temporary — try again in a minute`,
  );
}

/**
 * One completion. OpenAI-compatible chat-completions by default; Google
 * AI Studio base URLs are special-cased to Gemini's native API. Throws
 * HttpError(504) on timeout and HttpError(502) for anything else the
 * caller can show verbatim. Kept as the single-turn wrapper the retouch
 * path and the tests already speak.
 */
export async function completeChat(
  config,
  systemPrompt,
  userText,
  fetchImpl = globalThis.fetch,
) {
  return completeChatMessages(
    config,
    systemPrompt,
    [{ role: "user", content: userText }],
    { maxTokens: config.maxTokens ?? RETOUCH_MAX_TOKENS },
    fetchImpl,
  );
}

/**
 * Multi-turn completion over an OpenAI-compatible or Gemini-native
 * provider — the transport behind chat, retouch and research. `messages`
 * are {role: "user" | "assistant", content}; Gemini maps assistant turns
 * onto its "model" role and consecutive same-role turns are merged
 * defensively.
 *
 * Busy free-tier servers must not silence the AI: each target in the
 * provider chain gets one attempt inside the shared wall-clock budget;
 * transient failures (429, 5xx, timeouts) move on to the next target, a
 * hopeless request-shape error on a single target is thrown verbatim,
 * and an exhausted chain raises one honest "try again in a minute".
 */
export async function completeChatMessages(
  config,
  systemPrompt,
  messages,
  options = {},
  fetchImpl = globalThis.fetch,
) {
  const maxTokens = options.maxTokens ?? config.maxTokens ?? RETOUCH_MAX_TOKENS;
  const temperature = options.temperature ?? 0.3;
  const turns = [];
  for (const message of messages) {
    const role = message.role === "assistant" ? "assistant" : "user";
    const previous = turns[turns.length - 1];
    if (previous && previous.role === role) {
      previous.content += `\n\n${message.content}`;
    } else {
      turns.push({ role, content: message.content });
    }
  }
  const { targets, distinct } = aiProviderTargets(config);
  const overallMs = Math.max(1000, config.timeoutMs ?? 9000);
  const deadline = Date.now() + overallMs;
  const failures = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    if (index > 0) {
      if (deadline - Date.now() < AI_CHAIN_MIN_ATTEMPT_MS) break;
      if (sameProviderTarget(targets[index - 1], target)) {
        await sleep(AI_CHAIN_RETRY_DELAY_MS);
      }
    }
    try {
      return await completeProviderAttempt(
        target,
        systemPrompt,
        turns,
        {
          maxTokens,
          temperature,
          timeoutMs: aiAttemptTimeoutMs(
            target,
            targets,
            index,
            distinct,
            deadline,
            overallMs,
          ),
        },
        fetchImpl,
      );
    } catch (err) {
      failures.push(err);
      if (distinct === 1 && !isTransientProviderError(err)) throw err;
    }
  }
  throw aiChainError(failures, distinct);
}

/**
 * One completion against one target — OpenAI's chat-completions wire
 * format, or Gemini's native generateContent when the base URL says
 * Google AI Studio. `options.timeoutMs` carries this attempt's share of
 * the chain's overall budget.
 */
async function completeProviderAttempt(
  target,
  systemPrompt,
  turns,
  options,
  fetchImpl,
) {
  if (isGeminiBaseUrl(target.baseUrl)) {
    return completeGemini(target, systemPrompt, turns, options, fetchImpl);
  }
  const response = await providerFetch(
    `${target.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${target.apiKey}`,
      },
      body: JSON.stringify({
        model: target.model,
        temperature: options.temperature,
        max_tokens: options.maxTokens,
        messages: [
          { role: "system", content: systemPrompt },
          ...turns,
        ],
      }),
    },
    options.timeoutMs,
    fetchImpl,
  );
  if (!response.ok) await providerHttpError(response);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new HttpError(502, "invalid JSON from the AI provider");
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new HttpError(502, "no completion in the AI provider response");
  }
  return stripResponseFence(content.trim());
}

/**
 * One completion against Gemini's native generateContent API — the
 * endpoint that accepts AI Studio's AQ.-format keys via the
 * x-goog-api-key header (they are rejected as Bearer tokens on the
 * OpenAI-compatible route). The system prompt travels as
 * systemInstruction; the parts' text is joined back into one string.
 */
async function completeGemini(config, systemPrompt, turns, options, fetchImpl) {
  const model = encodeURIComponent(config.model);
  const response = await providerFetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" +
      `${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": config.apiKey ?? "",
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: turns.map((turn) => ({
          role: turn.role === "assistant" ? "model" : "user",
          parts: [{ text: turn.content }],
        })),
        generationConfig: {
          temperature: options.temperature,
          maxOutputTokens: options.maxTokens,
        },
      }),
    },
    options.timeoutMs ?? config.timeoutMs,
    fetchImpl,
  );
  if (!response.ok) await providerHttpError(response);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new HttpError(502, "invalid JSON from the AI provider");
  }
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts)
    ? parts
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
    : "";
  if (!text.trim()) {
    throw new HttpError(502, "no completion in the AI provider response");
  }
  return stripResponseFence(text.trim());
}

/** Run a retouch through the injected completer or the real provider. */
async function aiComplete(ai, systemPrompt, userText, fetchImpl) {
  if (typeof ai.complete === "function") {
    const out = await ai.complete(systemPrompt, userText);
    return typeof out === "string" ? out : "";
  }
  return completeChat(ai, systemPrompt, userText, fetchImpl);
}

/**
 * Multi-turn completion for chat: prefers an injected `completeMessages`
 * (tests, or a provider with native history), then a native provider
 * config, and finally flattens the conversation into one user turn so
 * old-style injected `complete` completers still work.
 */
async function aiCompleteMessages(ai, systemPrompt, messages, fetchImpl) {
  if (typeof ai.completeMessages === "function") {
    const out = await ai.completeMessages(systemPrompt, messages);
    return typeof out === "string" ? out : "";
  }
  if (
    typeof ai.complete !== "function" &&
    ai &&
    ai.apiKey &&
    ai.baseUrl
  ) {
    return completeChatMessages(
      ai,
      systemPrompt,
      messages,
      {
        maxTokens: CHAT_MAX_TOKENS,
        temperature: 0.4,
      },
      fetchImpl,
    );
  }
  const transcript = messages
    .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`)
    .join("\n\n");
  return aiComplete(ai, systemPrompt, transcript);
}

// ---------------------------------------------------------------------------
// AI chat (POST /ai/chat) — ask your archive, answers cite their notes

export const CHAT_MAX_TOKENS = 1500;
export const CHAT_MAX_MESSAGE_CHARS = 4000;
const CHAT_HISTORY_LIMIT = 12;

/**
 * The chat system prompt. The numbered excerpts are appended by the
 * handler; the prompt only fixes the citation discipline: journal-grounded
 * claims cite [n], gaps are admitted, and general knowledge is labelled.
 */
export const CHAT_SYSTEM_PROMPT = [
  "You are the chat companion of Chronicle, a personal journal and life",
  "archive. The user asks about their own life; excerpts from their notes",
  "are appended below, each numbered [1], [2], …",
  "",
  "Rules:",
  "- Ground every claim about the user's life in the excerpts and cite",
  "  them inline like [1] or [2]. Numbers refer to the excerpts, in order.",
  "- The notes are a journal: rough, dated, partial. Quote them when the",
  "  exact wording matters; treat them as the authority over you.",
  "- If the excerpts do not answer the question, say plainly what the",
  "  archive doesn't cover. Only then add general knowledge, clearly",
  "  marked as coming from outside the archive.",
  "- Keep continuity with the conversation: earlier turns may already",
  "  contain cited answers you can build on.",
  "- Answer in the user's language. Be concise and warm. No preamble.",
].join("\n");

/** Keep history sane: roles validated, entries capped in count and length. */
export function sanitizeChatHistory(value) {
  if (!Array.isArray(value)) return [];
  const turns = [];
  for (const entry of value.slice(-CHAT_HISTORY_LIMIT * 2)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.role !== "user" && entry.role !== "assistant") continue;
    if (typeof entry.content !== "string" || !entry.content.trim()) continue;
    turns.push({
      role: entry.role,
      content: entry.content.slice(0, CHAT_MAX_MESSAGE_CHARS),
    });
    if (turns.length >= CHAT_HISTORY_LIMIT) break;
  }
  return turns;
}

/** Numbered citations for the chunks a chat answer is grounded in. */
function chatCitations(context) {
  return context.map((c, i) => ({
    n: i + 1,
    path: c.path,
    title: c.title,
    snippet: excerptOf(c.text, 180),
  }));
}

/** Validate a chat request body; returns the trimmed message. */
function chatMessageFromBody(body) {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) throw new HttpError(400, "message is required");
  if (message.length > CHAT_MAX_MESSAGE_CHARS) {
    throw new HttpError(
      413,
      `message too long for chat: ${message.length} characters ` +
        `(limit ${CHAT_MAX_MESSAGE_CHARS})`,
    );
  }
  return message;
}

/**
 * The retrieval half of a chat turn alone (POST /ai/chat/sources): the
 * numbered sources a question will be answered from, with no LLM call
 * and no AI key needed — the links land on screen while the completion
 * is still thinking, and stay up when a busy provider fails the reply.
 */
export async function chatSources(repo, embeddings, body, fetchImpl) {
  const message = chatMessageFromBody(body);
  // Tight budget: this call races the completion and must answer long
  // before the function limit, even when the embeddings provider hangs.
  const context = await retrieveContext(
    repo,
    tightenEmbeddings(embeddings),
    message,
    6,
    fetchImpl,
  );
  return { citations: chatCitations(context) };
}

/** One chat turn end to end (retrieval → prompt → provider → citations). */
async function chatReply(repo, ai, embeddings, body, fetchImpl) {
  const message = chatMessageFromBody(body);
  const history = sanitizeChatHistory(body.history);
  // Same tight budget as the sources call: a hanging embeddings provider
  // must not eat the completion's share of the function limit either.
  const context = await retrieveContext(
    repo,
    tightenEmbeddings(embeddings),
    message,
    6,
    fetchImpl,
  );
  const contextBlock = context
    .map((c, i) => `[${i + 1}] ${c.title} (${c.path})\n${c.text}`)
    .join("\n\n");
  const system =
    CHAT_SYSTEM_PROMPT +
    (contextBlock
      ? `\n\nExcerpts from the archive:\n\n${contextBlock}`
      : "\n\n(The archive search found no relevant excerpts for this question.)");
  const messages = [...history, { role: "user", content: message }];
  let reply;
  try {
    reply = await aiCompleteMessages(ai, system, messages, fetchImpl);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `the chat failed: ${err.message}`);
  }
  if (!reply || !reply.trim()) {
    throw new HttpError(502, "the AI provider returned an empty reply");
  }
  return {
    reply,
    citations: chatCitations(context),
    model: ai.model ?? null,
  };
}

// ---------------------------------------------------------------------------
// Web search providers — swappable, honest about the free tier
//
//   wikipedia (default, keyless) — official MediaWiki API, free, rate-limited
//   brave    — free tier 2,000 requests/month, needs CHRONICLE_WEB_SEARCH_KEY
//   tavily   — free monthly credits, built for LLM research, needs a key
//   none     — research answers from the archive only

export function readWebSearchConfig(env) {
  const provider = (
    trimmed(env, "CHRONICLE_WEB_SEARCH_PROVIDER") || "wikipedia"
  ).toLowerCase();
  const apiKey = trimmed(env, "CHRONICLE_WEB_SEARCH_KEY") || null;
  let count = parseInt(trimmed(env, "CHRONICLE_WEB_SEARCH_COUNT") || "5", 10);
  if (!Number.isFinite(count)) count = 5;
  count = Math.max(1, Math.min(count, 8));
  let timeoutMs = parseInt(
    trimmed(env, "CHRONICLE_WEB_SEARCH_TIMEOUT_MS") || "7000",
    10,
  );
  if (!Number.isFinite(timeoutMs)) timeoutMs = 7000;
  timeoutMs = Math.max(1000, Math.min(timeoutMs, 10000));
  const known = ["wikipedia", "brave", "tavily", "none"].includes(provider);
  return {
    provider: known ? provider : "wikipedia",
    apiKey,
    count,
    timeoutMs,
  };
}

/** True when research may query the web (wikipedia needs no key). */
export function webSearchAvailable(config) {
  if (config && typeof config.search === "function") return true; // injected
  if (!config || config.provider === "none") return false;
  if (config.provider === "wikipedia") return true;
  return Boolean(config.apiKey);
}

function stripHtmlTags(text) {
  return String(text ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * One web search. `config` is readWebSearchConfig output, or an injected
 * `{search: async (query) => results}` for tests. Returns
 * [{title, url, snippet}], best first.
 */
export async function webSearch(config, query, fetchImpl = globalThis.fetch) {
  if (config && typeof config.search === "function") {
    const results = await config.search(query);
    return Array.isArray(results) ? results : [];
  }
  if (!webSearchAvailable(config)) {
    throw new HttpError(503, "web search is not configured");
  }
  const count = config.count ?? 5;
  if (config.provider === "brave") {
    const url =
      "https://api.search.brave.com/res/v1/web/search?q=" +
      `${encodeURIComponent(query)}&count=${count}`;
    const response = await providerFetch(
      url,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          "x-subscription-token": config.apiKey ?? "",
        },
      },
      config.timeoutMs,
      fetchImpl,
    );
    if (!response.ok) await providerHttpError(response);
    const data = await response.json().catch(() => null);
    return (data?.web?.results ?? [])
      .filter((r) => typeof r?.url === "string")
      .slice(0, count)
      .map((r) => ({
        title: stripHtmlTags(r.title) || r.url,
        url: r.url,
        snippet: stripHtmlTags(r.description).slice(0, 400),
      }));
  }
  if (config.provider === "tavily") {
    const response = await providerFetch(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          query,
          max_results: count,
          search_depth: "basic",
        }),
      },
      config.timeoutMs,
      fetchImpl,
    );
    if (!response.ok) await providerHttpError(response);
    const data = await response.json().catch(() => null);
    return (data?.results ?? [])
      .filter((r) => typeof r?.url === "string")
      .slice(0, count)
      .map((r) => ({
        title: stripHtmlTags(r.title) || r.url,
        url: r.url,
        snippet: stripHtmlTags(r.content).slice(0, 400),
      }));
  }
  // Wikipedia (keyless): official search API, snippet markup stripped.
  const url =
    "https://en.wikipedia.org/w/api.php?action=query&list=search" +
    `&srsearch=${encodeURIComponent(query)}&srlimit=${count}&format=json`;
  const response = await providerFetch(
    url,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent":
          "Chronicle/0.1 (personal archive; +https://github.com/Benji-10/chronicle)",
      },
    },
    config.timeoutMs,
    fetchImpl,
  );
  if (!response.ok) await providerHttpError(response);
  const data = await response.json().catch(() => null);
  return (data?.query?.search ?? [])
    .filter((r) => typeof r?.title === "string")
    .slice(0, count)
    .map((r) => ({
      title: r.title,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(
        r.title.replace(/ /g, "_"),
      )}`,
      snippet: stripHtmlTags(r.snippet).slice(0, 400),
    }));
}

// ---------------------------------------------------------------------------
// Research mode — durable jobs stepped past the function time limit
//
// Netlify's free tier has no background functions, so a research job is a
// row in research_jobs and each HTTP step advances it by ONE unit of work
// (one plan call, one batch of note retrieval, one web query, one synthesis
// call). The client loops POST …/step; a crashed step expires its lease and
// the next step retries; everything survives tabs closing and deploys.

export const RESEARCH_MAX_QUERY_CHARS = 1000;
export const RESEARCH_MAX_TOKENS = 3000;
const RESEARCH_LEASE_SECONDS = 30;
const RESEARCH_MAX_ATTEMPTS = 60;
const RESEARCH_NOTE_QUERIES = 3;
const RESEARCH_WEB_QUERIES = 3;
const RESEARCH_SOURCES_PER_KIND = 12;

export const RESEARCH_PLAN_PROMPT = [
  "You plan research inside Chronicle, a personal journal and life archive.",
  "Given the user's question, output ONLY a JSON object:",
  '{"note_queries": ["…", "…"], "web_queries": ["…", "…"]}',
  "note_queries are archive lookups — short keyword-style phrases likely to",
  "match the user's own notes about the question. web_queries are web",
  "lookups for facts the archive cannot hold (official names, dates,",
  "background, current state). 1–3 of each, most important first. No",
  "prose, no code fences, just the JSON object.",
].join("\n");

export const RESEARCH_REPORT_PROMPT = [
  "You write research briefs inside Chronicle, a personal journal and life",
  "archive. You receive a question and numbered sources: some are NOTE —",
  "excerpts from the user's own archive — and some are WEB — results from a",
  "web search. Write a structured markdown report answering the question.",
  "",
  "Structure:",
  "- Start with a `## Summary` of 2–3 sentences.",
  "- Then `## Findings` with short sections; keep the user's own notes and",
  "  the web clearly attributed — say which is which, they have different",
  "  authority: notes record what the user actually did or experienced;",
  "  web results give context the archive cannot.",
  "- Cite inline with [n] referring to the source numbers, e.g. [1], [3].",
  "  Every factual claim carries a citation.",
  "- If sources disagree, say so instead of averaging them.",
  "- End with `## Gaps`: what the sources don't answer, and what the user",
  "  might record next so their archive can answer it later.",
  "",
  "Never invent facts, dates or numbers. If a source is thin, cite what it",
  "does say and stop. Write in the user's language. No preamble before the",
  "`## Summary` heading.",
].join("\n");

function researchProgressOf(job, overrides = {}) {
  const progress = {
    phase: "planning",
    detail: "planning the research",
    notes: { done: 0, total: 0 },
    web: { done: 0, total: 0 },
    ...(job.progress ?? {}),
  };
  return { ...progress, ...overrides };
}

/** Row → the JSON the client sees (jsonb parsed, timestamps ISO, n added). */
export function serializeResearchJob(row) {
  if (!row) return null;
  const parse = (value) => {
    if (value === null || value === undefined) return value;
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value;
  };
  const iso = (value) =>
    value instanceof Date ? value.toISOString() : value ?? null;
  const sources = parse(row.sources) ?? [];
  return {
    id: row.id,
    query: row.query,
    include_web: Boolean(row.include_web),
    status: row.status,
    progress: researchProgressOf({ progress: parse(row.progress) ?? {} }),
    plan: parse(row.plan),
    sources: sources.map((source, index) => ({ n: index + 1, ...source })),
    report: row.report ?? null,
    error: row.error ?? null,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

/** Parse the model's plan JSON; fall back to the raw query on any doubt. */
function parseResearchPlan(raw, query, useWeb) {
  const text = stripResponseFence(String(raw ?? "").trim());
  const match = /\{[\s\S]*\}/.exec(text);
  let plan = null;
  if (match) {
    try {
      plan = JSON.parse(match[0]);
    } catch {
      plan = null;
    }
  }
  const clean = (value) =>
    Array.isArray(value)
      ? value
          .filter((item) => typeof item === "string" && item.trim())
          .map((item) => item.trim().slice(0, 200))
          .slice(0, value === plan?.note_queries ? RESEARCH_NOTE_QUERIES : RESEARCH_WEB_QUERIES)
      : [];
  let noteQueries = clean(plan?.note_queries);
  let webQueries = useWeb ? clean(plan?.web_queries) : [];
  if (!noteQueries.length) noteQueries = [query.slice(0, 200)];
  if (useWeb && !webQueries.length) webQueries = [query.slice(0, 200)];
  return { note_queries: noteQueries, web_queries: webQueries };
}

/**
 * Advance a research job by ONE unit of work and return its new state.
 * The lease keeps concurrent steps out; attempts bound runaway loops;
 * any failure marks the job failed with an honest message.
 */
export async function advanceResearchJob({
  repo,
  ai,
  embeddings,
  web,
  id,
  nowSeconds,
  fetchImpl,
}) {
  const row = await repo.getResearchJob(id);
  if (!row) throw new HttpError(404, `research job not found: ${id}`);
  const job = serializeResearchJob(row);
  if (job.status !== "queued" && job.status !== "running") return job;

  const leaseSeconds = row.lease_expires_at
    ? Date.parse(
        row.lease_expires_at instanceof Date
          ? row.lease_expires_at.toISOString()
          : String(row.lease_expires_at),
      ) / 1000
    : 0;
  if (leaseSeconds > nowSeconds && (row.attempts ?? 0) > 0) {
    throw new HttpError(
      409,
      "another step is still running for this job — poll again in a few seconds",
      { "retry-after": "5" },
    );
  }
  if ((row.attempts ?? 0) >= RESEARCH_MAX_ATTEMPTS) {
    const failed = { status: "failed", error: "too many step attempts", lease_expires_at: null };
    await repo.updateResearchJob(id, failed);
    return { ...job, ...failed, progress: job.progress };
  }
  await repo.updateResearchJob(id, {
    attempts: (row.attempts ?? 0) + 1,
    lease_expires_at: (nowSeconds + RESEARCH_LEASE_SECONDS) * 1000,
  });

  const patch = {};
  const progress = job.progress;
  try {
    if (progress.phase === "planning") {
      const useWeb = job.include_web && webSearchAvailable(web);
      const raw = await aiComplete(
        ai,
        RESEARCH_PLAN_PROMPT,
        `Question: ${job.query}\n\nReturn the JSON object only.`,
        fetchImpl,
      );
      const plan = parseResearchPlan(raw, job.query, useWeb);
      Object.assign(patch, {
        plan,
        progress: researchProgressOf(job, {
          phase: "notes",
          detail: "searching your notes",
          notes: { done: 0, total: plan.note_queries.length },
          web: { done: 0, total: plan.web_queries.length },
        }),
      });
    } else if (progress.phase === "notes") {
      const plan = job.plan ?? { note_queries: [job.query], web_queries: [] };
      const sources = [...job.sources];
      const seen = new Set(sources.map((s) => `${s.path}#${s.chunk_index ?? 0}`));
      for (const query of plan.note_queries ?? []) {
        const context = await retrieveContext(repo, embeddings, query, 4, fetchImpl);
        for (const item of context) {
          const key = `${item.path}#${item.chunkIndex ?? 0}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (sources.filter((s) => s.kind === "note").length >= RESEARCH_SOURCES_PER_KIND) break;
          sources.push({
            kind: "note",
            path: item.path,
            title: item.title,
            chunk_index: item.chunkIndex ?? 0,
            text: item.text,
          });
        }
      }
      const done = progress.notes?.total ?? plan.note_queries?.length ?? 0;
      const nextPhase = (job.plan?.web_queries ?? []).length ? "web" : "synthesis";
      Object.assign(patch, {
        sources,
        progress: researchProgressOf(job, {
          phase: nextPhase,
          detail:
            nextPhase === "web"
              ? "searching the web"
              : "writing the report",
          notes: { done, total: done },
          web: { done: 0, total: job.plan?.web_queries?.length ?? 0 },
        }),
      });
    } else if (progress.phase === "web") {
      const plan = job.plan ?? { note_queries: [], web_queries: [] };
      const index = progress.web?.done ?? 0;
      const query = (plan.web_queries ?? [])[index] ?? job.query;
      let results = [];
      try {
        results = await webSearch(web, query, fetchImpl);
      } catch (err) {
        // One flaky search provider must not kill the job — the subquery
        // contributes nothing and the report still lands.
        console.warn(
          "chronicle: web search failed for",
          query,
          err?.detail ?? err?.message ?? err,
        );
      }
      const sources = [...job.sources];
      const seenUrls = new Set(
        sources.filter((s) => s.kind === "web").map((s) => s.url),
      );
      for (const result of results.slice(0, 4)) {
        if (seenUrls.has(result.url)) continue;
        if (sources.filter((s) => s.kind === "web").length >= RESEARCH_SOURCES_PER_KIND) break;
        seenUrls.add(result.url);
        sources.push({
          kind: "web",
          title: result.title,
          url: result.url,
          text: result.snippet,
        });
      }
      const done = index + 1;
      const total = plan.web_queries?.length ?? done;
      Object.assign(patch, {
        sources,
        progress: researchProgressOf(job, {
          phase: done >= total ? "synthesis" : "web",
          detail: done >= total ? "writing the report" : "searching the web",
          web: { done, total },
        }),
      });
    } else if (progress.phase === "synthesis") {
      const lines = [];
      for (const source of job.sources) {
        const label =
          source.kind === "note"
            ? `NOTE — ${source.title} (Chronicle note: ${source.path})`
            : `WEB — ${source.title} (${source.url})`;
        lines.push(`[${lines.length + 1}] ${label}\n${source.text ?? source.snippet ?? ""}`);
      }
      const report = await aiComplete(
        ai,
        RESEARCH_REPORT_PROMPT,
        `Question: ${job.query}\n\nSources:\n\n${lines.join("\n\n")}`,
        fetchImpl,
      );
      if (!report.trim()) {
        throw new HttpError(502, "the AI provider returned an empty report");
      }
      const citations = job.sources.map((source, index) => ({
        n: index + 1,
        kind: source.kind,
        title: source.title,
        ...(source.kind === "note"
          ? { path: source.path }
          : { url: source.url }),
        snippet: excerptOf(source.text ?? source.snippet ?? "", 180),
      }));
      Object.assign(patch, {
        report,
        sources: job.sources,
        status: "done",
        progress: researchProgressOf(job, {
          phase: "complete",
          detail: "done",
        }),
      });
      patch.sources = citations;
    } else {
      // Unknown phase: terminal to avoid loops.
      Object.assign(patch, { status: "failed", error: `unknown phase: ${progress.phase}` });
    }
  } catch (err) {
    const failed = {
      status: "failed",
      error:
        err instanceof HttpError
          ? err.detail
          : `the research step failed: ${err?.message ?? err}`,
      lease_expires_at: null,
    };
    await repo.updateResearchJob(id, failed);
    return { ...job, ...failed, progress: job.progress };
  }
  const finish = { ...patch, lease_expires_at: null };
  await repo.updateResearchJob(id, finish);
  return {
    ...job,
    ...finish,
    progress: finish.progress ?? job.progress,
    sources: finish.sources ?? job.sources,
  };
}

// ---------------------------------------------------------------------------
// Request handling

function clientIp(req, context) {
  const nf = req.headers.get("x-nf-client-connection-ip");
  if (nf) return nf.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  if (context && typeof context.ip === "string" && context.ip) return context.ip;
  return "unknown";
}

async function readJson(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "invalid JSON body");
  }
  return body;
}

function needRepo(repo) {
  if (!repo) {
    throw new HttpError(
      503,
      "database is not configured: set DATABASE_URL (the Neon connection string) " +
        "in the site environment variables (Functions scope), then redeploy",
    );
  }
  return repo;
}

function applyCors(req, config, response) {
  const origin = req.headers.get("origin");
  if (origin && config.corsOrigins.includes(origin)) {
    response.headers.set("access-control-allow-origin", origin);
    response.headers.set("access-control-allow-credentials", "true");
    response.headers.set("vary", "Origin");
  }
  return response;
}

function preflight(req, config) {
  const response = new Response(null, {
    status: 204,
    headers: { allow: "GET, POST, PUT, DELETE, OPTIONS" },
  });
  return applyCors(req, config, response);
}

function loginCookie(token, days, secure) {
  return (
    `${SESSION_COOKIE}=${token}; Path=/api; Max-Age=${days * 86400}` +
    `; HttpOnly; SameSite=None${secure ? "; Secure" : ""}`
  );
}

function logoutCookie(secure) {
  return (
    `${SESSION_COOKIE}=; Path=/api; Max-Age=0; HttpOnly; SameSite=None` +
    `${secure ? "; Secure" : ""}`
  );
}

/**
 * The API router. `deps` is injectable for tests:
 *   repo    — repository (see makeSqlRepo); null = DATABASE_URL missing
 *   auth    — readAuthConfig(env); defaults to process.env
 *   now     — seconds since epoch, or a () => seconds function
 *   context — Netlify function context (client IP fallback)
 */
export async function handleApi(req, deps = {}) {
  const config = deps.auth ?? readAuthConfig(process.env);
  const nowFn = deps.now ?? (() => Date.now() / 1000);
  const now = () => (typeof nowFn === "function" ? nowFn() : nowFn);
  const url = new URL(req.url, "https://chronicle.invalid");
  let path = url.pathname;
  if (path.startsWith("/.netlify/functions/api")) {
    path = path.slice("/.netlify/functions/api".length) || "/";
  } else if (path.startsWith("/api")) {
    path = path.slice("/api".length) || "/";
  }
  try {
    if (req.method === "OPTIONS") return preflight(req, config);

    if (!PUBLIC_PATHS.has(path)) {
      // Fail closed: this deployment is public, so notes require a session
      // even before a password is configured (unlike localhost, spec §8).
      if (!config.authEnabled) {
        return applyCors(
          req,
          config,
          jsonResponse(401, {
            detail:
              "authentication is not configured: set CHRONICLE_PASSWORD (or " +
              "CHRONICLE_PASSWORD_HASH) plus CHRONICLE_SESSION_SECRET in the " +
              "site environment variables (Functions scope), then redeploy",
          }),
        );
      }
      // The nightly index tick has no session: with CHRONICLE_CRON_SECRET
      // set, that secret in a header authorises exactly one call —
      // POST /ai/index-pending, the same sweep the scheduled function
      // runs in-process. Everything else still needs the session.
      const cronHeader = req.headers.get("x-chronicle-cron") ?? "";
      const cronOk =
        Boolean(config.cronSecret) &&
        path === "/ai/index-pending" &&
        req.method === "POST" &&
        timingSafeEqualStrings(cronHeader, config.cronSecret);
      if (!cronOk) {
        const token = getCookie(req, SESSION_COOKIE);
        if (
          !config.sessionSecret ||
          !verifyToken(token, config.sessionSecret, now())
        ) {
          return applyCors(
            req,
            config,
            jsonResponse(401, { detail: "authentication required" }),
          );
        }
      }
    }

    const q = (name) => url.searchParams.get(name);
    let limit = parseInt(q("limit") ?? "50", 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.max(1, Math.min(limit, 200));

    // --- research jobs: dynamic /research/jobs/{id}[/step] routes ----------
    const jobMatch = /^\/research\/jobs\/([0-9a-fA-F-]{8,64})$/.exec(path);
    const stepMatch = /^\/research\/jobs\/([0-9a-fA-F-]{8,64})\/step$/.exec(path);
    if (jobMatch || stepMatch) {
      const repo = needRepo(deps.repo);
      const id = (jobMatch ?? stepMatch)[1];
      if (stepMatch && req.method === "POST") {
        const job = await advanceResearchJob({
          repo,
          ai: deps.ai ?? readAiConfig(process.env),
          embeddings: deps.embeddings ?? readEmbeddingsConfig(process.env),
          web: deps.web ?? readWebSearchConfig(process.env),
          id,
          nowSeconds: now(),
          fetchImpl: deps.fetchImpl,
        });
        return applyCors(req, config, jsonResponse(200, job));
      }
      if (jobMatch && req.method === "GET") {
        const row = await repo.getResearchJob(id);
        if (!row) throw new HttpError(404, `research job not found: ${id}`);
        return applyCors(
          req,
          config,
          jsonResponse(200, serializeResearchJob(row)),
        );
      }
      if (jobMatch && req.method === "DELETE") {
        const row = await repo.getResearchJob(id);
        if (!row) throw new HttpError(404, `research job not found: ${id}`);
        if (row.status === "queued" || row.status === "running") {
          await repo.updateResearchJob(id, { status: "cancelled", lease_expires_at: null });
        } else {
          await repo.deleteResearchJob(id);
        }
        return applyCors(
          req,
          config,
          jsonResponse(200, { cancelled: true }),
        );
      }
      throw new HttpError(405, "Method Not Allowed");
    }

    switch (`${req.method} ${path}`) {
      case "GET /health":
        return applyCors(
          req,
          config,
          jsonResponse(200, {
            status: "ok",
            app: APP_NAME,
            version: APP_VERSION,
          }),
        );

      case "GET /auth/session": {
        const authenticated =
          config.authEnabled &&
          Boolean(config.sessionSecret) &&
          verifyToken(getCookie(req, SESSION_COOKIE), config.sessionSecret, now());
        return applyCors(
          req,
          config,
          jsonResponse(200, { auth_required: true, authenticated }),
        );
      }

      case "POST /auth/login": {
        if (!config.authEnabled) {
          throw new HttpError(
            503,
            "authentication is not configured: set CHRONICLE_PASSWORD (or " +
              "CHRONICLE_PASSWORD_HASH) plus CHRONICLE_SESSION_SECRET in the " +
              "site environment variables (Functions scope), then redeploy",
          );
        }
        if (!config.sessionSecret) {
          throw new HttpError(
            500,
            "CHRONICLE_SESSION_SECRET is required when authentication is " +
              "enabled (openssl rand -hex 32)",
          );
        }
        const repo = needRepo(deps.repo);
        const body = await readJson(req);
        const password = typeof body.password === "string" ? body.password : "";
        const ip = clientIp(req, deps.context);
        if (
          (await repo.countRecentFailures(ip, THROTTLE_WINDOW_SECONDS)) >=
          THROTTLE_MAX_FAILURES
        ) {
          throw new HttpError(429, "too many failed attempts; wait a few minutes", {
            "retry-after": "900",
          });
        }
        if (!verifyPassword(password, config)) {
          await repo.recordLoginFailure(ip);
          throw new HttpError(401, "incorrect password");
        }
        await repo.clearLoginFailures(ip);
        const token = issueToken(config.sessionSecret, config.sessionDays, now());
        const expires = new Date((now() + config.sessionDays * 86400) * 1000);
        return applyCors(
          req,
          config,
          jsonResponse(
            200,
            {
              auth_required: true,
              authenticated: true,
              expires_at: expires.toISOString(),
            },
            {
              "set-cookie": loginCookie(
                token,
                config.sessionDays,
                config.cookieSecure,
              ),
            },
          ),
        );
      }

      case "POST /auth/logout":
        return applyCors(
          req,
          config,
          jsonResponse(
            200,
            { authenticated: false },
            { "set-cookie": logoutCookie(config.cookieSecure) },
          ),
        );

      case "GET /notes": {
        const repo = needRepo(deps.repo);
        const notes = await allNotes(repo);
        return applyCors(
          req,
          config,
          jsonResponse(200, notes.map((row) => noteInfo(row.path, row.content))),
        );
      }

      case "GET /notes/tree": {
        const repo = needRepo(deps.repo);
        const notes = await allNotes(repo);
        const rootNode = { name: "", path: "", children: {}, notes: [] };
        for (const info of notes.map((row) => noteInfo(row.path, row.content))) {
          let node = rootNode;
          const parts = info.path.split("/");
          let prefix = "";
          for (const part of parts.slice(0, -1)) {
            prefix = prefix ? `${prefix}/${part}` : part;
            if (!node.children[part]) {
              node.children[part] = {
                name: part,
                path: prefix,
                children: {},
                notes: [],
              };
            }
            node = node.children[part];
          }
          node.notes.push(info);
        }
        return applyCors(req, config, jsonResponse(200, rootNode));
      }

      case "POST /notes": {
        const repo = needRepo(deps.repo);
        const body = await readJson(req);
        if (typeof body.path !== "string") {
          throw new HttpError(400, "path is required");
        }
        const content = typeof body.content === "string" ? body.content : "";
        const created = await createNote(
          repo,
          now(),
          body.path,
          content,
          body.meta && typeof body.meta === "object" && !Array.isArray(body.meta)
            ? body.meta
            : null,
        );
        await deps.indexer?.noteChanged(created.path);
        return applyCors(req, config, jsonResponse(200, created));
      }

      case "POST /notes/rename": {
        const repo = needRepo(deps.repo);
        const body = await readJson(req);
        if (
          typeof body.old_path !== "string" ||
          typeof body.new_path !== "string"
        ) {
          throw new HttpError(400, "old_path and new_path are required");
        }
        const result = await renameNote(repo, body.old_path, body.new_path);
        if (deps.indexer) {
          const oldRel = safeRelPath(body.old_path);
          await deps.indexer.noteRenamed(oldRel, result.path);
          for (const touched of result._touched ?? []) {
            await deps.indexer.noteChanged(touched);
          }
        }
        const { _touched, ...payload } = result;
        return applyCors(req, config, jsonResponse(200, payload));
      }

      case "GET /note": {
        const repo = needRepo(deps.repo);
        const path = q("path");
        if (path === null) throw new HttpError(400, "path is required");
        const detail = await readNoteDetail(repo, path);
        return applyCors(req, config, jsonResponse(200, detail));
      }

      case "PUT /note": {
        const repo = needRepo(deps.repo);
        const body = await readJson(req);
        if (typeof body.path !== "string" || typeof body.content !== "string") {
          throw new HttpError(400, "path and content are required");
        }
        const result = await writeNote(
          repo,
          now(),
          body.path,
          body.content,
          body.expected_updated === undefined ? null : body.expected_updated,
        );
        await deps.indexer?.noteChanged(result.path);
        return applyCors(req, config, jsonResponse(200, result));
      }

      case "DELETE /note": {
        const repo = needRepo(deps.repo);
        const path = q("path");
        if (path === null) throw new HttpError(400, "path is required");
        const result = await removeNote(repo, path);
        await deps.indexer?.noteDeleted(result.path);
        return applyCors(req, config, jsonResponse(200, result));
      }

      case "GET /daily": {
        const repo = needRepo(deps.repo);
        const raw = q("date");
        // Python: date.fromisoformat(date_iso) if date_iso else date.today()
        // — an empty date means "today", exactly like a missing one.
        const day = raw ? toDate(raw) : utcDay(now());
        if (!day) throw new HttpError(400, `invalid date: ${raw}`);
        const rel = await ensureDailyNote(repo, now(), day);
        const detail = await readNoteDetail(repo, rel);
        return applyCors(req, config, jsonResponse(200, detail));
      }

      case "POST /quick-capture": {
        const repo = needRepo(deps.repo);
        const body = await readJson(req);
        const result = await quickCapture(repo, now(), body);
        await deps.indexer?.noteChanged(result.path);
        return applyCors(req, config, jsonResponse(200, result));
      }

      case "GET /backlinks": {
        const repo = needRepo(deps.repo);
        const path = q("path");
        if (path === null) throw new HttpError(400, "path is required");
        const rel = safeRelPath(path);
        if (!rel.toLowerCase().endsWith(".md") || !(await repo.getNote(rel))) {
          throw new HttpError(404, `note not found: ${path}`);
        }
        return applyCors(
          req,
          config,
          jsonResponse(200, await backlinksFor(repo, rel)),
        );
      }

      case "GET /broken-links": {
        const repo = needRepo(deps.repo);
        const notes = await allNotes(repo);
        const index = buildIndex(notes);
        const broken = [];
        for (const { path, content } of notes) {
          for (const match of content.matchAll(WIKILINK_RE)) {
            if (resolveTarget(match[1], index, normTarget(path)) === null) {
              broken.push({ source: path, target: match[1].trim() });
            }
          }
        }
        return applyCors(req, config, jsonResponse(200, broken));
      }

      case "GET /related": {
        const repo = needRepo(deps.repo);
        const path = q("path");
        if (path === null) throw new HttpError(400, "path is required");
        const rel = safeRelPath(path);
        if (!rel.toLowerCase().endsWith(".md")) {
          throw new HttpError(404, `note not found: ${path}`);
        }
        const row = await repo.getNote(rel);
        if (!row) throw new HttpError(404, `note not found: ${path}`);
        const notes = await allNotes(repo);
        const index = buildIndex(notes);
        const source = normTarget(rel);
        const outgoing = [];
        const seen = new Set();
        for (const match of row.content.matchAll(WIKILINK_RE)) {
          const resolved = resolveTarget(match[1], index, source);
          if (resolved === null || resolved === source || seen.has(resolved)) {
            continue;
          }
          seen.add(resolved);
          outgoing.push(linkSummary(notes, resolved));
        }
        const linkMap = new Map();
        for (const note of notes) {
          const targets = new Set();
          for (const match of note.content.matchAll(WIKILINK_RE)) {
            const resolved = resolveTarget(
              match[1],
              index,
              normTarget(note.path),
            );
            if (resolved !== null && resolved !== normTarget(note.path)) {
              targets.add(resolved);
            }
          }
          linkMap.set(normTarget(note.path), targets);
        }
        const sourceTargets = linkMap.get(source) ?? new Set();
        const related = [];
        for (const [other, targets] of linkMap) {
          if (other === source) continue;
          let shared = 0;
          for (const target of targets) {
            if (sourceTargets.has(target)) shared += 1;
          }
          if (shared > 0) {
            related.push({ ...linkSummary(notes, other), shared });
          }
        }
        related.sort((a, b) => b.shared - a.shared || (a.path < b.path ? -1 : 1));
        return applyCors(
          req,
          config,
          jsonResponse(200, { outgoing, related: related.slice(0, 10) }),
        );
      }

      case "GET /stats":
        return applyCors(
          req,
          config,
          jsonResponse(200, await computeStats(needRepo(deps.repo), now())),
        );

      case "GET /graph": {
        // Nodes (every note, orphans included) + deduplicated resolved-link
        // edges between distinct notes — the graph view's data (spec §4.5).
        const repo = needRepo(deps.repo);
        const notes = await allNotes(repo);
        const index = buildIndex(notes);
        const nodes = [];
        const edges = [];
        const seenEdges = new Set();
        for (const { path, content } of notes) {
          const source = normTarget(path);
          nodes.push(noteInfo(path, content));
          for (const match of content.matchAll(WIKILINK_RE)) {
            const resolved = resolveTarget(match[1], index, source);
            if (resolved === null || resolved === source) continue;
            const key = `${source}\u0000${resolved}`;
            if (seenEdges.has(key)) continue;
            seenEdges.add(key);
            edges.push({ source: path, target: `${resolved}.md` });
          }
        }
        return applyCors(
          req,
          config,
          jsonResponse(200, { nodes, edges }),
        );
      }

      case "GET /search": {
        const repo = needRepo(deps.repo);
        const query = q("q") ?? "";
        const embeddings = deps.embeddings ?? readEmbeddingsConfig(process.env);
        // Contract-stable: the same SearchHit list whether or not the
        // semantic layer is configured — hybrid RRF (pgvector + BM25) when
        // it is, the substring baseline when it is not.
        const hits = embeddingsAvailable(embeddings)
          ? await hybridSearchNotes(repo, embeddings, query, limit)
          : await searchNotes(repo, query, limit);
        return applyCors(req, config, jsonResponse(200, hits));
      }

      case "POST /research": {
        const repo = needRepo(deps.repo);
        const ai = deps.ai ?? readAiConfig(process.env);
        if (!aiAvailable(ai)) {
          throw new HttpError(
            503,
            "research mode is not configured: set CHRONICLE_AI_API_KEY in " +
              "the site environment variables (Functions scope) — any " +
              "OpenAI-compatible provider or a Google AI Studio (Gemini) key " +
              "works, then redeploy",
          );
        }
        const body = await readJson(req);
        const query =
          typeof body.query === "string" ? body.query.trim() : "";
        if (query.length < 2) {
          throw new HttpError(
            400,
            "query is required (at least 2 characters)",
          );
        }
        if (query.length > RESEARCH_MAX_QUERY_CHARS) {
          throw new HttpError(
            413,
            `query too long: ${query.length} characters ` +
              `(limit ${RESEARCH_MAX_QUERY_CHARS})`,
          );
        }
        const web = deps.web ?? readWebSearchConfig(process.env);
        const useWeb = body.include_web !== false && webSearchAvailable(web);
        const id = randomUUID();
        await repo.createResearchJob({
          id,
          query,
          include_web: useWeb,
          status: "running",
          progress: {
            phase: "planning",
            detail: "planning the research",
            notes: { done: 0, total: 0 },
            web: { done: 0, total: 0 },
          },
          sources: [],
        });
        // The first step (planning) runs inline so the UI sees the plan
        // immediately; every later step is the client's POST …/step loop.
        const job = await advanceResearchJob({
          repo,
          ai,
          embeddings: deps.embeddings ?? readEmbeddingsConfig(process.env),
          web,
          id,
          nowSeconds: now(),
          fetchImpl: deps.fetchImpl,
        });
        if (job.status === "failed") {
          throw new HttpError(502, job.error ?? "the research could not start");
        }
        return applyCors(req, config, jsonResponse(202, job));
      }

      case "GET /research/jobs": {
        const repo = needRepo(deps.repo);
        const rows = await repo.listResearchJobs(20);
        return applyCors(
          req,
          config,
          jsonResponse(200, { jobs: rows.map(serializeResearchJob) }),
        );
      }

      case "GET /ai/status": {
        // The editor hides the Retouch button unless this reports enabled;
        // Search/Chat/Research read the same payload for their own gating.
        const ai = deps.ai ?? readAiConfig(process.env);
        const embeddings =
          deps.embeddings ?? readEmbeddingsConfig(process.env);
        const web = deps.web ?? readWebSearchConfig(process.env);
        return applyCors(
          req,
          config,
          jsonResponse(200, {
            enabled: aiAvailable(ai),
            model: aiAvailable(ai) ? ai.model ?? null : null,
            chat: aiAvailable(ai),
            research: aiAvailable(ai),
            embeddings: {
              enabled: embeddingsAvailable(embeddings),
              model: embeddingsAvailable(embeddings)
                ? embeddings.model ?? null
                : null,
              dim: EMBEDDING_DIM,
            },
            web_search: {
              enabled: webSearchAvailable(web),
              provider: webSearchAvailable(web) ? web.provider : null,
            },
          }),
        );
      }

      case "POST /ai/retouch": {
        const ai = deps.ai ?? readAiConfig(process.env);
        if (!aiAvailable(ai)) {
          throw new HttpError(
            503,
            "AI retouch is not configured: set CHRONICLE_AI_API_KEY in the " +
              "site environment variables (Functions scope) — any " +
              "OpenAI-compatible provider works (CHRONICLE_AI_BASE_URL, " +
              "CHRONICLE_AI_MODEL), then redeploy",
          );
        }
        const body = await readJson(req);
        const text = typeof body.text === "string" ? body.text : "";
        if (!text.trim()) throw new HttpError(400, "text is required");
        if (text.length > RETOUCH_MAX_CHARS) {
          throw new HttpError(
            413,
            `entry too long to retouch: ${text.length} characters ` +
              `(limit ${RETOUCH_MAX_CHARS}) — split it up or shorten it`,
          );
        }
        let rewritten;
        try {
          rewritten = await aiComplete(
            ai,
            RETOUCH_SYSTEM_PROMPT,
            text,
            deps.fetchImpl,
          );
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(502, `the retouch failed: ${err.message}`);
        }
        if (!rewritten || !rewritten.trim()) {
          throw new HttpError(502, "the AI provider returned an empty rewrite");
        }
        return applyCors(
          req,
          config,
          jsonResponse(200, {
            text: rewritten,
            model: ai.model ?? null,
          }),
        );
      }

      case "POST /ai/chat/sources": {
        // Retrieval only — no LLM, no AI key, same session auth: the
        // links land while the completion is still thinking and stay up
        // when a busy provider fails the reply.
        const body = await readJson(req);
        const embeddings =
          deps.embeddings ?? readEmbeddingsConfig(process.env);
        const result = await chatSources(
          needRepo(deps.repo),
          embeddings,
          body,
          deps.fetchImpl,
        );
        return applyCors(req, config, jsonResponse(200, result));
      }

      case "POST /ai/chat": {
        const ai = deps.ai ?? readAiConfig(process.env);
        if (!aiAvailable(ai)) {
          throw new HttpError(
            503,
            "AI chat is not configured: set CHRONICLE_AI_API_KEY in the " +
              "site environment variables (Functions scope) — any " +
              "OpenAI-compatible provider or a Google AI Studio (Gemini) key " +
              "works (CHRONICLE_AI_BASE_URL, CHRONICLE_AI_MODEL), then redeploy",
          );
        }
        const body = await readJson(req);
        const embeddings =
          deps.embeddings ?? readEmbeddingsConfig(process.env);
        const result = await chatReply(
          needRepo(deps.repo),
          ai,
          embeddings,
          body,
          deps.fetchImpl,
        );
        return applyCors(req, config, jsonResponse(200, result));
      }

      case "POST /ai/reindex": {
        const embeddings =
          deps.embeddings ?? readEmbeddingsConfig(process.env);
        const result = await reindexNotes(
          needRepo(deps.repo),
          embeddings,
          5,
          deps.fetchImpl,
        );
        return applyCors(req, config, jsonResponse(200, result));
      }

      case "POST /ai/index-pending": {
        const embeddings =
          deps.embeddings ?? readEmbeddingsConfig(process.env);
        // One bounded batch per call, like /ai/reindex — callers repeat
        // until remaining is 0 (the scheduled tick runs unbounded within
        // its own time budget instead).
        const result = await indexPendingNotes(needRepo(deps.repo), embeddings, {
          fetchImpl: deps.fetchImpl,
          batch: 5,
          maxNotes: 5,
        });
        return applyCors(req, config, jsonResponse(200, result));
      }

      default: {
        // Same path with another method → 405, like FastAPI.
        const knownPaths = new Set([
          "/health",
          "/auth/session",
          "/auth/login",
          "/auth/logout",
          "/notes",
          "/notes/tree",
          "/notes/rename",
          "/note",
          "/daily",
          "/quick-capture",
          "/backlinks",
          "/broken-links",
          "/related",
          "/stats",
          "/graph",
          "/search",
          "/ai/status",
          "/ai/retouch",
          "/ai/chat",
          "/ai/chat/sources",
          "/ai/reindex",
          "/ai/index-pending",
          "/research",
          "/research/jobs",
        ]);
        if (knownPaths.has(path)) {
          return applyCors(
            req,
            config,
            jsonResponse(405, { detail: "Method Not Allowed" }),
          );
        }
        if (
          NOT_IMPLEMENTED_PREFIXES.some(
            (prefix) => path === prefix || path.startsWith(`${prefix}/`),
          )
        ) {
          return applyCors(
            req,
            config,
            jsonResponse(501, {
              detail:
                "not implemented on the Neon Functions backend: this " +
                "endpoint needs the full Chronicle backend (see README, " +
                '"Using Chronicle before the cloud VM")',
            }),
          );
        }
        return applyCors(req, config, jsonResponse(404, { detail: "Not Found" }));
      }
    }
  } catch (err) {
    if (err instanceof HttpError) {
      return applyCors(
        req,
        config,
        jsonResponse(err.status, { detail: err.detail }, err.headers),
      );
    }
    console.error("chronicle api error:", err);
    return applyCors(
      req,
      config,
      jsonResponse(500, { detail: `internal error: ${err.message}` }),
    );
  }
}

// ---------------------------------------------------------------------------
// Platform bindings shared by the Netlify function entry points (api.mjs
// and the scheduled index tick). _lib.mjs itself stays import-free.

/**
 * Lazily construct the Neon HTTP client (imported only when first used).
 */
export function makeNeonDb(connString) {
  let client = null;
  return {
    async query(text, params = []) {
      if (client === null) {
        const { neon } = await import("@neondatabase/serverless");
        client = neon(connString);
      }
      // One statement per call: sql.query takes $1 placeholders and returns
      // row arrays — the sql function itself is tagged-template-only in
      // @neondatabase/serverless 1.2, so client(text, params) is rejected.
      const rows = await client.query(text, params);
      return { rows };
    },
  };
}
