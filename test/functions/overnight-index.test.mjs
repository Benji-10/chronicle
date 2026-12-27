/**
 * Overnight indexing (docs/STOPGAP.md, "Overnight indexing") — the durable
 * index_pending set: marks written before a save responds, the background
 * pass that clears them, the sweep endpoint and its gates, and the
 * batched-resume shape. All against a local in-memory repository and an
 * injected embeddings provider; no dependencies, no database.
 *
 * Kept in its own file with its own compact harness so api.test.mjs stays
 * the notes-API suite; CI runs both (.github/workflows/ci.yml).
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  handleApi,
  makeNoteIndexer,
  readAuthConfig,
  readEmbeddingsConfig,
} from "../../netlify/functions/_lib.mjs";

const PASSWORD = "overnight owl";
const SECRET = "k".repeat(64);

/** Deterministic fake vectors — distinct per chunk text, any dimension. */
function fakeEmbed(texts) {
  return texts.map((text) => {
    const vector = new Array(8).fill(0);
    vector[text.length % 8] = 1;
    return vector;
  });
}

/** In-memory repository: just the surface the index layer touches. */
function makeRepo(seed = []) {
  const notes = new Map(seed);
  const chunks = new Map(); // path → [{chunk_index, content, chunk_hash, embedding}]
  const pending = new Map(); // path → { reason, since } (monotonic serial)
  let serial = 0;
  return {
    notes,
    chunks,
    async listNotes() {
      return [...notes.entries()]
        .map(([path, content]) => ({ path, content }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
    },
    async getNote(path) {
      const content = notes.get(path);
      return content === undefined ? null : { path, content };
    },
    async insertNote(path, content) {
      notes.set(path, content);
    },
    async updateNote(path, content) {
      notes.set(path, content);
    },
    async renameNote(oldPath, newPath) {
      const content = notes.get(oldPath);
      notes.delete(oldPath);
      notes.set(newPath, content);
    },
    async deleteNote(path) {
      notes.delete(path);
    },
    async countRecentFailures() {
      return 0;
    },
    async recordLoginFailure() {},
    async clearLoginFailures() {},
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
    async markPending(path, reason = "changed") {
      const row = pending.get(path);
      pending.set(path, { reason, since: row?.since ?? ++serial });
    },
    async listPending(limit) {
      return [...pending.entries()]
        .sort((a, b) => a[1].since - b[1].since)
        .slice(0, limit)
        .map(([path, row]) => ({ path, reason: row.reason }));
    },
    async countPending() {
      return pending.size;
    },
    async clearPending(path) {
      pending.delete(path);
    },
    async markUnindexedNotesPending() {
      for (const path of notes.keys()) {
        if (!chunks.has(path)) {
          const row = pending.get(path);
          pending.set(path, {
            reason: "changed",
            since: row?.since ?? ++serial,
          });
        }
      }
    },
  };
}

function authConfig(overrides = {}) {
  return readAuthConfig({
    CHRONICLE_PASSWORD: PASSWORD,
    CHRONICLE_SESSION_SECRET: SECRET,
    ...overrides,
  });
}

async function call(method, path, opts = {}) {
  const { body, headers = {}, repo, auth, now, context } = opts;
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json", ...headers };
    init.body = JSON.stringify(body);
  }
  const response = await handleApi(
    new Request(`https://chronicle.test${path}`, init),
    {
      repo: repo ?? makeRepo(),
      auth: auth ?? authConfig(),
      now,
      context,
      embeddings: opts.embeddings,
      indexer: opts.indexer,
    },
  );
  const json = await response.json().catch(() => null);
  return { status: response.status, headers: response.headers, json };
}

async function signIn(repo, auth) {
  const res = await call("POST", "/api/auth/login", {
    repo,
    auth,
    body: { password: PASSWORD },
  });
  assert.equal(res.status, 200, "sign-in for test failed");
  return res.headers.get("set-cookie").split(";")[0];
}

test("a save marks index_pending before responding and clears it after the pass", async () => {
  const repo = makeRepo();
  const cookie = await signIn(repo);
  // Hold the background pass on a gate so the mid-test assertions are
  // deterministic rather than microtask races.
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const embeddings = {
    embed: async (texts) => {
      await gate;
      return fakeEmbed(texts);
    },
    model: "fake-embed",
  };
  const indexer = makeNoteIndexer({ repo, embeddings });
  const res = await call("POST", "/api/notes", {
    repo,
    headers: { cookie },
    indexer,
    body: { path: "Inbox/A.md", content: "# A\n\nAlpha.\n" },
  });
  assert.equal(res.status, 200);
  // The mark is durable before the save response returned...
  assert.equal(await repo.countPending(), 1);
  // ...and the background pass clears it.
  release();
  await indexer.flush();
  assert.equal(await repo.countPending(), 0);
  assert.ok((await repo.listChunkRows("Inbox/A.md")).length > 0);
});

test("an embedding-provider outage leaves the mark; the sweep retries it", async () => {
  const repo = makeRepo();
  const cookie = await signIn(repo);
  const failing = {
    embed: () => {
      throw new Error("provider down");
    },
    model: "fake-embed",
  };
  const indexer = makeNoteIndexer({ repo, embeddings: failing });
  await call("POST", "/api/notes", {
    repo,
    headers: { cookie },
    indexer,
    body: { path: "Inbox/A.md", content: "# A\n\nAlpha.\n" },
  });
  await indexer.flush();
  assert.equal(await repo.countPending(), 1, "the mark survives the failed pass");

  const res = await call("POST", "/api/ai/index-pending", {
    repo,
    headers: { cookie },
    embeddings: { embed: fakeEmbed, model: "fake-embed" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.indexed, 1);
  assert.equal(res.json.remaining, 0);
  assert.equal(await repo.countPending(), 0);
  assert.ok((await repo.listChunkRows("Inbox/A.md")).length > 0);
});

test("the sweep cleans deleted leftovers and reconciles never-indexed notes", async () => {
  const repo = makeRepo([["Inbox/A.md", "# A\n\nAlpha.\n"]]);
  const cookie = await signIn(repo);
  // B was indexed, then deleted after the background cleanup was lost:
  // only its chunk rows and the pending mark remain (no note row anymore).
  await repo.replaceChunks("Inbox/B.md", [
    { index: 0, content: "# B > Beta", hash: "h1", embedding: [1, 0, 0] },
  ]);
  await repo.markPending("Inbox/B.md", "deleted");
  // A has never been indexed and carries no mark — the reconcile pulls it in.
  const res = await call("POST", "/api/ai/index-pending", {
    repo,
    headers: { cookie },
    embeddings: { embed: fakeEmbed, model: "fake-embed" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.indexed, 1);
  assert.equal(res.json.cleaned, 1);
  assert.equal(res.json.remaining, 0);
  assert.equal((await repo.listChunkRows("Inbox/B.md")).length, 0);
  assert.ok((await repo.listChunkRows("Inbox/A.md")).length > 0);
});

test("a rename keeps its mark until the sweep re-verifies the new path", async () => {
  const repo = makeRepo([
    ["Places/Paris.md", "---\ntype: place\n---\n\n# Paris\n\nThe city.\n"],
  ]);
  const cookie = await signIn(repo);
  const embeddings = { embed: fakeEmbed, model: "fake-embed" };
  // Index the note first, then rename it.
  await call("POST", "/api/ai/index-pending", {
    repo,
    headers: { cookie },
    embeddings,
  });
  assert.ok((await repo.listChunkRows("Places/Paris.md")).length > 0);

  const indexer = makeNoteIndexer({ repo, embeddings });
  const renamed = await call("POST", "/api/notes/rename", {
    repo,
    headers: { cookie },
    indexer,
    body: { old_path: "Places/Paris.md", new_path: "Places/France/Paris.md" },
  });
  assert.equal(renamed.status, 200);
  await indexer.flush();
  // The chunk rows moved with the note, but the mark waits for verification.
  assert.ok(
    (await repo.listChunkRows("Places/France/Paris.md")).length > 0,
    "chunk rows moved with the note",
  );
  assert.equal(await repo.countPending(), 1, "the mark waits for the sweep");

  const res = await call("POST", "/api/ai/index-pending", {
    repo,
    headers: { cookie },
    embeddings,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.remaining, 0);
  assert.equal(await repo.countPending(), 0);
});

test("the sweep is batched and resumable, like /ai/reindex", async () => {
  const seed = [];
  for (let i = 1; i <= 7; i += 1) {
    seed.push([`Inbox/N${i}.md`, `# N${i}\n\nNote number ${i}.\n`]);
  }
  const repo = makeRepo(seed);
  const cookie = await signIn(repo);
  const embeddings = { embed: fakeEmbed, model: "fake-embed" };
  for (const [path] of seed) await repo.markPending(path, "changed");

  const first = await call("POST", "/api/ai/index-pending", {
    repo,
    headers: { cookie },
    embeddings,
  });
  assert.equal(first.status, 200);
  assert.equal(first.json.processed, 5);
  assert.equal(first.json.remaining, 2);

  const second = await call("POST", "/api/ai/index-pending", {
    repo,
    headers: { cookie },
    embeddings,
  });
  assert.equal(second.json.processed, 2);
  assert.equal(second.json.remaining, 0);
  assert.equal(await repo.countPending(), 0);
  assert.ok((await repo.listChunkRows("Inbox/N7.md")).length > 0);
});

test("index-pending gates honestly: 401 anonymous, 503 unconfigured, cron secret", async () => {
  const anonymous = await call("POST", "/api/ai/index-pending", {});
  assert.equal(anonymous.status, 401);

  const auth = authConfig({ CHRONICLE_CRON_SECRET: "tick-secret" });
  const repo = makeRepo([["Inbox/A.md", "# A\n\nAlpha.\n"]]);
  const cookie = await signIn(repo, auth);
  const off = await call("POST", "/api/ai/index-pending", {
    repo,
    auth,
    headers: { cookie },
    embeddings: readEmbeddingsConfig({}),
  });
  assert.equal(off.status, 503);
  assert.match(off.json.detail, /CHRONICLE_EMBEDDINGS_API_KEY/);

  // A wrong secret without a session is still just anonymous.
  const wrong = await call("POST", "/api/ai/index-pending", {
    repo,
    auth,
    headers: { "x-chronicle-cron": "not-the-secret" },
  });
  assert.equal(wrong.status, 401);

  // The right secret runs the sweep with no session at all.
  const ok = await call("POST", "/api/ai/index-pending", {
    repo,
    auth,
    headers: { "x-chronicle-cron": "tick-secret" },
    embeddings: { embed: fakeEmbed, model: "fake-embed" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.indexed, 1);
  assert.equal(ok.json.remaining, 0);
});
