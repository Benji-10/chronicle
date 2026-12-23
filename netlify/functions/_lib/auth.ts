/**
 * Authentication for the Chronicle stopgap backend — a TypeScript port of
 * backend/chronicle/auth.py (spec v1.1 §3.2, §8).
 *
 * Byte-compatible with the Python implementation on purpose:
 *  - CHRONICLE_PASSWORD_HASH uses the same `scrypt:N:r:p:salt:digest` format,
 *    so the value generated with `python -m chronicle.auth` works unchanged.
 *  - Session tokens use the same v1.<exp>.<HMAC-SHA256> construction over
 *    "chronicle-session-v1|<exp>", so cookies issued by either backend verify
 *    on the other.
 *
 * One deliberate divergence for a *published* Netlify deployment: the Python
 * default leaves the API open when no password is configured (localhost
 * convenience). Here that state refuses to serve data (503) — a public URL
 * must never serve an open archive.
 */
import {
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

export const SESSION_COOKIE = "chronicle_session";
const TOKEN_VERSION = "v1";
const TOKEN_CONTEXT = "chronicle-session-v1";
const TOKEN_LEEWAY_SECONDS = 60;

const SCRYPT_N = 2 ** 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_DKLEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** Paths that stay reachable without a session (mirrors auth.py). */
export const PUBLIC_PATHS = new Set([
  "/api/health",
  "/api/auth/login",
  "/api/auth/session",
  "/api/auth/logout",
]);

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

export function passwordHash(): string {
  return env("CHRONICLE_PASSWORD_HASH");
}

export function authEnabled(): boolean {
  return Boolean(passwordHash() || env("CHRONICLE_PASSWORD"));
}

export function sessionSecret(): string | null {
  const secret = env("CHRONICLE_SESSION_SECRET");
  return secret || null;
}

export function sessionDays(): number {
  const days = Number.parseInt(env("CHRONICLE_SESSION_DAYS") || "30", 10);
  return Number.isFinite(days) ? Math.max(days, 1) : 30;
}

// ---------------------------------------------------------------------------
// Password verification

function b64urlEncode(raw: Buffer): string {
  return raw
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function b64urlDecode(text: string): Buffer {
  const padding = "=".repeat((4 - (text.length % 4)) % 4);
  return Buffer.from(
    (text + padding).replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );
}

/** Salted scrypt hash — same encoding as `python -m chronicle.auth`. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const digest = scryptSync(password, salt, SCRYPT_DKLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    b64urlEncode(salt),
    b64urlEncode(digest),
  ].join(":");
}

export function checkPasswordHash(password: string, encoded: string): boolean {
  const parts = encoded.split(":");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) {
    return false;
  }
  try {
    const digest = scryptSync(password, b64urlDecode(parts[4]), SCRYPT_DKLEN, {
      N: n,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    const expected = b64urlDecode(parts[5]);
    return (
      digest.length === expected.length && timingSafeEqual(digest, expected)
    );
  } catch {
    return false;
  }
}

export function verifyPassword(candidate: string): boolean {
  const encoded = passwordHash();
  if (encoded) return checkPasswordHash(candidate, encoded);
  const plaintext = env("CHRONICLE_PASSWORD");
  if (plaintext) {
    const a = Buffer.from(candidate, "utf-8");
    const b = Buffer.from(plaintext, "utf-8");
    return a.length === b.length && timingSafeEqual(a, b);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Session tokens

export function issueToken(
  secret: string,
  days: number,
  now?: number,
): string {
  const exp = Math.floor((now ?? Date.now() / 1000) + days * 86400);
  const signature = createHmac("sha256", secret)
    .update(`${TOKEN_CONTEXT}|${exp}`)
    .digest();
  return `${TOKEN_VERSION}.${exp}.${b64urlEncode(signature)}`;
}

export function verifyToken(
  token: string,
  secret: string,
  now?: number,
): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return false;
  const exp = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(exp)) return false;
  const current = now ?? Date.now() / 1000;
  if (exp < current - TOKEN_LEEWAY_SECONDS) return false;
  try {
    const signature = b64urlDecode(parts[2]);
    const expected = createHmac("sha256", secret)
      .update(`${TOKEN_CONTEXT}|${exp}`)
      .digest();
    return (
      signature.length === expected.length &&
      timingSafeEqual(signature, expected)
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Cookies (mirrors auth.py: HttpOnly, Secure, SameSite=None, Path=/api)

export function sessionCookie(token: string, days: number): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/api",
    `Max-Age=${days * 86400}`,
    "HttpOnly",
    "Secure",
    "SameSite=None",
  ].join("; ");
}

export function clearedSessionCookie(): string {
  return [
    `${SESSION_COOKIE}=`,
    "Path=/api",
    "Max-Age=0",
    "HttpOnly",
    "Secure",
    "SameSite=None",
  ].join("; ");
}

export function readSessionCookie(header: string | null): string {
  if (!header) return "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return rest.join("=");
  }
  return "";
}

// ---------------------------------------------------------------------------
// Login throttling (same limits as auth.py: 10 failures / 15 min per client,
// in-memory per warm function instance — best effort, documented in
// docs/STOPGAP.md).

const WINDOW_SECONDS = 900;
const MAX_FAILURES = 10;

class LoginThrottle {
  private failures = new Map<string, number[]>();

  allowed(key: string): boolean {
    const now = Date.now() / 1000;
    const recent = (this.failures.get(key) ?? []).filter(
      (stamp) => now - stamp < WINDOW_SECONDS,
    );
    this.failures.set(key, recent);
    return recent.length < MAX_FAILURES;
  }

  registerFailure(key: string): void {
    this.failures.set(key, [
      ...(this.failures.get(key) ?? []),
      Date.now() / 1000,
    ]);
  }

  reset(): void {
    this.failures.clear();
  }
}

export const LOGIN_THROTTLE = new LoginThrottle();

/** Test hook — the Python module has the same. */
export function resetThrottle(): void {
  LOGIN_THROTTLE.reset();
}
