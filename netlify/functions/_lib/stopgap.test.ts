/**
 * Stopgap backend tests — run with `npm test` in netlify/functions
 * (scripts/smoke_stopgap.sh calls this). The router is exercised end to end
 * against an in-memory store; the auth vectors were produced by the *Python*
 * implementation (backend/chronicle/auth.py) to prove byte compatibility.
 */
import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";

import {
  checkPasswordHash,
  issueToken,
  sessionCookie,
  verifyToken,
  resetThrottle,
} from "./auth.ts";
import { handleRequest } from "../api.ts";
import { NoteExistsError, type NoteRow, type Store } from "./store.ts";

// --- Python interop vectors (generated with backend/chronicle/auth.py) ----
const PY_PASSWORD_HASH =
  "scrypt:32768:8:1:Cg4QbetQ0AYEhlPP5REDtA:jKAEpw7OIqADXyMUhFDom6Qb2pgfTQ_VKBlbM2nWn0A";
const PY_PASSWORD = "stopgap-pass-123";
const SESSION_SECRET =
  "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2";
const PY_TOKEN =
  "v1.4102444800.YAir17B_y1MaUDDAVNcDlESR2kiOf29O-Xzxs1aLUyw";
const PY_EXPIRED_TOKEN =
  "v1.1000000000.KdjTRI1uFsGQDYw5IJlf7yHSDwGMjYrPSCbs3M-esdw";

// ---------------------------------------------------------------------------
// In-memory store mirroring the Neon implementation's semantics

class MemoryStore implements Store {
  rows = new Map<string, string>();

  async list(): Promise<NoteRow[]> {
    return [...this.rows.entries()]
      .filter(([path]) => !path.startsWith("System/"))
      .map(([path, content]) => ({ path, content }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async get(path: string): Promise<NoteRow | null> {
    return this.rows.has(path)
      ? { path, content: this.rows.get(path)! }
      : null;
  }

  async insert(path: string, content: string): Promise<void> {
    if (this.rows.has(path)) throw new NoteExistsError(path);
    this.rows.set(path, content);
  }

  async put(path: string, content: string): Promise<void> {
    this.rows.set(path, content);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const content = this.rows.get(oldPath);
    if (content === undefined) throw new Error(`missing: ${oldPath}`);
    this.rows.delete(oldPath);
    this.rows.set(newPath, content);
  }
}

type CallOptions = {
  body?: unknown;
  cookie?: string;
  ip?: string;
};

function makeCall(store: Store) {
  return async function call(
    method: string,
    path: string,
    options: CallOptions = {},
  ): Promise<{ status: number; json: any; headers: Headers }> {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.cookie) headers.cookie = options.cookie;
    if (options.ip) headers["x-nf-client-connection-ip"] = options.ip;
    const req = new Request(`https://chronicle.test${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const res = await handleRequest({ store, req });
    return {
      status: res.status,
      json: await res.json(),
      headers: res.headers,
    };
  };
}

/** Sign in and return the session cookie header value. */
async function signIn(
  call: ReturnType<typeof makeCall>,
  password = PY_PASSWORD,
): Promise<string> {
  const res = await call("POST", "/api/auth/login", { body: { password } });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie");
  assert.ok(cookie, "login must set the session cookie");
  return cookie!.split(";")[0]!;
}

// ---------------------------------------------------------------------------

describe("auth interop with the Python backend", () => {
  it("verifies a hash produced by python -m chronicle.auth", () => {
    assert.equal(checkPasswordHash(PY_PASSWORD, PY_PASSWORD_HASH), true);
    assert.equal(checkPasswordHash("wrong", PY_PASSWORD_HASH), false);
  });

  it("verifies a token issued by chronicle.auth.issue_token", () => {
    assert.equal(verifyToken(PY_TOKEN, SESSION_SECRET), true);
  });

  it("rejects expired and tampered tokens", () => {
    assert.equal(verifyToken(PY_EXPIRED_TOKEN, SESSION_SECRET), false);
    assert.equal(verifyToken(PY_TOKEN, "another-secret"), false);
    assert.equal(verifyToken("v1.4102444800.YAir17B_y1MaUDDAVNcDlESR2kiOf29O", SESSION_SECRET), false);
  });

  it("issues tokens the same construction would accept", () => {
    const token = issueToken(SESSION_SECRET, 30);
    assert.equal(verifyToken(token, SESSION_SECRET), true);
  });

  it("bakes the session attributes into the cookie", () => {
    const cookie = sessionCookie(issueToken(SESSION_SECRET, 30), 30);
    assert.match(cookie, /^chronicle_session=/);
    assert.match(cookie, /Path=\/api/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=None/);
    assert.match(cookie, /Secure/);
  });
});

describe("stopgap API over an in-memory store", () => {
  let store: MemoryStore;
  let call: ReturnType<typeof makeCall>;
  let cookie: string;

  beforeEach(async () => {
    process.env.CHRONICLE_PASSWORD_HASH = PY_PASSWORD_HASH;
    process.env.CHRONICLE_SESSION_SECRET = SESSION_SECRET;
    delete process.env.CHRONICLE_PASSWORD;
    delete process.env.CHRONICLE_SESSION_DAYS;
    resetThrottle();
    store = new MemoryStore();
    call = makeCall(store);
    cookie = await signIn(call);
  });

  it("health stays public and answers the probe shape", async () => {
    const res = await call("GET", "/api/health");
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.json).sort(), ["app", "status", "version"]);
    assert.equal(res.json.status, "ok");
    assert.equal(res.json.app, "Chronicle");
  });

  it("session probe reports unauthenticated before login", async () => {
    const res = await call("GET", "/api/auth/session");
    assert.deepEqual(res.json, { auth_required: true, authenticated: false });
  });

  it("locks the data endpoints behind the session", async () => {
    for (const path of ["/api/notes", "/api/stats", "/api/notes/tree"]) {
      const res = await call("GET", path);
      assert.equal(res.status, 401, path);
      assert.equal(res.json.detail, "authentication required");
    }
  });

  it("rejects a wrong password and throttles after 10 failures", async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await call("POST", "/api/auth/login", {
        body: { password: "nope" },
        ip: "203.0.113.7",
      });
      assert.equal(res.status, 401, `attempt ${i}`);
      assert.equal(res.json.detail, "incorrect password");
    }
    const throttled = await call("POST", "/api/auth/login", {
      body: { password: PY_PASSWORD },
      ip: "203.0.113.7",
    });
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("retry-after"), "900");
    // A different client is unaffected — per-key, like the Python limiter.
    const other = await call("POST", "/api/auth/login", {
      body: { password: PY_PASSWORD },
      ip: "203.0.113.8",
    });
    assert.equal(other.status, 200);
  });

  it("logout clears the cookie (stateless tokens, as in auth.py)", async () => {
    const out = await call("POST", "/api/auth/logout", { cookie });
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { authenticated: false });
    const cleared = out.headers.get("set-cookie") ?? "";
    assert.match(cleared, /^chronicle_session=;/);
    assert.match(cleared, /Max-Age=0/);
    // Sessions are stateless HMAC tokens: logout deletes the cookie on the
    // client, it cannot revoke an already-issued token — identical to the
    // Python backend. A client that honours the deletion is signed out.
    const withoutCookie = await call("GET", "/api/notes");
    assert.equal(withoutCookie.status, 401);
  });

  it("creates notes, lists them with derived metadata, and serves the tree", async () => {
    const created = await call("POST", "/api/notes", {
      cookie,
      body: { path: "People/Arpit.md", content: "# Arpit\n\nBadminton friend.", meta: null },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.path, "People/Arpit.md");
    assert.equal(created.json.id, "arpit");

    await call("POST", "/api/notes", {
      cookie,
      body: { path: "Projects/Chronicle.md", content: "Building the archive." },
    });

    const notes = await call("GET", "/api/notes", { cookie });
    assert.equal(notes.status, 200);
    const arpit = notes.json.find((n: any) => n.path === "People/Arpit.md");
    assert.equal(arpit.title, "Arpit"); // heading wins over the stem
    assert.equal(arpit.type, "people"); // first folder segment, lowercased
    assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(arpit.created));

    const tree = await call("GET", "/api/notes/tree", { cookie });
    // Folder nodes keep the folder's own name (like archive.folder_tree);
    // only note *types* are lowercased (default_type).
    assert.deepEqual(Object.keys(tree.json.children).sort(), ["People", "Projects"]);
    assert.equal(tree.json.children.People?.notes?.length, 1);
  });

  it("refuses duplicate creation with 409 and non-md paths with 400", async () => {
    await call("POST", "/api/notes", {
      cookie,
      body: { path: "Inbox/Try.md", content: "first" },
    });
    const dup = await call("POST", "/api/notes", {
      cookie,
      body: { path: "Inbox/Try.md", content: "second" },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.detail, "note already exists: Inbox/Try.md");

    const badSuffix = await call("POST", "/api/notes", {
      cookie,
      body: { path: "Inbox/Try.txt", content: "nope" },
    });
    assert.equal(badSuffix.status, 400);

    const escape = await call("POST", "/api/notes", {
      cookie,
      body: { path: "../outside.md", content: "nope" },
    });
    assert.equal(escape.status, 400);
    assert.match(escape.json.detail, /path escapes the archive/);
  });

  it("reads a note with its metadata", async () => {
    store.rows.set(
      "People/Arpit.md",
      "---\ntype: person\naliases: Arp, Bhai\ntags:\n- badminton\n- friend\n---\n\n# Arpit\n\nMet at badminton.\n",
    );
    const res = await call("GET", "/api/note?path=People%2FArpit.md", { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.json.path, "People/Arpit.md");
    assert.equal(res.json.title, "Arpit");
    assert.equal(res.json.meta.type, "person");
    // Scalar (comma) form stays a string, exactly like PyYAML would return it;
    // NoteInfo.aliases is where _as_list-style splitting happens.
    assert.equal(res.json.meta.aliases, "Arp, Bhai");
    // Block-list form parses into an array.
    assert.deepEqual(res.json.meta.tags, ["badminton", "friend"]);
    assert.deepEqual(res.json.backlinks, []);

    const missing = await call("GET", "/api/note?path=People%2FNobody.md", { cookie });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.detail, "note not found: People/Nobody.md");
  });

  it("saves with optimistic concurrency: 409 on stale, patch on fresh, force on null", async () => {
    await call("POST", "/api/notes", {
      cookie,
      body: { path: "Inbox/Draft.md", content: "v1" },
    });
    const before = await call("GET", "/api/note?path=Inbox%2FDraft.md", { cookie });

    const stale = await call("PUT", "/api/note", {
      cookie,
      body: {
        path: "Inbox/Draft.md",
        content: "v2 stale",
        expected_updated: "1999-01-01T00:00:00",
      },
    });
    assert.equal(stale.status, 409);
    assert.match(stale.json.detail, /changed elsewhere/);

    const saved = await call("PUT", "/api/note", {
      cookie,
      body: {
        path: "Inbox/Draft.md",
        content: "v2",
        expected_updated: before.json.updated,
      },
    });
    assert.equal(saved.status, 200);
    assert.match(saved.json.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);

    const after = await call("GET", "/api/note?path=Inbox%2FDraft.md", { cookie });
    assert.ok(after.json.content.includes("v2"));
    assert.ok(after.json.content.includes(`updated: ${saved.json.updated}`));
  });

  it("creates the daily note from the template and reuses it", async () => {
    const res = await call("GET", "/api/daily?date=2026-12-16", { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.json.path, "Daily/2026/12/2026-12-16.md");
    assert.equal(res.json.title, "Wednesday, 16 December 2026");
    assert.match(res.json.content, /id: 20261216/);
    assert.match(res.json.content, /type: daily/);
    assert.match(res.json.content, /date: 2026-12-16/);

    const again = await call("GET", "/api/daily?date=2026-12-16", { cookie });
    assert.equal(again.json.content, res.json.content); // not duplicated
  });

  it("appends quick captures to the client's day, honouring client time", async () => {
    const first = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "Played badminton with Arpit", destination: null, client_date: "2026-12-15", client_time: "18:42" },
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.path, "Daily/2026/12/2026-12-15.md");
    assert.equal(first.json.appended, "Played badminton with Arpit");

    const second = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "Late-night ramen", destination: null, client_date: "2026-12-15", client_time: "23:59" },
    });
    assert.equal(second.json.path, "Daily/2026/12/2026-12-15.md");

    const daily = await call("GET", "/api/note?path=Daily%2F2026%2F12%2F2026-12-15.md", { cookie });
    assert.ok(daily.json.content.includes("- 18:42 — Played badminton with Arpit\n"));
    assert.ok(daily.json.content.includes("- 23:59 — Late-night ramen\n"));

    // Invalid client time falls back to the server clock, like archive.py.
    const fallback = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "no time given", destination: null, client_date: "2026-12-15", client_time: "99:99" },
    });
    assert.equal(fallback.status, 200);
    const dailyAfter = await call("GET", "/api/note?path=Daily%2F2026%2F12%2F2026-12-15.md", { cookie });
    assert.match(dailyAfter.json.content.split("\n").at(-2)!, /^- \d{2}:\d{2} — no time given$/);

    const empty = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "   ", destination: null, client_date: null, client_time: null },
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.detail, "quick capture text is empty");

    const missing = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "hi", destination: "Inbox/Missing.md", client_date: null, client_time: null },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.detail, "destination note not found: Inbox/Missing.md");
  });

  it("quick captures into an explicit destination", async () => {
    store.rows.set("Inbox/Quick Entries.md", "---\ntype: index\n---\n\n# Quick Entries\n");
    const res = await call("POST", "/api/quick-capture", {
      cookie,
      body: { text: "idea: export notes to Obsidian", destination: "Inbox/Quick Entries.md", client_date: null, client_time: null },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.path, "Inbox/Quick Entries.md");
    const note = await call("GET", "/api/note?path=Inbox%2FQuick%20Entries.md", { cookie });
    assert.match(note.json.content, /- \d{2}:\d{2} — idea: export notes to Obsidian\n/);
    assert.match(note.json.content, /updated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it("resolves wikilinks, backlinks and broken links like archive.py", async () => {
    store.rows.set(
      "People/Arpit.md",
      "---\ntype: person\naliases:\n- Arp\n---\n\n# Arpit\n\nBadminton friend.\n",
    );
    store.rows.set(
      "Daily/2026/12/2026-12-15.md",
      "---\ntype: daily\ndate: 2026-12-15\n---\n\n# Tuesday, 15 December 2026\n\n- 18:42 — Badminton with [[Arp]] again.\n- 19:00 — Also saw [[Arpit]].\n- 20:00 — Missing [[Nope Nobody]] and ambiguous [[Ram]].\n",
    );
    store.rows.set("People/Ram A.md", "# Ram A\n");
    store.rows.set("Places/Ram B.md", "# Ram B\n");

    const links = await call("GET", "/api/backlinks?path=People%2FArpit.md", { cookie });
    assert.equal(links.status, 200);
    assert.equal(links.json.length, 1);
    assert.equal(links.json[0].path, "Daily/2026/12/2026-12-15.md");
    assert.equal(links.json[0].contexts.length, 2); // alias + exact
    assert.match(links.json[0].contexts[0], /Badminton with/);

    const broken = await call("GET", "/api/broken-links", { cookie });
    const targets = broken.json.map((b: any) => b.target);
    assert.ok(targets.includes("Nope Nobody"));
    assert.ok(targets.includes("Ram")); // ambiguous bare name stays broken

    const related = await call("GET", "/api/related?path=Daily%2F2026%2F12%2F2026-12-15.md", { cookie });
    assert.equal(related.status, 200);
    assert.ok(Array.isArray(related.json.outgoing));
    assert.ok(
      related.json.outgoing.some((link: any) => link.path === "People/Arpit.md"),
    );

    const missing = await call("GET", "/api/backlinks?path=People%2FNobody.md", { cookie });
    assert.equal(missing.status, 404);
  });

  it("renames a note and rewrites links, reporting both key styles", async () => {
    store.rows.set("Inbox/Old Name.md", "# Old Name\n\nSee also [[Old Name]].\n");
    store.rows.set("Daily/2026/12/2026-12-15.md", "Mentioned [[Old Name]] here.\n");

    const res = await call("POST", "/api/notes/rename", {
      cookie,
      body: { old_path: "Inbox/Old Name.md", new_path: "People/Renamed.md" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.path, "People/Renamed.md");
    assert.equal(res.json.notesWithUpdatedLinks, 2);
    assert.equal(res.json.notes_with_updated_links, 2);

    const daily = await call("GET", "/api/note?path=Daily%2F2026%2F12%2F2026-12-15.md", { cookie });
    // Bare-name links rewrite to the new bare name (safe: it stays unique),
    // exactly like archive._update_links_after_rename.
    assert.ok(daily.json.content.includes("Mentioned [[Renamed]] here."));

    const old = await call("GET", "/api/note?path=Inbox%2FOld%20Name.md", { cookie });
    assert.equal(old.status, 404);

    const clash = await call("POST", "/api/notes/rename", {
      cookie,
      body: { old_path: "People/Renamed.md", new_path: "Daily/2026/12/2026-12-15.md" },
    });
    assert.equal(clash.status, 409);
  });

  it("serves Explore stats: counts, streaks, words, top links", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    for (const [day, text] of [
      [twoDaysAgo, "one two three"],
      [yesterday, "four five"],
      [today, "six"],
    ] as const) {
      store.rows.set(
        `Daily/2026/12/${day}.md`,
        `---\ntype: daily\ndate: ${day}\n---\n\n# Day\n\n${text}\n`,
      );
    }
    store.rows.set("People/Arpit.md", `# Arpit\n\none link: [[Daily/2026/12/${today}]]\n`);

    const res = await call("GET", "/api/stats", { cookie });
    assert.equal(res.status, 200);
    assert.equal(res.json.notes, 4);
    assert.equal(res.json.daily_count, 3);
    assert.equal(res.json.current_streak, 3);
    assert.equal(res.json.longest_streak, 3);
    assert.equal(res.json.words, 17); // daily bodies (2+3)+(2+2)+(2+1) + person body (2+3)
    assert.ok(res.json.by_type.daily >= 3);
    const dailyPath = `Daily/2026/12/${today}.md`;
    assert.equal(res.json.mentions[dailyPath], 1);
    assert.ok(res.json.top_linked.some((t: any) => t.path === dailyPath));
  });

  it("answers unimplemented features with an honest 501", async () => {
    for (const path of [
      "/api/search?q=ramen",
      "/api/research?q=badminton",
      "/api/photos",
      "/api/photos/status",
      "/api/attachment?path=x.png",
    ]) {
      const res = await call("GET", path, { cookie });
      assert.equal(res.status, 501, path);
      assert.match(res.json.detail, /stopgap backend/);
    }
    const upload = await call("POST", "/api/attachments", { cookie, body: {} });
    assert.equal(upload.status, 501);
  });

  it("404s unknown API routes with JSON", async () => {
    const res = await call("GET", "/api/does-not-exist", { cookie });
    assert.equal(res.status, 404);
    assert.equal(res.json.detail, "Not found");
  });

  it("refuses to serve data when no password is configured", async () => {
    const savedHash = process.env.CHRONICLE_PASSWORD_HASH;
    const savedSecret = process.env.CHRONICLE_SESSION_SECRET;
    delete process.env.CHRONICLE_PASSWORD_HASH;
    delete process.env.CHRONICLE_SESSION_SECRET;
    try {
      const res = await call("GET", "/api/notes");
      assert.equal(res.status, 503);
      assert.match(res.json.detail, /no password configured/);

      const login = await call("POST", "/api/auth/login", { body: { password: "x" } });
      assert.equal(login.status, 503);
    } finally {
      process.env.CHRONICLE_PASSWORD_HASH = savedHash;
      process.env.CHRONICLE_SESSION_SECRET = savedSecret;
    }
  });

  it("rejects a session issued under a different secret", async () => {
    const res = await call("GET", "/api/notes", {
      cookie: `chronicle_session=${issueToken("wrong-secret", 30)}`,
    });
    assert.equal(res.status, 401);
  });
});
