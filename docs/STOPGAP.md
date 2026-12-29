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
| Search | works — keyword baseline always; **hybrid** (pgvector semantic + BM25, RRF-fused) once embeddings are configured |
| AI chat (ask your archive, answers cite their notes) | **optional** — needs `CHRONICLE_AI_API_KEY`; works with or without embeddings (keyword retrieval degrades gracefully) |
| Research mode (notes + web, cited reports, durable jobs) | **optional** — needs `CHRONICLE_AI_API_KEY`; web sources need a provider (Wikipedia is keyless), notes-only research works without one |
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
`x-goog-api-key` header. The URL Google's own docs suggest for OpenAI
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

## AI capabilities

Retouch, chat, semantic search and research share one provider abstraction:
an OpenAI-compatible chat-completions endpoint, with Google AI Studio
(Gemini) special-cased to its native API — the same four `CHRONICLE_AI_*`
variables as retouch drive everything. All of it stays off until a key is
configured; every feature degrades honestly (hidden buttons, keyword
search, notes-only research) rather than half-working.

| Variable | Value |
| ----- | ----- |
| `CHRONICLE_AI_API_KEY` | any OpenAI-compatible key, or a Google AI Studio (Gemini) key |
| `CHRONICLE_AI_MODEL` | default `gpt-4o-mini` (for Gemini e.g. `gemini-3.1-flash-lite`) |
| `CHRONICLE_AI_BASE_URL` | default `https://api.openai.com/v1`; a Google AI Studio URL routes to Gemini's native API |
| `CHRONICLE_AI_TIMEOUT_MS` | default `9000` — keep under the function limit |

Busy providers never silence the AI. One completion walks a **chain of
targets** — the primary model, the fallback models on the same key, then a
whole fallback provider; a lone provider gets one immediate retry — all
inside the `CHRONICLE_AI_TIMEOUT_MS` wall-clock budget, so a request can't
spend the platform's ~10 s on a server that isn't answering. Transient
failures (429 rate limits, 5xx overloads, timeouts, network breaks) move on
to the next target; a request-shape error on a single target (bad key,
invalid response) still surfaces verbatim as before. When every target
fails, the chat answers an honest "try again in a minute" — with a
**Try again** button next to it.

| Variable | Value |
| ----- | ----- |
| `CHRONICLE_AI_FALLBACK_MODELS` | comma-separated extra model IDs tried on the primary key (e.g. a lighter Gemini model) |
| `CHRONICLE_AI_FALLBACK_API_KEY` | a second provider key — its own quota pool |
| `CHRONICLE_AI_FALLBACK_BASE_URL` | default: the primary base URL — a second key for the same provider needs nothing else |
| `CHRONICLE_AI_FALLBACK_MODEL` | default: the primary model |
| `CHRONICLE_AI_FALLBACK_TIMEOUT_MS` | default: the primary timeout |

Free ways to fill the chain: a second Google account's AI Studio key (same
base URL, its own daily quota), Groq's free tier, an OpenRouter free model,
or Cloudflare Workers AI's OpenAI-compatible endpoint (10,000 neurons/day
free). With several targets the budget is shared — earlier targets get an
even split (a 2.5 s floor each) and the last one whatever remains — so no
single provider can eat the ten seconds.

### Semantic search (pgvector on Neon)

Notes are chunked deterministically (title + heading trail prefixed), each
chunk is embedded and stored in `note_chunks` with a content hash, and
search fuses pgvector cosine neighbours with an in-function BM25 rank by
reciprocal-rank fusion. Indexing runs *after* the save response via the
platform's `waitUntil`, so saving never waits on the embedding provider;
a provider outage is logged and skipped, never a failed save.

| Variable | Value |
| ----- | ----- |
| `CHRONICLE_EMBEDDINGS_API_KEY` | falls back to `CHRONICLE_AI_API_KEY` — one AI Studio key covers everything |
| `CHRONICLE_EMBEDDINGS_BASE_URL` | falls back to `CHRONICLE_AI_BASE_URL` |
| `CHRONICLE_EMBEDDINGS_MODEL` | Gemini host default `text-embedding-004`, otherwise `text-embedding-3-small` (both projected to 768 dimensions, the fixed column size) |
| `CHRONICLE_EMBEDDINGS_TIMEOUT_MS` | default `9000` (chat retrieval clamps to ~2.5 s, then keyword ranking) |

`note_chunks` is a derived, disposable index: chunks are recomputed from
`notes.content`, unchanged chunks (by hash) are never re-embedded, and
`POST /api/ai/reindex` rebuilds everything in batches sized for the
function time limit — call it repeatedly until `remaining` is 0 (curl
does fine; the nightly tick below covers it when you'd rather not).
Changing the embedding model means dropping `note_chunks` and
reindexing; the notes themselves are never touched. Markdown stays the
single source of truth.

### Overnight indexing

Which notes need (re)indexing is tracked durably, not in memory: every
note mutation writes a mark into `index_pending` **before** the save
response returns, the immediate background pass clears the mark on
success, and anything it cannot reach — an embedding-provider outage, a
redeploy, notes written before embeddings were configured (a reconcile
inside the sweep pulls in any note without chunk rows) — stays marked.
A scheduled function, `netlify/functions/index-tick.mjs`, then drains
the set overnight: hour by hour 01:17–06:17 UTC it re-indexes whatever
is pending, cleans up deleted notes' leftover chunks, and stops at a
wall-clock budget so each invocation stays inside the 30-second
scheduled-function limit. A manual `POST /api/ai/index-pending` does
one bounded batch per call — the same resumable shape as
`/api/ai/reindex` — so a big backlog can also be drained by hand:

```bash
# repeat until "remaining": 0
curl -X POST https://<site>.netlify.app/api/ai/index-pending \
  -H "x-chronicle-cron: $CHRONICLE_CRON_SECRET"
```

| Variable | Value |
| ----- | ----- |
| `CHRONICLE_CRON_SECRET` | optional — lets a header-authorised `POST /api/ai/index-pending` run without a session. The scheduled tick runs in-process and never needs it; an external scheduler (GitHub Actions cron, cron-job.org, a Raspberry Pi) does. |

### AI chat

`POST /api/ai/chat` retrieves the most relevant note excerpts (hybrid when
embeddings are on, BM25 otherwise), answers with inline `[n]` citations,
and the UI links every citation back into the archive. Either way
retrieval works on **chunks** — notes are split with the same chunker the
semantic index uses — so a fact deep inside a long note is found on its
own merits instead of hiding behind the note's opening (keyword mode caps
a note at three chunks per answer, so one long note can't crowd out the
rest of the archive). Follow-ups keep
context: the client sends the recent conversation with each message, so
the server stays stateless (the history is cached in `localStorage`, and
nothing about a chat is ever stored in the database). Completions answer
from whatever target in the provider chain is healthy (see "AI
capabilities"), and a failed send leaves a **Try again** button in place
of a reply — one click resends the question. The links come first: the
panel races a retrieval-only call (`POST /ai/chat/sources` — no LLM, no
AI key, same session auth) against the completion and renders the
numbered Sources the moment the archive has been searched, so they are
on screen while the model is still thinking and stay up when a busy
provider makes the reply fail; a successful reply then re-syncs the list
to exactly the chunks it cited. Retrieval itself runs on a tight
embeddings budget (~2.5 s, keyword ranking after that), so a hanging
embeddings provider can never eat the function's ~10 s limit — the
links land even in a busy spell, and the completion keeps most of the
budget for itself.

### Research mode

A research question becomes a durable job in the `research_jobs` table:
planning (the model decomposes it into note and web lookups), searching
your notes, searching the web, and writing the cited report each advance
by ONE step per `POST /api/research/jobs/{id}/step` — every step fits
inside the serverless function limit, so jobs survive closed tabs and
redeploys (the Search page resumes an unfinished job from its list). The
final report cites `[n]` sources that are both Chronicle notes (internal
links) and web pages (external links), and separates what your notes
record from what the web says.

| Variable | Value |
| ----- | ----- |
| `CHRONICLE_WEB_SEARCH_PROVIDER` | `wikipedia` (default — keyless, official API), `brave`, `tavily` or `none` |
| `CHRONICLE_WEB_SEARCH_KEY` | required for brave/tavily (both have free tiers) |
| `CHRONICLE_WEB_SEARCH_COUNT` | results per query, default 5 (max 8) |

### Free-tier honesty

- Free AI providers are busy sometimes — that is what the completion
  chain absorbs (see "AI capabilities"): a lone provider is retried
  once, fallback models and a fallback provider take over, and what
  survives to the user is an honest, retryable error instead of silence.
- Netlify's free plan has no *background* functions, but scheduled
  functions (30 s each) are on it: that is what powers the overnight
  index tick. Research steps stay client-driven and embedding work rides
  `waitUntil` — a ~10 s budget per invocation either way. Long reports
  are bounded by the provider timeout; raise
  `CHRONICLE_AI_TIMEOUT_MS` only if Netlify support bumps the
  function limit.
- Wikipedia is the keyless default for web research — an encyclopaedia,
  not the open web. Brave (2,000 req/month) and Tavily (1,000
  credits/month) both have free tiers and plug in with one key each.
- Embeddings fall back to the retouch key: a Google AI Studio key gives
  free chat, research and `text-embedding-004` embeddings in one
  configuration. OpenAI-compatible embedding providers work too — anything
  speaking `/embeddings`.
- `research_jobs` rows persist (capped to the recent 20 in the UI) — the
  questions and reports are personal data like the notes themselves.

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
- Sessions are stateless HMAC tokens, exactly like `auth.py`: logout clears
  the cookie; an already-issued token cannot be revoked server-side.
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
