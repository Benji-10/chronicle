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
