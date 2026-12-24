# Stopgap backend: Netlify Functions + Neon

Before the Oracle Cloud VM exists (#2), the deployed Netlify site can run a
small API of its own: a single Netlify Function (`netlify/functions/api.ts`)
that serves the REST contract of the Python backend, backed by one Postgres
table on a free-tier [Neon](https://neon.tech) database. The same build of the
frontend then works at its own address — no connection screen, no
`VITE_API_BASE_URL`, no CORS — and notes sync across every signed-in device.

This is a **stopgap, not the Phase 2 architecture**. What it deliberately
shares with the real backend — the API contract, the auth scheme, the Markdown
note format — is what lets either side replace the other without frontend
changes.

## What works

| Area | Status |
| ----- | ----- |
| Sign-in gate (password, scrypt + signed cookie) | full parity with `backend/chronicle/auth.py` — the same `CHRONICLE_PASSWORD_HASH` value works on both |
| Journal (daily notes, template, client-date capture) | works |
| Note read / edit / create / rename (with link rewriting) / delete | works |
| Quick capture + offline queue replay (`spec §5.6`) | works — the queue that exists today in the browser drains automatically |
| Notes list, folder tree, backlinks, broken links, related notes | works (same resolution order: path → alias → unique bare name) |
| Explore statistics (streaks, words, mentions, top links) | works |
| AI retouch (rewrite rough notes into good prose) | **optional** — works once `CHRONICLE_AI_API_KEY` is set; the button stays hidden otherwise |
| Search (BM25), Research mode | **not implemented** — returns an honest 501; they stay on the Phase 2 stack |
| Attachments, photographs, Takeout import | **not implemented** — 501; media lives in `Attachments/` on the VM |

## Setup (one-time, ~10 minutes)

1. **Create a Neon project** (free tier). In the Neon console's SQL editor,
   run `deploy/neon/schema.sql` — it creates the single `notes` table.
2. **Generate the auth secrets** — the same commands as the Python backend:

   ```bash
   echo 'your-password' | python -m chronicle.auth     # prints CHRONICLE_PASSWORD_HASH
   openssl rand -hex 32                                 # a CHRONICLE_SESSION_SECRET
   ```

3. **Set environment variables** in the Netlify UI (Site configuration →
   Environment variables) — these are function-side secrets and are never
   exposed to the browser (anything `VITE_`-prefixed is baked into the public
   bundle and must never contain a secret):

   | Variable | Value |
   | ----- | ----- |
   | `DATABASE_URL` | Neon **pooled** connection string (the host contains `-pooler`) |
   | `CHRONICLE_PASSWORD_HASH` | from step 2 — reuse the value you use locally |
   | `CHRONICLE_SESSION_SECRET` | from step 2 |
   | `CHRONICLE_SESSION_DAYS` | optional, default 30 |

4. **Deploy.** The build command installs `netlify/functions`' dependencies,
   builds the frontend, and the `netlify.toml` rewrite maps `/api/*` to the
   function. Open the site: the sign-in gate appears, and after signing in the
   app is fully live against Neon.

5. **Smoke-test locally** any time:

   ```bash
   scripts/smoke_stopgap.sh        # unit tests: router, auth, semantics, parity vectors
   ```

## AI retouch (optional)

The editor's **Retouch** button sends the entry you are writing to
`POST /api/ai/retouch`; the function rewrites it through an
OpenAI-compatible chat-completions provider — bullet fragments become
paragraphs, repeated values become tables, spelling and grammar are fixed —
while staying faithful to what you actually wrote. The rewrite opens in a
review panel first (Apply / Cancel / Esc), and after applying an **Undo**
stays in the footer until you edit further. Only the visible body is ever
sent; frontmatter and the daily date heading never leave the note.

The feature is off until a key is configured (the button simply stays
hidden). Add, then redeploy:

| Variable | Value |
| ----- | ----- |
| `CHRONICLE_AI_API_KEY` | provider API key — required to enable |
| `CHRONICLE_AI_MODEL` | default `gpt-4o-mini` (for Gemini, a model ID such as `gemini-3.1-flash-lite`) |
| `CHRONICLE_AI_BASE_URL` | default `https://api.openai.com/v1` — point it at Groq, OpenRouter, Together, a local gateway, … anything speaking the OpenAI chat-completions shape; a Google AI Studio URL is detected automatically (see below) |
| `CHRONICLE_AI_TIMEOUT_MS` | default `9000` — Netlify cuts synchronous functions at ~10 s; raise this only after Netlify support bumps the site's function timeout (max 26 s) |

**Google AI Studio (Gemini).** Set the base URL to Google's host and any
Gemini model ID:

```text
CHRONICLE_AI_API_KEY  = your AI Studio key (the new AQ.-format keys work)
CHRONICLE_AI_BASE_URL = https://generativelanguage.googleapis.com
CHRONICLE_AI_MODEL    = gemini-3.1-flash-lite
```

The function detects the Google host and calls Gemini's *native*
`generateContent` API rather than Google's OpenAI-compatible route: AI
Studio's new AQ.-format keys — the only kind it issues now — don't
authenticate as `Authorization: Bearer` on the OpenAI-compatible route
(a Google-side issue), while the native endpoint accepts them via the
`x-goog-api-key` header. The URL Google's own docs suggests for OpenAI
clients (`…/v1beta/openai/`) works here too — the host alone selects the
native route.

A 401/403 from any provider comes back with a hint: the usual cause is a
key from one provider sent to another provider's endpoint (a Gemini key
with the default OpenAI base URL, for example).

The system prompt (see `RETOUCH_SYSTEM_PROMPT` in `netlify/functions/_lib.mjs`)
instructs the model to preserve every fact, `[[wikilink]]` and heading, and
to answer only with the rewritten markdown — but a language model can
still make mistakes, which is exactly why nothing is applied without the
review step. Entries over 16 000 characters are refused with a 413.

## Security notes

- The data endpoints demand a session cookie on every request; the site being
  public only means the *app shell* is public. A device with the link and no
  password gets capture-only mode — captures queue locally and sync after
  sign-in.
- If no password is configured, the function refuses to serve data (503 with
  an explanatory message) instead of the Python backend's open-access default,
  which is a localhost convenience and unsafe on a published URL.
- Login is throttled at 10 failures / 15 minutes per client, in memory per
  warm function instance (best effort, as on the single-process Python host).
- Sessions are stateless HMAC tokens, exactly like `auth.py`: logout clears the
  cookie; an already-issued token cannot be revoked server-side.
- `DATABASE_URL` lives only in the function environment. The frontend never
  sees it.

## Data ownership and exit

The `notes.content` column is the complete Markdown text — frontmatter
included — exactly what the Python backend would store on disk. To leave the
stopgap (or back it up), export to plain files:

```sql
-- In the Neon SQL editor, then copy the rows out (or use \copy from psql):
select path, content from notes where user_id = 'solo' order by path;
```

Write each row's `content` to the file at `path` and you have an
Obsidian-compatible archive folder, ready for the Phase 2 VM — or for the
single-process localhost server — with zero conversion.

## Spec deviations, on purpose

- **Hosted database.** Spec §2 commits to self-hosted SQLite/Postgres with
  zero hosted infrastructure; Neon's free tier is hosted (as is Netlify
  itself, which the project already relies on). Recorded here as an accepted
  stopgap deviation, to be superseded by #2.
- **No server-side index.** The Python archive derives everything from files
  on disk; the stopgap derives everything from `notes.content` per request —
  no BM25 index, no media index. Personal-archive scale makes that fine.
- Write races (edit-vs-edit, capture-vs-capture) have the same last-writer
  characteristics as the single-process Python backend — the 409 conflict
  path that protects concurrent edits is identical.

## Adding accounts later (Netlify Identity)

The design keeps Chronicle single-user (`user_id = 'solo'`), but the table is
shaped for accounts: when Netlify Identity is wired in, verify its JWT in the
function (Netlify validates Identity tokens natively and exposes
`context.clientContext.identity`), scope every query by the Identity user id,
and migrate `solo` rows once. Nothing else changes: the same cookie-based
gate, the same endpoints, the same frontend.

Note on Identity itself: Netlify announced its deprecation and then reversed
that in February 2026 — it is supported again, but for a personal archive the
password gate above is simpler, has no third-party dependency, and already
protects a published site.
