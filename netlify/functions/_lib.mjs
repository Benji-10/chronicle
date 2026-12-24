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
 * Not implemented here (501): attachments, photographs, research mode —
 * they need the full backend on the VM (see README).
 */

import {
  createHash,
  createHmac,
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
  "/research",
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
  let changed = 0;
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
      changed += 1;
    }
  }
  return changed;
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
  return { path: newRel, notes_with_updated_links: updated };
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
  "explanations, no code fences.",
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
 *                           the function timeout for the site)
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
  return {
    apiKey,
    baseUrl,
    model,
    timeoutMs,
    maxTokens: RETOUCH_MAX_TOKENS,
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

/**
 * One completion. OpenAI-compatible chat-completions by default; Google
 * AI Studio base URLs are special-cased to Gemini's native API. Throws
 * HttpError(504) on timeout and HttpError(502) for anything else the
 * caller can show verbatim.
 */
export async function completeChat(
  config,
  systemPrompt,
  userText,
  fetchImpl = globalThis.fetch,
) {
  if (isGeminiBaseUrl(config.baseUrl)) {
    return completeGemini(config, systemPrompt, userText, fetchImpl);
  }
  const response = await providerFetch(
    `${config.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        temperature: 0.3,
        max_tokens: config.maxTokens ?? RETOUCH_MAX_TOKENS,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userText },
        ],
      }),
    },
    config.timeoutMs,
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
async function completeGemini(config, systemPrompt, userText, fetchImpl) {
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
        contents: [{ role: "user", parts: [{ text: userText }] }],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: config.maxTokens ?? RETOUCH_MAX_TOKENS,
        },
      }),
    },
    config.timeoutMs,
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
async function aiComplete(ai, systemPrompt, userText) {
  if (typeof ai.complete === "function") {
    const out = await ai.complete(systemPrompt, userText);
    return typeof out === "string" ? out : "";
  }
  return completeChat(ai, systemPrompt, userText);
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

    const q = (name) => url.searchParams.get(name);
    let limit = parseInt(q("limit") ?? "50", 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.max(1, Math.min(limit, 200));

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
        return applyCors(req, config, jsonResponse(200, result));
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
        return applyCors(req, config, jsonResponse(200, result));
      }

      case "DELETE /note": {
        const repo = needRepo(deps.repo);
        const path = q("path");
        if (path === null) throw new HttpError(400, "path is required");
        const result = await removeNote(repo, path);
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

      case "GET /search":
        return applyCors(
          req,
          config,
          jsonResponse(
            200,
            await searchNotes(needRepo(deps.repo), q("q") ?? "", limit),
          ),
        );

      case "GET /ai/status": {
        // The editor hides the Retouch button unless this reports enabled.
        const ai = deps.ai ?? readAiConfig(process.env);
        return applyCors(
          req,
          config,
          jsonResponse(200, {
            enabled: aiAvailable(ai),
            model: aiAvailable(ai) ? ai.model ?? null : null,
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
          rewritten = await aiComplete(ai, RETOUCH_SYSTEM_PROMPT, text);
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
