/**
 * Tests for the Neon-backed notes API (netlify/functions/_lib.mjs) — run with
 * `node --test test/` from netlify/functions (no dependencies; Node 20+).
 *
 * The router is exercised end to end through handleApi against an in-memory
 * repository, which mirrors the SQL repository's semantics. The auth vectors
 * were produced by the *Python* implementation's exact crypto
 * (backend/chronicle/auth.py) to prove byte compatibility: a
 * CHRONICLE_PASSWORD_HASH generated with `python -m chronicle.auth` and a
 * session token issued by chronicle.auth.issue_token both verify here.
 *
 * The clock is frozen (NOW, 2026-12-17 12:00 UTC) so daily-note paths,
 * capture timestamps and streak statistics are deterministic.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import {
  APP_NAME,
  APP_VERSION,
  checkScryptHash,
  chunkNoteBody,
  completeChat,
  handleApi,
  isGeminiBaseUrl,
  issueToken,
  makeSqlRepo,
  readAuthConfig,
  readAiConfig,
  RETOUCH_SYSTEM_PROMPT,
  verifyToken,
} from "../_lib.mjs";

// --- Python interop vectors ------------------------------------------------
// password "correct horse battery staple", salt bytes 00..0f, hashlib.scrypt
// with chronicle.auth's parameters; token signed by chronicle.auth.issue_token.
const PASSWORD = "correct horse battery staple";
const PY_SCRYPT_HASH =
  "scrypt:32768:8:1:AAECAwQFBgcICQoLDA0ODw:eo40JB24mNWRdcaWU4xBdGepdf_laQaEJfFhiNMVnFg";
const SECRET = "smoke-secret";
// Token tail (base64url of the HMAC): ends ...PywOS + GAYaI (capital G).
const PY_TOKEN =
  "v1.4102444800.usGraLQ2GYq0SQg1MxjfZE2AUb34knFDEPywOS" + "GAYaI";
const PY_EXPIRED_TOKEN =
  "v1.1000000000.vWxpRGhgNR-tw3qa_Y43W1guvsn4o820jN7_ujZI_O8";

// Wednesday, 2026-12-17, 12:00 UTC.
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0) / 1000;
const TODAY = "2026-12-17";

// ---------------------------------------------------------------------------
// Harness

function baseAuth(overrides = {}) {
  return readAuthConfig({
    CHRONICLE_PASSWORD_HASH: PY_SCRYPT_HASH,
    CHRONICLE_SESSION_SECRET: SECRET,
    ...overrides,
  });
}

/** Euclidean cosine between two equal-length vectors. */
function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/** In-memory repository with the SQL repository's semantics. */
function makeRepo() {
  const notes = new Map();
  const failures = [];
  const chunks = new Map(); // path → [{chunk_index, content, chunk_hash, embedding}]
  const jobs = new Map(); // id → job row
  let clock = NOW;
  return {
    notes,
    chunks,
    jobs,
    tick(seconds) {
      clock += seconds;
    },
    // --- semantic index (note_chunks) --------------------------------
    async listChunkRows(path) {
      return [...(chunks.get(path) ?? [])];
    },
    async replaceChunks(path, rows) {
      chunks.set(
        path,
        rows.map((row) => ({
          chunk_index: row.index,
          content: row.content,
          chunk_hash: row.hash,
          embedding: row.embedding ?? null,
        })),
      );
    },
    async deleteChunks(path) {
      chunks.delete(path);
    },
    async renameChunks(oldPath, newPath) {
      if (chunks.has(oldPath)) {
        chunks.set(newPath, chunks.get(oldPath));
        chunks.delete(oldPath);
      }
    },
    async countChunks() {
      let count = 0;
      for (const rows of chunks.values()) {
        count += rows.filter((row) => Array.isArray(row.embedding)).length;
      }
      return count;
    },
    async searchChunksByVector(vector, limit) {
      const all = [];
      for (const [path, rows] of chunks) {
        for (const row of rows) {
          if (!Array.isArray(row.embedding)) continue;
          all.push({
            path,
            chunk_index: row.chunk_index,
            content: row.content,
            sim: cosine(vector, row.embedding),
          });
        }
      }
      all.sort((a, b) => b.sim - a.sim);
      return all.slice(0, limit);
    },
    // --- research jobs -----------------------------------------------
    async createResearchJob(job) {
      jobs.set(job.id, {
        attempts: 0,
        error: null,
        plan: null,
        report: null,
        sources: [],
        progress: {},
        ...job,
        include_web: Boolean(job.include_web),
        created_at: new Date(clock * 1000).toISOString(),
        updated_at: new Date(clock * 1000).toISOString(),
        lease_expires_at: null,
      });
    },
    async getResearchJob(id) {
      return jobs.get(id) ?? null;
    },
    async updateResearchJob(id, patch) {
      const row = jobs.get(id);
      if (!row) return;
      Object.assign(row, patch, {
        updated_at: new Date(clock * 1000).toISOString(),
      });
      if ("lease_expires_at" in patch) {
        row.lease_expires_at = patch.lease_expires_at
          ? new Date(patch.lease_expires_at).toISOString()
          : null;
      }
    },
    async listResearchJobs(limit) {
      return [...jobs.values()]
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
        .slice(0, limit);
    },
    async deleteResearchJob(id) {
      jobs.delete(id);
    },
    async listNotes() {
      return [...notes.entries()]
        .map(([path, content]) => ({ path, content }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    },
    async getNote(path) {
      return notes.has(path) ? { path, content: notes.get(path) } : null;
    },
    async insertNote(path, content) {
      if (notes.has(path)) {
        const error = new Error(`duplicate key: ${path}`);
        error.code = "23505";
        throw error;
      }
      notes.set(path, content);
    },
    async updateNote(path, content) {
      if (!notes.has(path)) throw new Error(`missing note: ${path}`);
      notes.set(path, content);
    },
    async renameNote(oldPath, newPath) {
      const content = notes.get(oldPath);
      if (content === undefined) throw new Error(`missing note: ${oldPath}`);
      notes.delete(oldPath);
      notes.set(newPath, content);
    },
    async deleteNote(path) {
      if (!notes.has(path)) throw new Error(`missing note: ${path}`);
      notes.delete(path);
    },
    async countRecentFailures(ip, windowSeconds) {
      const cutoff = Date.now() - windowSeconds * 1000;
      return failures.filter((f) => f.ip === ip && f.at >= cutoff).length;
    },
    async recordLoginFailure(ip) {
      failures.push({ ip, at: Date.now() });
    },
    async clearLoginFailures(ip) {
      for (let i = failures.length - 1; i >= 0; i -= 1) {
        if (failures[i].ip === ip) failures.splice(i, 1);
      }
    },
  };
}

function makeReq(method, path, options = {}) {
  const headers = {};
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.cookie) headers.cookie = options.cookie;
  if (options.ip) headers["x-nf-client-connection-ip"] = options.ip;
  if (options.origin) headers.origin = options.origin;
  return new Request(`https://chronicle.test${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function makeCaller(repo, auth = baseAuth(), ai) {
  return async function call(method, path, options = {}) {
    const res = await handleApi(makeReq(method, path, options), {
      repo,
      auth,
      now: options.now ?? NOW,
      context: { ip: "203.0.113.1" },
      ai: options.ai ?? ai,
      embeddings: options.embeddings,
      web: options.web,
      indexer: options.indexer,
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, headers: res.headers, body };
  };
}

async function signIn(call) {
  const res = await call("POST", "/api/auth/login", {
    body: { password: PASSWORD },
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie, "login must set the session cookie");
  return cookie.split(";")[0];
}

// ---------------------------------------------------------------------------
// Auth interop with the Python backend

describe("auth interop with the Python backend", () => {
  it("verifies a scrypt hash produced by python -m chronicle.auth", () => {
    assert.equal(checkScryptHash(PASSWORD, PY_SCRYPT_HASH), true);
    assert.equal(checkScryptHash("wrong password", PY_SCRYPT_HASH), false);
  });

  it("verifies a token issued by chronicle.auth.issue_token", () => {
    assert.equal(verifyToken(PY_TOKEN, SECRET, NOW), true);
  });

  it("rejects expired, tampered and wrong-secret tokens", () => {
    assert.equal(verifyToken(PY_EXPIRED_TOKEN, SECRET, NOW), false);
    assert.equal(verifyToken(PY_TOKEN, "another-secret", NOW), false);
    assert.equal(verifyToken("v1.4102444800.usGraLQ2GYq0SQg1Mxjf", SECRET, NOW), false);
    assert.equal(verifyToken("", SECRET, NOW), false);
  });

  it("issues tokens the same construction would accept", () => {
    const token = issueToken(SECRET, 30, NOW);
    assert.equal(verifyToken(token, SECRET, NOW), true);
    assert.equal(verifyToken(token, SECRET, NOW + 31 * 86400), false);
  });
});

// ---------------------------------------------------------------------------
// Router and auth gate

describe("API router and auth gate", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    call = makeCaller(repo);
    cookie = await signIn(call);
  });

  it("health stays public and answers the probe shape", async () => {
    const res = await call("GET", "/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "ok");
    assert.equal(res.body.app, APP_NAME);
    assert.equal(typeof res.body.version, "string");
    assert.equal(res.body.version, APP_VERSION);
  });

  it("session probe reports the gate before login", async () => {
    const res = await call("GET", "/api/auth/session");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { auth_required: true, authenticated: false });
  });

  it("accepts a Python-issued session cookie end to end", async () => {
    const res = await call("GET", "/api/auth/session", {
      cookie: `chronicle_session=${PY_TOKEN}`,
    });
    assert.equal(res.body.authenticated, true);

    const notes = await call("GET", "/api/notes", {
      cookie: `chronicle_session=${PY_TOKEN}`,
    });
    assert.equal(notes.status, 200);
  });

  it("locks data endpoints behind the session", async () => {
    for (const [method, path] of [
      ["GET", "/api/notes"],
      ["GET", "/api/notes/tree"],
      ["GET", "/api/note?path=x.md"],
      ["PUT", "/api/note"],
      ["GET", "/api/daily?date=2026-12-17"],
      ["POST", "/api/quick-capture"],
      ["GET", "/api/backlinks?path=x.md"],
      ["GET", "/api/broken-links"],
      ["GET", "/api/related?path=x.md"],
      ["GET", "/api/stats"],
      ["GET", "/api/search?q=x"],
    ]) {
      const res = await call(method, path);
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.equal(res.body.detail, "authentication required");
    }
  });

  it("rejects a tampered cookie and a wrong-secret token", async () => {
    for (const token of [
      "v1.4102444800.usGraLQ2GYq0SQg1Mxjf",
      issueToken("not-the-secret", 30, NOW),
      PY_EXPIRED_TOKEN,
    ]) {
      const res = await call("GET", "/api/notes", {
        cookie: `chronicle_session=${token}`,
      });
      assert.equal(res.status, 401);
    }
  });

  it("answers unknown routes with 404 and wrong methods with 405", async () => {
    assert.equal((await call("GET", "/api/does-not-exist", { cookie })).status, 404);
    assert.deepEqual((await call("GET", "/api/does-not-exist", { cookie })).body, {
      detail: "Not Found",
    });
    assert.equal((await call("DELETE", "/api/notes", { cookie })).status, 405);
    assert.equal((await call("GET", "/api/auth/login", { cookie })).status, 405);
  });

  it("short-circuits OPTIONS with 204", async () => {
    const res = await call("OPTIONS", "/api/notes");
    assert.equal(res.status, 204);
  });

  it("answers Python-backend-only endpoints with an honest 501; research is real", async () => {
    for (const path of [
      "/api/photos",
      "/api/photos/status",
      "/api/photos/similar?path=x",
      "/api/photo?path=x",
      "/api/attachment?path=x.png",
    ]) {
      const res = await call("GET", path, { cookie });
      assert.equal(res.status, 501, path);
      assert.match(res.body.detail, /full Chronicle backend/);
    }
    assert.equal((await call("POST", "/api/attachments", { cookie, body: {} })).status, 501);
    // Research mode is implemented as durable jobs now: the old GET answers
    // 405 because POST /api/research creates a job.
    assert.equal((await call("GET", "/api/research?q=x", { cookie })).status, 405);
  });

  it("sends CORS headers only for allow-listed origins", async () => {
    const corsAuth = baseAuth({ CHRONICLE_CORS_ORIGINS: "https://app.example" });
    const allowed = makeCaller(repo, corsAuth);
    const preflight = await allowed("OPTIONS", "/api/notes", {
      origin: "https://app.example",
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "https://app.example",
    );

    const denied = await allowed("GET", "/api/health", {
      origin: "https://evil.example",
    });
    assert.equal(denied.status, 200);
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
  });

  it("routes the direct function path too (netlify dev)", async () => {
    const res = await call("GET", "/.netlify/functions/api/notes", { cookie });
    assert.equal(res.status, 200);
  });
});

// ---------------------------------------------------------------------------
// Login, cookies, throttling, fail-closed

describe("login flow", () => {
  let repo;
  let call;

  beforeEach(() => {
    repo = makeRepo();
    call = makeCaller(repo);
  });

  it("rejects a wrong password with 401", async () => {
    const res = await call("POST", "/api/auth/login", {
      body: { password: "wrong" },
    });
    assert.equal(res.status, 401);
    assert.equal(res.body.detail, "incorrect password");
  });

  it("rejects a non-JSON or missing body with 400", async () => {
    // no body at all
    const noBody = await call("POST", "/api/auth/login");
    assert.equal(noBody.status, 400);
    assert.equal(noBody.body.detail, "invalid JSON body");

    // syntactically broken JSON
    const broken = new Request("https://chronicle.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    const res = await handleApi(broken, { repo, auth: baseAuth(), now: NOW });
    assert.equal(res.status, 400);

    // a well-formed body without a password is a failed login, not a 500
    const noPassword = await call("POST", "/api/auth/login", { body: {} });
    assert.equal(noPassword.status, 401);
    assert.equal(noPassword.body.detail, "incorrect password");
  });

  it("logs in with a Python-issued scrypt hash and sets the cookie", async () => {
    const res = await call("POST", "/api/auth/login", {
      body: { password: PASSWORD },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.auth_required, true);
    assert.equal(res.body.authenticated, true);
    assert.match(res.body.expires_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const cookie = res.headers.get("set-cookie") ?? "";
    assert.match(cookie, /^chronicle_session=v1\./);
    assert.match(cookie, /Path=\/api/);
    assert.match(cookie, /Max-Age=2592000/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=None/);
    assert.match(cookie, /Secure/);
  });

  it("honours CHRONICLE_SESSION_DAYS", async () => {
    const weekAuth = baseAuth({ CHRONICLE_SESSION_DAYS: "7" });
    const res = await makeCaller(repo, weekAuth)("POST", "/api/auth/login", {
      body: { password: PASSWORD },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=604800/);
  });

  it("throttles after 10 failures, per IP, and clears on success", async () => {
    // 9 failures, then a successful login: the counter resets for that IP
    for (let i = 0; i < 9; i += 1) {
      const res = await call("POST", "/api/auth/login", {
        body: { password: "wrong" },
        ip: "203.0.113.9",
      });
      assert.equal(res.status, 401, `attempt ${i}`);
    }
    const recovered = await call("POST", "/api/auth/login", {
      body: { password: PASSWORD },
      ip: "203.0.113.9",
    });
    assert.equal(recovered.status, 200); // clears 203.0.113.9's failures

    // 10 failures in a row: the 11th attempt is blocked before the password
    // check — even the correct password gets 429 (as in auth.py)
    for (let i = 0; i < 10; i += 1) {
      const res = await call("POST", "/api/auth/login", {
        body: { password: "wrong" },
        ip: "203.0.113.9",
      });
      assert.equal(res.status, 401, `attempt ${i}`);
    }
    const throttled = await call("POST", "/api/auth/login", {
      body: { password: PASSWORD },
      ip: "203.0.113.9",
    });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("retry-after"), "900");

    // per-IP: another client is unaffected
    const other = await call("POST", "/api/auth/login", {
      body: { password: PASSWORD },
      ip: "198.51.100.7",
    });
    assert.equal(other.status, 200);
  });

  it("logout clears the cookie", async () => {
    const cookie = await signIn(call);
    const res = await call("POST", "/api/auth/logout", { cookie });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { authenticated: false });
    const cleared = res.headers.get("set-cookie") ?? "";
    assert.match(cleared, /^chronicle_session=;/);
    assert.match(cleared, /Max-Age=0/);
  });

  it("fails closed when no password is configured (public URL)", async () => {
    const openCall = makeCaller(repo, readAuthConfig({}));
    const locked = await openCall("GET", "/api/notes");
    assert.equal(locked.status, 401);
    assert.match(locked.body.detail, /authentication is not configured/);

    const probe = await openCall("GET", "/api/auth/session");
    assert.deepEqual(probe.body, { auth_required: true, authenticated: false });

    const login = await openCall("POST", "/api/auth/login", {
      body: { password: "anything" },
    });
    assert.equal(login.status, 503);

    const health = await openCall("GET", "/api/health");
    assert.equal(health.status, 200);
  });

  it("fails closed with 503 when no database is configured", async () => {
    // with a repository: everything works
    const cookie = await signIn(call);
    assert.equal((await call("GET", "/api/notes", { cookie })).status, 200);

    // without one (DATABASE_URL missing): every data endpoint says so —
    // login too, because the throttle counter lives in the database
    const noDb = makeCaller(null);
    const data = await noDb("GET", "/api/notes", { cookie });
    assert.equal(data.status, 503);
    assert.match(data.body.detail, /database is not configured/);

    const login = await noDb("POST", "/api/auth/login", {
      body: { password: PASSWORD },
    });
    assert.equal(login.status, 503);
    assert.match(login.body.detail, /database is not configured/);

    // the health probe stays honest either way
    assert.equal((await noDb("GET", "/api/health")).status, 200);
  });
});

// ---------------------------------------------------------------------------
// Notes CRUD, conflicts, tree

describe("notes", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    call = makeCaller(repo);
    cookie = await signIn(call);
  });

  it("creates a note with generated frontmatter and lists it", async () => {
    const created = await call("POST", "/api/notes", {
      cookie,
      body: { path: "People/Arpit.md", content: "# Arpit\n\nBadminton friend.", meta: null },
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.path, "People/Arpit.md");
    assert.equal(created.body.id, "arpit");

    const list = await call("GET", "/api/notes", { cookie });
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    const info = list.body[0];
    assert.equal(info.title, "Arpit"); // heading wins over the stem
    assert.equal(info.type, "people"); // first folder segment, lowercased
    assert.match(info.created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    assert.match(info.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    assert.deepEqual(info.tags, []);
    assert.deepEqual(info.aliases, []);
  });

  it("merges caller meta over the defaults, like create_note", async () => {
    await call("POST", "/api/notes", {
      cookie,
      body: {
        path: "People/Nadia.md",
        content: "",
        meta: { aliases: ["Nads"], tags: ["friend"] },
      },
    });
    const detail = await call("GET", "/api/note?path=" + encodeURIComponent("People/Nadia.md"), { cookie });
    // array meta round-trips through the block-list form, like yaml.safe_dump
    assert.deepEqual(detail.body.meta.aliases, ["Nads"]);
    assert.deepEqual(detail.body.meta.tags, ["friend"]);
    // alias drives the title when no heading exists
    const list = await call("GET", "/api/notes", { cookie });
    assert.equal(list.body[0].title, "Nads");
    assert.deepEqual(list.body[0].aliases, ["Nads"]);
  });

  it("refuses duplicates with 409, escapes with 400, non-md with 400", async () => {
    await call("POST", "/api/notes", { cookie, body: { path: "Inbox/Try.md", content: "first" } });
    const dup = await call("POST", "/api/notes", { cookie, body: { path: "Inbox/Try.md", content: "second" } });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.detail, "note already exists: Inbox/Try.md");

    const escape = await call("POST", "/api/notes", {
      cookie,
      body: { path: "../outside.md", content: "x" },
    });
    assert.equal(escape.status, 400);
    assert.equal(escape.body.detail, "path escapes the archive: '../outside.md'");

    const suffix = await call("POST", "/api/notes", {
      cookie,
      body: { path: "Inbox/Try.txt", content: "x" },
    });
    assert.equal(suffix.status, 400);
    assert.equal(suffix.body.detail, "only .md notes are supported");
  });

  it("reads a note with metadata, 404s a missing one", async () => {
    repo.notes.set(
      "People/Arpit.md",
      "---\ntype: person\naliases: Arp, Bhai\ntags:\n- badminton\n- friend\n---\n\n# Arpit\n\nMet at badminton.\n",
    );
    const res = await call("GET", "/api/note?path=" + encodeURIComponent("People/Arpit.md"), { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.body.path, "People/Arpit.md");
    assert.equal(res.body.title, "Arpit");
    assert.equal(res.body.meta.type, "person");
    assert.equal(res.body.meta.aliases, "Arp, Bhai");
    assert.deepEqual(res.body.meta.tags, ["badminton", "friend"]);
    assert.deepEqual(res.body.backlinks, []);

    const missing = await call("GET", "/api/note?path=" + encodeURIComponent("People/Nobody.md"), { cookie });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.detail, "note not found: People/Nobody.md");
  });

  it("saves with optimistic concurrency and patches only the updated line", async () => {
    await call("POST", "/api/notes", { cookie, body: { path: "Inbox/Draft.md", content: "v1" } });
    const before = await call("GET", "/api/note?path=" + encodeURIComponent("Inbox/Draft.md"), { cookie });
    // the editor sends the full text — frontmatter included
    const edited = before.body.content.replace("v1", "# Draft\n\nv2");

    const stale = await call("PUT", "/api/note", {
      cookie,
      body: {
        path: "Inbox/Draft.md",
        content: edited,
        expected_updated: "1999-01-01T00:00:00",
      },
    });
    assert.equal(stale.status, 409);
    assert.equal(
      stale.body.detail,
      "note was changed elsewhere while you were editing: Inbox/Draft.md",
    );

    const saved = await call("PUT", "/api/note", {
      cookie,
      body: {
        path: "Inbox/Draft.md",
        content: edited,
        expected_updated: before.body.meta.updated,
      },
    });
    assert.equal(saved.status, 200);
    assert.match(saved.body.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);

    const after = await call("GET", "/api/note?path=" + encodeURIComponent("Inbox/Draft.md"), { cookie });
    // the created frontmatter survives; only the updated line is managed
    assert.match(
      after.body.content,
      /^---\nid: draft\ntype: inbox\ncreated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\nupdated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\n---\n\n# Draft\n\nv2\n$/,
    );
    assert.ok(after.body.content.includes(`updated: ${saved.body.updated}`));

    // expected_updated: null forces the save (first write / explicit choice)
    const forced = await call("PUT", "/api/note", {
      cookie,
      body: { path: "Inbox/Draft.md", content: edited.replace("v2", "v3"), expected_updated: null },
    });
    assert.equal(forced.status, 200);
    assert.ok(
      (await call("GET", "/api/note?path=" + encodeURIComponent("Inbox/Draft.md"), { cookie }))
        .body.content.includes("v3"),
    );

    const missing = await call("PUT", "/api/note", {
      cookie,
      body: { path: "Inbox/Missing.md", content: "x", expected_updated: null },
    });
    assert.equal(missing.status, 404);
  });

  it("serves the folder tree", async () => {
    repo.notes.set("People/Arpit.md", "# Arpit\n");
    repo.notes.set("People/Nadia.md", "# Nadia\n");
    repo.notes.set("Projects/Ramen Tour.md", "# Ramen Tour\n");
    const tree = await call("GET", "/api/notes/tree", { cookie });
    assert.equal(tree.status, 200);
    assert.deepEqual(Object.keys(tree.body.children).sort(), ["People", "Projects"]);
    assert.equal(tree.body.children.People.notes.length, 2);
    assert.equal(tree.body.children.People.path, "People");
  });

  it("deletes a note; its wikilinks become broken links", async () => {
    await call("POST", "/api/notes", {
      cookie,
      body: { path: "People/Quynn.md", content: "# Quynn" },
    });
    await call("POST", "/api/notes", {
      cookie,
      body: { path: "Journal/Day.md", content: "Coffee with [[Quynn]]." },
    });

    const anonymous = await makeCaller(repo)(
      "DELETE",
      "/api/note?path=" + encodeURIComponent("People/Quynn.md"),
    );
    assert.equal(anonymous.status, 401);

    const removed = await call(
      "DELETE",
      "/api/note?path=" + encodeURIComponent("People/Quynn.md"),
      { cookie },
    );
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { path: "People/Quynn.md" });

    const gone = await call(
      "GET",
      "/api/note?path=" + encodeURIComponent("People/Quynn.md"),
      { cookie },
    );
    assert.equal(gone.status, 404);

    const listing = await call("GET", "/api/notes", { cookie });
    assert.equal(
      listing.body.some((note) => note.path === "People/Quynn.md"),
      false,
    );

    const broken = await call("GET", "/api/broken-links", { cookie });
    assert.deepEqual(broken.body, [
      { source: "Journal/Day.md", target: "Quynn" },
    ]);

    const again = await call(
      "DELETE",
      "/api/note?path=" + encodeURIComponent("People/Quynn.md"),
      { cookie },
    );
    assert.equal(again.status, 404);

    const notMarkdown = await call("DELETE", "/api/note?path=People/Quynn.txt", {
      cookie,
    });
    assert.equal(notMarkdown.status, 400);
  });
});

// ---------------------------------------------------------------------------
// Daily notes and quick capture

describe("daily notes and quick capture", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    call = makeCaller(repo);
    cookie = await signIn(call);
  });

  it("creates the daily note from the template, and reuses it", async () => {
    const res = await call("GET", "/api/daily?date=2026-03-14", { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.body.path, "Daily/2026/03/2026-03-14.md");
    assert.equal(res.body.title, "Saturday, 14 March 2026");
    assert.equal(res.body.meta.type, "daily");
    // YAML parses the compact id as an integer — same as PyYAML on the
    // Python side; noteInfo stringifies it for the API.
    assert.equal(String(res.body.meta.id), "20260314");
    assert.equal(res.body.meta.date, "2026-03-14");
    assert.match(res.body.content, /# Saturday, 14 March 2026\n\n$/);

    const again = await call("GET", "/api/daily?date=2026-03-14", { cookie });
    assert.equal(again.body.content, res.body.content); // not duplicated
  });

  it("treats a missing or empty date as today (server clock)", async () => {
    const none = await call("GET", "/api/daily", { cookie });
    assert.equal(none.status, 200);
    assert.equal(none.body.path, `Daily/2026/12/${TODAY}.md`);

    const empty = await call("GET", "/api/daily?date=", { cookie });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.path, `Daily/2026/12/${TODAY}.md`);
  });

  it("rejects an invalid date with 400", async () => {
    const res = await call("GET", "/api/daily?date=banana", { cookie });
    assert.equal(res.status, 400);
    assert.equal(res.body.detail, "invalid date: banana");
  });

  it("appends quick captures to the client's day, honouring client time", async () => {
    const first = await call("POST", "/api/quick-capture", {
      cookie,
      body: {
        text: "Played badminton with Arpit",
        destination: null,
        client_date: "2026-12-16",
        client_time: "18:30",
      },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.path, "Daily/2026/12/2026-12-16.md");
    assert.equal(first.body.appended, "Played badminton with Arpit");

    const second = await call("POST", "/api/quick-capture", {
      cookie,
      body: {
        text: "Late-night ramen",
        destination: null,
        client_date: "2026-12-16",
        client_time: "23:59",
      },
    });
    assert.equal(second.status, 200);

    const daily = await call(
      "GET",
      "/api/note?path=" + encodeURIComponent("Daily/2026/12/2026-12-16.md"),
      { cookie },
    );
    assert.ok(daily.body.content.includes("- 18:30 — Played badminton with Arpit\n"));
    assert.ok(daily.body.content.includes("- 23:59 — Late-night ramen\n"));
  });

  it("falls back to the server clock for missing or invalid client values", async () => {
    const res = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "no client values", destination: null, client_date: null, client_time: null },
    });
    assert.equal(res.body.path, `Daily/2026/12/${TODAY}.md`);

    const invalid = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "broken clock", destination: null, client_date: "2026-13-99", client_time: "99:99" },
    });
    assert.equal(invalid.status, 200);
    const daily = await call(
      "GET",
      "/api/note?path=" + encodeURIComponent(`Daily/2026/12/${TODAY}.md`),
      { cookie },
    );
    // frozen clock: the fallback stamp is 12:00
    assert.ok(daily.body.content.includes("- 12:00 — broken clock\n"));
  });

  it("captures into an explicit destination, 404s a missing one", async () => {
    repo.notes.set("Inbox/Quick Entries.md", "---\ntype: index\n---\n\n# Quick Entries\n");
    const res = await call("POST", "/api/quick-capture", {
      cookie,
      body: {
        text: "idea: export to Obsidian",
        destination: "Inbox/Quick Entries.md",
        client_date: null,
        client_time: null,
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.path, "Inbox/Quick Entries.md");
    const note = await call(
      "GET",
      "/api/note?path=" + encodeURIComponent("Inbox/Quick Entries.md"),
      { cookie },
    );
    assert.match(note.body.content, /- 12:00 — idea: export to Obsidian\n/);
    assert.match(note.body.content, /updated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const missing = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "hi", destination: "Inbox/Missing.md", client_date: null, client_time: null },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.detail, "destination note not found: Inbox/Missing.md");
  });

  it("rejects empty capture text with 400", async () => {
    const res = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "   ", destination: null, client_date: null, client_time: null },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.detail, "quick capture text is empty");
  });
});

// ---------------------------------------------------------------------------
// Wikilinks: backlinks, broken links, related, rename

describe("wikilinks and rename", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    call = makeCaller(repo);
    cookie = await signIn(call);
    repo.notes.set(
      "People/Arpit.md",
      "---\ntype: person\naliases:\n- Arp\n---\n\n# Arpit\n\nBadminton friend.\n",
    );
    repo.notes.set(
      "Projects/Ramen Tour.md",
      "# Ramen Tour\n\nDinner with [[Arpit|my friend]] and [[Nonexistent Note]].\n",
    );
    repo.notes.set("People/Nadia.md", "Nadia also knows [[Arpit]].\n");
  });

  it("serves backlinks with snippets, in archive order", async () => {
    const res = await call(
      "GET",
      "/api/backlinks?path=" + encodeURIComponent("People/Arpit.md"),
      { cookie },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 2);
    assert.equal(res.body[0].path, "People/Nadia.md");
    assert.equal(res.body[0].title, "Nadia");
    assert.equal(res.body[1].path, "Projects/Ramen Tour.md");
    assert.equal(res.body[1].title, "Ramen Tour");
    assert.match(res.body[1].contexts[0], /Dinner with/);

    const missing = await call(
      "GET",
      "/api/backlinks?path=" + encodeURIComponent("People/Nobody.md"),
      { cookie },
    );
    assert.equal(missing.status, 404);
  });

  it("reports broken links, including ambiguous bare names", async () => {
    repo.notes.set("Places/Ram A.md", "# Ram A\n");
    repo.notes.set("Projects/Ram B.md", "# Ram B\n[[Ram]]\n");
    const res = await call("GET", "/api/broken-links", { cookie });
    const targets = res.body.map((b) => b.target);
    assert.ok(targets.includes("Nonexistent Note"));
    assert.ok(targets.includes("Ram")); // ambiguous bare name stays broken
    for (const link of res.body) {
      assert.equal(typeof link.source, "string");
    }
  });

  it("serves outgoing and related notes", async () => {
    const res = await call(
      "GET",
      "/api/related?path=" + encodeURIComponent("Projects/Ramen Tour.md"),
      { cookie },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.outgoing.length, 1); // [[Arpit|alias]] dedupes to the resolved note
    assert.deepEqual(res.body.outgoing[0], { path: "People/Arpit.md", title: "Arpit" });
    // Nadia links to the same target Arpit does → co-reference
    assert.deepEqual(res.body.related, [
      { path: "People/Nadia.md", title: "Nadia", shared: 1 },
    ]);
  });

  it("renames, rewrites links (bare and aliased) and reports the count", async () => {
    const res = await call("POST", "/api/notes/rename", {
      cookie,
      body: { old_path: "People/Arpit.md", new_path: "People/Arpit S.md" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.path, "People/Arpit S.md");
    assert.equal(res.body.notes_with_updated_links, 2);

    const nadia = await call("GET", "/api/note?path=" + encodeURIComponent("People/Nadia.md"), { cookie });
    assert.ok(nadia.body.content.includes("[[Arpit S]]"));

    const ramen = await call(
      "GET",
      "/api/note?path=" + encodeURIComponent("Projects/Ramen Tour.md"),
      { cookie },
    );
    assert.ok(ramen.body.content.includes("[[Arpit S|my friend]]"));

    const old = await call("GET", "/api/note?path=" + encodeURIComponent("People/Arpit.md"), { cookie });
    assert.equal(old.status, 404);

    const backlinks = await call(
      "GET",
      "/api/backlinks?path=" + encodeURIComponent("People/Arpit S.md"),
      { cookie },
    );
    assert.equal(backlinks.body.length, 2);
  });

  it("refuses renaming onto an existing note", async () => {
    const res = await call("POST", "/api/notes/rename", {
      cookie,
      body: { old_path: "People/Arpit.md", new_path: "People/Nadia.md" },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.detail, "destination already exists: People/Nadia.md");
  });

  it("404s renaming a missing note", async () => {
    const res = await call("POST", "/api/notes/rename", {
      cookie,
      body: { old_path: "People/Ghost.md", new_path: "People/Ghost 2.md" },
    });
    assert.equal(res.status, 404);
  });
});

// ---------------------------------------------------------------------------
// Statistics and search

describe("stats and search", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    call = makeCaller(repo);
    cookie = await signIn(call);
    // yesterday + today (frozen clock) daily notes, one person, one project
    await call("POST", "/api/quick-capture", {
      cookie,
      body: {
        text: "Played badminton with Arpit",
        destination: null,
        client_date: "2026-12-16",
        client_time: "18:30",
      },
    });
    await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "Server-day capture", destination: null, client_date: null, client_time: null },
    });
    await call("POST", "/api/notes", {
      cookie,
      body: { path: "People/Arpit.md", content: "# Arpit\n\nBadminton friend." },
    });
    await call("POST", "/api/notes", {
      cookie,
      body: {
        path: "Projects/Ramen Tour.md",
        content: "# Ramen Tour\n\nDinner with [[Arpit|my friend]] and [[Nonexistent Note]].\n",
      },
    });
    await call("POST", "/api/notes", {
      cookie,
      body: { path: "People/Nadia.md", content: "Nadia also knows [[Arpit]].\n" },
    });
  });

  it("serves Explore statistics", async () => {
    const res = await call("GET", "/api/stats", { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.body.notes, 5);
    assert.equal(res.body.by_type.daily, 2);
    assert.equal(res.body.by_type.people, 2);
    assert.equal(res.body.by_type.projects, 1);
    assert.equal(res.body.daily_count, 2);
    assert.equal(res.body.first_day, "2026-12-16");
    assert.equal(res.body.last_day, "2026-12-17");
    assert.equal(res.body.current_streak, 2); // yesterday + today (frozen clock)
    assert.equal(res.body.longest_streak, 2);
    assert.ok(res.body.words > 0);
    assert.equal(res.body.mentions["People/Arpit.md"], 2);
    assert.deepEqual(res.body.top_linked[0], {
      target: "People/Arpit",
      path: "People/Arpit.md",
      title: "Arpit",
      count: 2,
    });
  });

  it("searches with the Phase 1 substring baseline", async () => {
    const res = await call("GET", "/api/search?q=badminton", { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 2);
    assert.equal(res.body[0].path, "Daily/2026/12/2026-12-16.md"); // archive order
    assert.ok(res.body[0].snippet.toLowerCase().includes("badminton"));
    assert.equal(res.body[0].score, 0);
    assert.equal(res.body[0].title, "Wednesday, 16 December 2026");

    const miss = await call("GET", "/api/search?q=zzz-not-present", { cookie });
    assert.deepEqual(miss.body, []);

    const empty = await call("GET", "/api/search?q=", { cookie });
    assert.deepEqual(empty.body, []);

    const limited = await call("GET", "/api/search?q=arpi&limit=1", { cookie });
    assert.equal(limited.body.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Repository schema bootstrap (auto-DDL on first use)

describe("repository schema bootstrap", () => {
  it("creates the schema and seeds the Inbox notes once, then stops", async () => {
    const statements = [];
    const db = {
      async query(text, params = []) {
        statements.push({ text, params });
        return { rows: [] };
      },
    };
    const repo = makeSqlRepo(db);
    await repo.getNote("Inbox/Quick Entries.md");

    const flat = statements.map((s) => s.text).join("\n;\n");
    assert.match(flat, /create table if not exists notes/);
    assert.match(flat, /create table if not exists login_failures/);
    assert.match(flat, /create index if not exists/);
    assert.match(flat, /on conflict \(user_id, path\) do nothing/);
    assert.ok(
      statements.some((s) => s.params.includes("Inbox/Quick Entries.md")),
      "seeds the Quick Entries index note",
    );
    assert.ok(
      statements.some((s) => s.params.includes("Inbox/Retrospective Memories.md")),
      "seeds the Retrospective Memories index note",
    );

    const afterBootstrap = statements.length;
    await repo.getNote("Daily/2026/12/2026-12-17.md");
    assert.equal(statements.length, afterBootstrap + 1); // no re-bootstrap
  });
});

// ---------------------------------------------------------------------------
// AI retouch — POST /ai/retouch, GET /ai/ai-status gate

describe("AI retouch endpoints", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    call = makeCaller(repo);
    cookie = await signIn(call);
  });

  it("reports disabled until a provider is configured (and stays gated)", async () => {
    const gated = await call("GET", "/api/ai/status");
    assert.equal(gated.status, 401);

    const status = await call("GET", "/api/ai/status", {
      cookie,
      ai: readAiConfig({}),
    });
    assert.equal(status.status, 200);
    assert.deepEqual(status.body, {
      enabled: false,
      model: null,
      chat: false,
      research: false,
      embeddings: { enabled: false, model: null, dim: 768 },
      web_search: { enabled: true, provider: "wikipedia" },
    });
  });

  it("answers 503 with setup guidance when unconfigured", async () => {
    const res = await call("POST", "/api/ai/retouch", {
      cookie,
      ai: readAiConfig({}),
      body: { text: "hello" },
    });
    assert.equal(res.status, 503);
    assert.match(res.body.detail, /CHRONICLE_AI_API_KEY/);
  });

  it("rewrites through the injected provider with the faithfulness prompt", async () => {
    let captured = null;
    const ai = {
      async complete(system, user) {
        captured = { system, user };
        return "Rewritten prose.";
      },
      model: "mini-test",
    };
    const res = await call("POST", "/api/ai/retouch", {
      cookie,
      ai,
      body: { text: "raw notes" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { text: "Rewritten prose.", model: "mini-test" });
    assert.equal(captured.system, RETOUCH_SYSTEM_PROMPT);
    assert.equal(captured.user, "raw notes");
  });

  it("validates the text field (400/413) without calling the provider", async () => {
    let called = 0;
    const ai = {
      async complete() {
        called += 1;
        return "x";
      },
    };
    const missing = await call("POST", "/api/ai/retouch", {
      cookie,
      ai,
      body: {},
    });
    assert.equal(missing.status, 400);
    assert.equal(called, 0);

    const tooLong = await call("POST", "/api/ai/retouch", {
      cookie,
      ai,
      body: { text: "y".repeat(20000) },
    });
    assert.equal(tooLong.status, 413);
    assert.equal(called, 0);
  });
});

// ---------------------------------------------------------------------------
// AI provider call — completeChat (OpenAI wire vs Gemini native)

describe("completeChat provider calls", () => {
  it("speaks the OpenAI chat-completions wire format", async () => {
    const seen = {};
    const fetchStub = async (url, init) => {
      seen.url = url;
      seen.init = init;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "  Rewritten.  " } }],
        }),
        { status: 200 },
      );
    };
    const out = await completeChat(
      {
        apiKey: "sk-1",
        baseUrl: "https://provider.example/v1",
        model: "m1",
        timeoutMs: 5000,
        maxTokens: 77,
      },
      "SYS",
      "USER",
      fetchStub,
    );
    assert.equal(out, "Rewritten.");
    assert.equal(seen.url, "https://provider.example/v1/chat/completions");
    assert.equal(seen.init.method, "POST");
    assert.equal(seen.init.headers.authorization, "Bearer sk-1");
    const payload = JSON.parse(seen.init.body);
    assert.equal(payload.model, "m1");
    assert.equal(payload.max_tokens, 77);
    assert.deepEqual(payload.messages, [
      { role: "system", content: "SYS" },
      { role: "user", content: "USER" },
    ]);
  });

  it("routes Google base URLs to Gemini's native API with the key header", async () => {
    const seen = {};
    const fetchStub = async (url, init) => {
      seen.url = url;
      seen.init = init;
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "Rewritten" }, { text: " prose." }] } },
          ],
        }),
        { status: 200 },
      );
    };
    const out = await completeChat(
      {
        apiKey: "AQ.example",
        // The documented OpenAI-compatible URL — the host alone selects
        // the native route, because AQ. keys can't Bearer-authenticate.
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
        model: "gemini-3.1-flash-lite",
        timeoutMs: 5000,
        maxTokens: 88,
      },
      "SYS",
      "USER",
      fetchStub,
    );
    assert.equal(out, "Rewritten prose.");
    assert.equal(
      seen.url,
      "https://generativelanguage.googleapis.com/v1beta/models/" +
        "gemini-3.1-flash-lite:generateContent",
    );
    assert.equal(seen.init.headers["x-goog-api-key"], "AQ.example");
    assert.equal(seen.init.headers.authorization, undefined);
    const payload = JSON.parse(seen.init.body);
    assert.deepEqual(payload.systemInstruction, { parts: [{ text: "SYS" }] });
    assert.deepEqual(payload.contents, [
      { role: "user", parts: [{ text: "USER" }] },
    ]);
    assert.equal(payload.generationConfig.maxOutputTokens, 88);
  });

  it("detects Gemini base URLs regardless of path", () => {
    assert.ok(isGeminiBaseUrl("https://generativelanguage.googleapis.com"));
    assert.ok(
      isGeminiBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai"),
    );
    assert.ok(!isGeminiBaseUrl("https://api.openai.com/v1"));
    assert.ok(!isGeminiBaseUrl("not a url"));
  });

  it("hints at a provider/key mismatch on 401", async () => {
    const unauthorized = async () =>
      new Response(JSON.stringify({ error: "bad key" }), { status: 401 });
    await assert.rejects(
      () =>
        completeChat(
          { apiKey: "k", baseUrl: "https://p/v1", timeoutMs: 5000 },
          "s",
          "u",
          unauthorized,
        ),
      (err) =>
        err.status === 502 &&
        /HTTP 401/.test(err.detail) &&
        /CHRONICLE_AI_API_KEY/.test(err.detail) &&
        /CHRONICLE_AI_BASE_URL/.test(err.detail),
    );
  });
});

// ---------------------------------------------------------------------------
// Semantic index — chunking, hybrid search, indexing hooks, reindex

const EMBED_LEN = 768;
const EMBED_KEYS = ["jane", "tokyo", "ramen", "scratch"];

/** Deterministic 768-dim unit vectors keyed on the first known keyword. */
function fakeEmbed(texts) {
  return texts.map((text) => {
    const lower = String(text).toLowerCase();
    const key = EMBED_KEYS.find((word) => lower.includes(word)) ?? "default";
    let h = 0;
    for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) | 0;
    const vec = new Array(EMBED_LEN).fill(0);
    vec[Math.abs(h) % EMBED_LEN] = 1;
    return vec;
  });
}

describe("semantic index", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    call = makeCaller(repo);
    cookie = await signIn(call);
  });

  it("chunkNoteBody keeps the title and heading trail on every chunk", () => {
    const content =
      "---\ntype: daily\n---\n\n# Friday\n\nRamen paragraph.\n\n" +
      "## Places\n\nTokyo section.\n";
    const chunks = chunkNoteBody("Daily/2026/12/2026-12-17.md", content);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.match(chunk.content, /^# Friday/);
      assert.equal(chunk.hash.length, 64);
    }
    const places = chunks.find((chunk) => chunk.content.includes("Tokyo"));
    assert.match(places.content, /^# Friday > Places/);
  });

  it("hybrid search merges vector and keyword ranks once embeddings are on", async () => {
    repo.notes.set("People/Jane.md", "---\ntype: person\n---\n\n# Jane\n\nLoves ramen nights in Tokyo.\n");
    repo.notes.set("Places/Tokyo.md", "---\ntype: place\n---\n\n# Tokyo\n\nThe city, trains and ramen.\n");
    repo.notes.set("Scratch.md", "# Scratch\n\nNothing about food here.\n");
    const embeddings = { embed: fakeEmbed, model: "fake-embed" };
    await call("POST", "/api/ai/reindex", { cookie, embeddings });

    const res = await call("GET", "/api/search?q=Tokyo+ramen", {
      cookie,
      embeddings,
    });
    assert.equal(res.status, 200);
    const paths = res.body.map((hit) => hit.path);
    assert.deepEqual(paths, ["Places/Tokyo.md", "People/Jane.md"]);
    assert.ok(res.body.every((hit) => hit.score > 0 && hit.snippet.length > 0));

    // Without embeddings the same query is the substring baseline (exact
    // substring only) — no partial matches, no invented hits.
    const baseline = await call("GET", "/api/search?q=Tokyo+ramen", { cookie });
    assert.deepEqual(baseline.body, []);
  });

  it("note mutations reach the injected indexer (changed / renamed / deleted)", async () => {
    repo.notes.set("Places/Paris.md", "# Paris\n\nThe city.\n");
    const events = [];
    const indexer = {
      noteChanged: (path) => events.push(["changed", path]),
      noteDeleted: (path) => events.push(["deleted", path]),
      noteRenamed: (a, b) => events.push(["renamed", a, b]),
    };
    const opts = { cookie, indexer };
    await call("POST", "/api/notes", { ...opts, body: { path: "Inbox/Note.md", content: "hello" } });
    await call("POST", "/api/notes/rename", {
      ...opts,
      body: { old_path: "Places/Paris.md", new_path: "Places/France/Paris.md" },
    });
    await call("DELETE", "/api/note?path=Inbox/Note.md", opts);
    assert.deepEqual(events, [
      ["changed", "Inbox/Note.md"],
      ["renamed", "Places/Paris.md", "Places/France/Paris.md"],
      ["deleted", "Inbox/Note.md"],
    ]);
  });

  it("reindex is batched and reports progress; unconfigured answers 503", async () => {
    repo.notes.set("Inbox/A.md", "# A\n\nAlpha.\n");
    const off = await call("POST", "/api/ai/reindex", {
      cookie,
      ai: readAiConfig({}),
    });
    assert.equal(off.status, 503);
    assert.match(off.body.detail, /CHRONICLE_EMBEDDINGS_API_KEY/);

    const res = await call("POST", "/api/ai/reindex", {
      cookie,
      embeddings: { embed: fakeEmbed, model: "fake-embed" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 1); // A.md — this suite's repo starts empty
    assert.equal(res.body.remaining, 0);
    assert.ok((await repo.countChunks()) >= 1);
  });
});

// ---------------------------------------------------------------------------
// AI chat — retrieval-grounded answers with citations

describe("AI chat endpoint", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    repo.notes.set(
      "People/Jane.md",
      "---\ntype: person\n---\n\n# Jane\n\nLoves ramen nights in Tokyo.\n",
    );
    call = makeCaller(repo);
    cookie = await signIn(call);
  });

  it("stays gated and answers 503 when unconfigured", async () => {
    assert.equal((await call("POST", "/api/ai/chat", { body: { message: "hi" } })).status, 401);
    const res = await call("POST", "/api/ai/chat", {
      cookie,
      ai: readAiConfig({}),
      body: { message: "hi" },
    });
    assert.equal(res.status, 503);
    assert.match(res.body.detail, /CHRONICLE_AI_API_KEY/);
  });

  it("answers from the archive with numbered citations", async () => {
    let captured = null;
    const ai = {
      model: "mini-test",
      async complete(system, user) {
        captured = { system, user };
        return "Jane loves ramen nights in Tokyo [1].";
      },
    };
    const res = await call("POST", "/api/ai/chat", {
      cookie,
      ai,
      body: { message: "what does jane love?" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      reply: "Jane loves ramen nights in Tokyo [1].",
      citations: [
        {
          n: 1,
          path: "People/Jane.md",
          title: "Jane",
          snippet: res.body.citations[0].snippet,
        },
      ],
      model: "mini-test",
    });
    assert.ok(res.body.citations[0].snippet.includes("ramen"));
    assert.match(captured.system, /\[1\] Jane \(People\/Jane\.md\)/);
    // With an old-style single-turn injection the one message still reads
    // as a transcript line.
    assert.equal(captured.user, "User: what does jane love?");
  });

  it("carries follow-up history and validates the message", async () => {
    let seenUser = null;
    const ai = {
      async complete(system, user) {
        seenUser = user;
        return "Followed up.";
      },
    };
    const ok = await call("POST", "/api/ai/chat", {
      cookie,
      ai,
      body: {
        message: "and when did we meet?",
        history: [
          { role: "user", content: "who is jane?" },
          { role: "assistant", content: "a friend [1]." },
        ],
      },
    });
    assert.equal(ok.status, 200);
    assert.match(seenUser, /User: who is jane\?/);
    assert.match(seenUser, /and when did we meet\?/);

    assert.equal(
      (await call("POST", "/api/ai/chat", { cookie, ai, body: {} })).status,
      400,
    );
    assert.equal(
      (await call("POST", "/api/ai/chat", {
        cookie,
        ai,
        body: { message: "x".repeat(4001) },
      })).status,
      413,
    );
  });
});

// ---------------------------------------------------------------------------
// Research mode — durable jobs with notes + web sources

describe("research jobs", () => {
  let repo;
  let call;
  let cookie;

  beforeEach(async () => {
    repo = makeRepo();
    repo.notes.set(
      "Daily/2026/12/2026-12-17.md",
      "---\ntype: daily\n---\n\n# Day\n\nRamen at Ichiran with Jane.\n",
    );
    call = makeCaller(repo);
    cookie = await signIn(call);
  });

  const planAi = () => ({
    model: "mini-test",
    async complete(system) {
      if (system.includes("plan research")) {
        return '{"note_queries": ["ramen"], "web_queries": ["tonkotsu ramen"]}';
      }
      return "## Summary\nRamen night [1]; web agrees [2].\n\n## Gaps\nNone.\n";
    },
  });

  it("walks plan → notes → web → report, then lists and reads back", async () => {
    const web = {
      async search(query) {
        assert.equal(query, "tonkotsu ramen");
        return [
          {
            title: "Tonkotsu",
            url: "https://en.wikipedia.org/wiki/Tonkotsu",
            snippet: "Pork-bone broth.",
          },
        ];
      },
    };
    const opts = { cookie, ai: planAi(), web };

    const created = await call("POST", "/api/research", {
      ...opts,
      body: { query: "ramen nights" },
    });
    assert.equal(created.status, 202);
    assert.equal(created.body.status, "running");
    assert.equal(created.body.progress.phase, "notes");
    assert.deepEqual(created.body.plan, {
      note_queries: ["ramen"],
      web_queries: ["tonkotsu ramen"],
    });

    const notes = await call("POST", `/api/research/jobs/${created.body.id}/step`, {
      ...opts,
      body: {},
    });
    assert.equal(notes.body.progress.phase, "web");
    assert.ok(
      notes.body.sources.some(
        (source) => source.kind === "note" && source.path === "Daily/2026/12/2026-12-17.md",
      ),
    );

    const webbed = await call("POST", `/api/research/jobs/${created.body.id}/step`, {
      ...opts,
      body: {},
    });
    assert.equal(webbed.body.progress.phase, "synthesis");

    const done = await call("POST", `/api/research/jobs/${created.body.id}/step`, {
      ...opts,
      body: {},
    });
    assert.equal(done.body.status, "done");
    assert.match(done.body.report, /^## Summary/);
    assert.equal(done.body.sources[0].kind, "note");
    assert.equal(done.body.sources[1].kind, "web");
    assert.equal(done.body.sources[1].url, "https://en.wikipedia.org/wiki/Tonkotsu");

    const listed = await call("GET", "/api/research/jobs", { cookie });
    assert.equal(listed.body.jobs.length, 1);
    const fetched = await call("GET", `/api/research/jobs/${created.body.id}`, { cookie });
    assert.equal(fetched.body.status, "done");
  });

  it("validates input, refuses to start unconfigured, and cancels", async () => {
    const unconfigured = await call("POST", "/api/research", {
      cookie,
      ai: readAiConfig({}),
      body: { query: "anything" },
    });
    assert.equal(unconfigured.status, 503);

    const ai = planAi();
    const short = await call("POST", "/api/research", {
      cookie,
      ai,
      web: { provider: "none" },
      body: { query: "x" },
    });
    assert.equal(short.status, 400);

    const created = await call("POST", "/api/research", {
      cookie,
      ai,
      web: { provider: "none" },
      body: { query: "my ramen history" },
    });
    assert.equal(created.status, 202);
    assert.equal(created.body.include_web, false); // no web provider wired

    const cancelled = await call("DELETE", `/api/research/jobs/${created.body.id}`, {
      cookie,
    });
    assert.deepEqual(cancelled.body, { cancelled: true });
    const after = await call("GET", `/api/research/jobs/${created.body.id}`, { cookie });
    assert.equal(after.body.status, "cancelled");

    assert.equal(
      (await call("GET", "/api/research/jobs/00000000-0000-0000-0000-000000000000", {
        cookie,
      })).status,
      404,
    );
  });

  it("guards concurrent steps with a lease and marks failures honestly", async () => {
    const created = await call("POST", "/api/research", {
      cookie,
      ai: planAi(),
      web: { provider: "none" },
      body: { query: "ramen nights" },
    });
    await repo.updateResearchJob(created.body.id, {
      lease_expires_at: (NOW + 20) * 1000,
    });
    const clashed = await call("POST", `/api/research/jobs/${created.body.id}/step`, {
      cookie,
      ai: planAi(),
      web: { provider: "none" },
      body: {},
    });
    assert.equal(clashed.status, 409);
    assert.equal(clashed.headers.get("retry-after"), "5");

    const broken = await call("POST", "/api/research", {
      cookie,
      ai: {
        async complete() {
          throw new Error("model exploded");
        },
      },
      web: { provider: "none" },
      body: { query: "another one" },
    });
    assert.equal(broken.status, 502);
    assert.match(broken.body.detail, /model exploded|research step failed/);
  });
});
