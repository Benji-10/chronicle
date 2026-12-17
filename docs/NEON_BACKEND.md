# The hosted notes backend: Netlify Functions + Neon

Before the Oracle Cloud VM exists (#2), the deployed Netlify site runs an API
of its own: a single Netlify Function (`netlify/functions/api.mjs`) that
serves the REST contract of the Python backend, backed by one Postgres table
on a free-tier [Neon](https://neon.tech) database. The same build of the
frontend then works at its own address — no connection screen, no
`VITE_API_BASE_URL`, no CORS — and notes sync across every signed-in device.

This is a **stopgap, not the Phase 2 architecture**. What it deliberately
shares with the real backend — the API contract, the auth scheme, the Markdown
note format — is what lets either side replace the other without frontend
changes.

## What works

| Area | Status |
| ----- | ----- |
| Sign-in gate (password, scrypt + signed cookie) | full parity with `backend/chronicle/auth.py` — the same `CHRONICLE_PASSWORD_HASH` value works on both, and a session token issued by either backend verifies on the other |
| Journal (daily notes, template, client-date capture) | works |
| Note read / edit / create / rename (with link rewriting) | works |
| Quick capture + offline queue replay (spec §5.6) | works — the queue that exists today in the browser drains automatically |
| Notes list, folder tree, backlinks, broken links, related notes | works (same resolution order: path → alias → unique bare name) |
| Explore statistics (streaks, words, mentions, top links) | works |
| Search | works at the **Phase 1 substring baseline** — ranked BM25 search stays on the Python backend |
| Research mode, attachments, photographs, Takeout import | **not implemented** — honest 501 with a message saying they need the full backend |

## Setup (one-time)

1. **Create a Neon project** (free tier) and copy its connection string.
   The schema (`notes` and `login_failures` tables plus the two standard
   Inbox index notes) is **created automatically** on first use —
   `netlify/functions/schema.sql` is reference DDL if you would rather
   apply it yourself; there is nothing else to run.

2. **Generate the auth secrets** — the same commands as the Python backend:

   ```bash
   echo 'your-password' | python -m chronicle.auth     # prints CHRONICLE_PASSWORD_HASH
   openssl rand -hex 32                                 # a CHRONICLE_SESSION_SECRET
   ```

3. **Set environment variables** in the Netlify UI (Site configuration →
   Environment variables; scopes must include Functions, then redeploy).
   These are server-side secrets and are never exposed to the browser —
   anything `VITE_`-prefixed is baked into the public bundle and must never
   contain a secret. Variable lookup is case-insensitive, so `DATABASE_URL`
   and `database_url` both work.

   | Variable | Value |
   | ----- | ----- |
   | `DATABASE_URL` | the Neon connection string (the **pooled** `-pooler` host is recommended) |
   | `CHRONICLE_PASSWORD_HASH` | from step 2 — reuse the value you use locally |
   | `CHRONICLE_SESSION_SECRET` | from step 2 |
   | `CHRONICLE_SESSION_DAYS` | optional, default 30 |
   | `CHRONICLE_CORS_ORIGINS` | optional, comma-separated origins allowed to call the API cross-site from a browser (the same-origin frontend never needs it) |

4. **Deploy** (push to `main` once merged). Open the site: the sign-in gate
   appears, and after signing in the app is live against Neon. If
   `VITE_API_BASE_URL` was set earlier, or a device points at another
   backend through the in-app connection screen, clear it to return to
   same-origin.

5. **Test locally** any time — no database required:

   ```bash
   scripts/smoke_neon_backend.sh   # or: cd netlify/functions && node --test
   ```

## Security notes

- Every data endpoint requires the signed session cookie. The site being
  public only means the *app shell* is public: a device with the link and
  no password gets the sign-in gate and capture-only mode — captures queue
  locally and sync after sign-in.
- **Fail closed**: if no password is configured, protected routes answer
  401 with setup guidance instead of the Python backend's open-access
  localhost default, which would publish the archive to anyone with the
  link (spec §8 does not survive contact with a public URL).
- Login is throttled at 10 failures / 15 minutes per client IP, and the
  counter lives in Postgres (`login_failures`) so it survives serverless
  instance churn. A successful login clears that IP's counter.
- Sessions are stateless HMAC tokens, exactly like `auth.py`: logout
  clears the cookie; an already-issued token cannot be revoked server-side.
- `DATABASE_URL` exists only in the function environment. The browser
  never sees it.

## Data ownership and exit

`notes.content` is the complete Markdown text — frontmatter included —
byte-for-byte what the Python backend would store on disk. To leave the
stopgap (or back it up), export to plain files:

```sql
-- In the Neon SQL editor, then write each row's content to the file at path:
select path, content from notes where user_id = 'chronicle' order by path;
```

The result is an Obsidian-compatible archive folder, ready for the Phase 2
VM — or the single-process localhost server — with zero conversion. The
table is deliberately one row per note with no derivative index, so the
export is always complete.

## Spec deviations, on purpose

- **Hosted database.** Spec §2 commits to self-hosted storage with zero
  hosted infrastructure; Neon's free tier is hosted (as is Netlify itself,
  which the project already relies on). Recorded here as an accepted
  stopgap deviation, to be superseded by #2 — the data stays Markdown
  and exportable, so the commitment holds in substance.
- **No server-side index.** The Python archive derives everything from
  files on disk; the stopgap derives everything from `notes.content` per
  request — no BM25 index, no media index. Personal-archive scale makes
  that fine.
- Write races (edit-vs-edit, capture-vs-capture) have the same
  last-writer characteristics as the single-process Python backend — the
  409 conflict path that protects concurrent edits is identical.

## Adding accounts later (Netlify Identity)

The design keeps Chronicle single-user (`user_id = 'chronicle'`), but the
table is shaped for accounts: when Netlify Identity is wired in, verify its
JWT in the function (Netlify validates Identity tokens natively and
exposes them via `context.clientContext.identity`), scope every query by
the Identity user id, and migrate the `chronicle` rows once. Nothing else
changes: the same cookie-based gate, the same endpoints, the same
frontend. Note on Identity itself: Netlify announced its deprecation and
then reversed that in February 2026 — it is supported again, but for a
personal archive the password gate above is simpler, has no third-party
dependency, and already protects a published site.
