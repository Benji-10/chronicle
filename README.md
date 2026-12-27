# Chronicle

**Personal Life Archive & AI Memory System**

Chronicle is a personal life archive designed to record, organise, connect and retrieve everyday experiences — including the mundane ones: meals, conversations, spontaneous adventures, friendships, ideas and reflections.

Three commitments shape the design:

- **Self-hosted & private** — the archive and all AI inference run on infrastructure you control: a mobile-first PWA on Netlify talking over HTTPS to your own Oracle Cloud free-tier VM. No external AI providers, no telemetry.
- **Human-readable storage** — everything is ordinary, Obsidian-compatible Markdown, so the archive remains usable — and portable, and exportable — even if Chronicle itself disappears.
- **Zero monetary cost** — free, open-source components only: React + TypeScript, FastAPI, SQLite, self-hosted Khoj, Ollama, Netlify free tier, Oracle Cloud Always Free. No paid APIs, subscriptions or hosted infrastructure.

The long-term objective is a searchable, interconnected record of a life: queryable in natural language, with answers that cite the original notes they come from, from your phone or your laptop.

> The user writes naturally. The application handles storage, organisation and linking. AI makes the archive searchable and helps rediscover information. The original writing remains the authoritative record.

## Architecture

```text
Phone / laptop — installed PWA or browser
        │  HTTPS
        ▼
Netlify — static frontend (React build)
        │  HTTPS — REST API only
        ▼
Oracle Cloud Always Free VM (Ampere A1, 2 OCPU / 12 GB)
 ├── Reverse proxy (TLS)            ← only 80/443 public
 ├── Chronicle API (FastAPI) + Markdown archive + SQLite
 ├── Khoj + PostgreSQL/pgvector     (semantic search)
 └── Ollama                         (optional, resource permitting)
```

The frontend is host- and backend-independent: it communicates only through the
REST API with a configurable base URL (`VITE_API_BASE_URL`), so the same build
runs against localhost in development and the Oracle VM in production. Markdown
files are the source of truth; every index and embedding is rebuildable from
them. Full details: [spec v1.1](docs/SPEC.md) and
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) (target topology — the cloud side is
provisioned in Phase 2, not yet).

## Documentation

- **[Requirements specification v1.1](docs/SPEC.md)** — full scope: architecture, Markdown storage format, UI, semantic retrieval design, photo integration, milestones and acceptance criteria.
- **[Deployment architecture](docs/DEPLOYMENT.md)** — the Netlify + Oracle Cloud target topology, security posture and backup plan.
- **[Retrieval evaluation](docs/EVALUATION.md)** — the Phase 3 harness, baseline results and known strengths/limitations of the retrieval stack.

## Roadmap

| Phase | Scope | Priority | Tracking |
| ----- | ----- | -------- | -------- |
| 1 | Core diary application | P0 | #1 |
| 2 | Cloud deployment, secure access & Khoj integration | P0 | #2 |
| 3 | Retrieval evaluation | P1 | #3 |
| 4 | Archive exploration & mobile experience | P1 | #4 |
| 5 | Photo integration | P2 | #5 |
| 6 | Further integrations | P3 | #6 |

The initial release is Phases 1–2: a fully functional diary with no AI dependency, then deployment to the free-tier cloud stack with self-hosted semantic retrieval layered on top. Phase 6 items and everything in [§12 Non-goals](docs/SPEC.md#12-explicit-non-goals-for-the-initial-release) are deliberately excluded from the initial release.

## Using Chronicle

During Phase 1, development runs **entirely on localhost** — nothing is hosted anywhere yet. A small Python service reads and writes plain Markdown files in a folder you choose and serves the API; the React frontend is a mobile-first PWA you run in a dev server or build and serve from the same process. Your notes live on your disk, directly openable in Obsidian or any text editor; the service is just a window onto them.

Requirements: Python 3.10+, Node.js 18+ (Node is only needed to build the frontend).

### Development

```bash
# Backend — API on http://localhost:8000
pip install -r backend/requirements.txt
uvicorn chronicle.main:app --reload --app-dir backend

# Frontend — dev server on http://localhost:5173 (proxies /api to the backend)
cd frontend
npm install
npm run dev
```

### Everyday use (single process)

```bash
cd frontend && npm run build        # once, and after frontend changes
uvicorn chronicle.main:app --app-dir backend
# open http://localhost:8000 — installable as a PWA from the browser
```

The backend serves the built frontend, so a single process runs the whole app.

### Offline capture (spec §5.6)

Quick captures made while the backend is unreachable (installed PWA without a
connection) are queued locally with the device's date and time, shown in the
offline banner, and replayed automatically when connectivity returns. Quick
captures are append-only, so syncing is conflict-free; concurrent edits to the
same note are detected via the `updated` timestamp and surfaced as a choice —
never silently overwritten. The "current day" follows the client device's
local date, not the server clock.

### Attachments

The note toolbar's **Attach** button uploads a file into
`Attachments/<Photos|Documents|Other>/<year>/` and inserts an
Obsidian-compatible link (`![[…]]` for images, `[[…]]` otherwise). Markdown
files are rejected as attachments — they belong in the archive as notes.

### Photographs (Phase 5, spec §7)

Every image in `Attachments/` enters a media index (SQLite under
`System/Index/media.db`, always rebuildable from the files): capture time,
camera and GPS from EXIF, image dimensions, content hash and a perceptual
hash. On top of that index:

- **Photos page** — a gallery grouped by capture month, with a detail view
  (EXIF, linked notes, visually similar photographs) and a day filter.
- **Journal** — a "photographs from this day" strip under the daily entry,
  with an adjustable day range because photo clocks can be inaccurate or in
  another timezone (spec §7.3).
- **Search** — photographs matching the query by filename, caption or camera
  appear alongside note results.
- **Similar photos** — perceptual-hash (dHash) similarity finds re-saved
  copies and near-duplicates out of the box. With an embedding model
  configured (`CHRONICLE_IMAGE_EMBEDDING_MODEL` +
  `CHRONICLE_IMAGE_EMBEDDING_PRETRAINED`, using optional open_clip/torch),
  photographs are embedded for semantic image search ("photos of ramen")
  and image-to-image similarity; without a model the app reports honestly
  that search is text-only (spec §6.4).
- **Google Takeout import** (spec §7.4) — upload a Takeout `.zip` from the
  browser (streamed, capped by `CHRONICLE_IMPORT_MAX_BYTES`, default 2 GB)
  or import a folder/zip already on the server by absolute path. Photos are
  copied into `Attachments/Photos/<capture-year>/` with their Takeout
  timestamps and location, or **referenced in place** (spec §7.5) — external
  references are served read-only and clearly warned about. Identical files
  are de-duplicated by content hash; Google's truncated-metadata JSON
  filenames are handled.

The Google Photos Picker API is deliberately not wired up: it requires Google
Cloud OAuth credentials and Google account authentication, while Takeout is
the preferred bulk route and Chronicle must not depend on Google Photos
remaining available (spec §7.4). Semantic search over photo *content* also
feeds the planned AI conversations once the retrieval stack lands in
Phase 2 (#2).

```bash
# end-to-end check against a throwaway archive
scripts/smoke_phase5.sh python3
```

### Linked notes and the graph view (spec §4.5)

On top of daily notes, write standalone **linked notes** — a page per
person, place, project or idea where you expand on detailed thoughts — and
connect everything with Obsidian's full internal-link syntax:

```markdown
[[People/Quynn]]                     a note
[[People/Quynn|Quynn]]                with display text
[[Ideas/Hybrid smartwatch#Risks]]    a specific heading of a note
[[#Journal]]                         a heading of the current note
[Obsidian Help](https://help.obsidian.md)   plain Markdown links
```

The editor behaves like Obsidian's: typing `[[` offers the archive's notes
(and can create a missing one — the part before any `|` alias is the note
name, and drafting the alias keeps the popup open); typing `#` after a note
name lists that note's headings. **Ctrl/Cmd-click** a link to follow it —
rendered or raw; a **plain click edits the text right there**, and
**hovering** a wikilink shows a preview card of the target note (external
links show their URL; while Ctrl/Cmd is held the cursor turns into a
pointer). Blocks the cursor is not in render live — headings, emphasis,
==highlights==, `code` (fenced blocks get language-aware syntax
highlighting), $LaTeX$ math (`$inline$` and `$$display$$`), #tags,
~~deletions~~, horizontal rules, images, `> [!callouts]`, quotes, tasks and
**tables whose cells carry their inline formatting** all show as they will
read (click into a table to edit its raw markdown); a formatting toolbar
above the editor and **Ctrl/Cmd-B / I / E / K** cover the same ground on
touch keyboards. In **Explore**, right-click (or the
"⋯" button) a note or folder for **Rename / Duplicate / Delete / New note
here**. Backlinks, broken-link reports and rename-time link rewriting
understand the heading and alias forms — a rename rewrites
`[[Old#Heading|text]]` to `[[New#Heading|text]]`. The **Graph** page shows the whole archive as a
force-directed map (pan, zoom, drag, hover to spotlight a note's
neighbourhood, click to open) over `GET /api/graph`. Research mode reads
the link graph too: when a question mentions a person, place or project,
the notes linked around it are added to the evidence even when their
wording never matches the question.

### Search and research (Phase 3, spec §6)

Search is now **ranked** (BM25 over note passages, dependency-free and
entirely local) instead of whole-string matching: the evaluation harness in
`backend/eval/` measures every change — a golden diary corpus, 24 judged
natural-language questions, and Recall@k / Precision@k / MRR / nDCG at a
cutoff. The baseline result that justified the upgrade: substring search
recalled **7.9%** of relevant notes for natural-language questions; BM25
recalls **83.1%** ([docs/EVALUATION.md](docs/EVALUATION.md), including
known limitations and the Phase 2 embedding-benchmarking protocol).

**Research mode** (`GET /api/research`, the *Research* tab on the Search
page) answers questions like "How many times did I play badminton this
year?" or "When did I last see Arpit?" with an evidence-first process:
wide-net retrieval, entity expansion through people/activity/project notes,
date-phrase filters ("in April" filters, it doesn't match every heading),
cancelled plans listed but never counted as sessions, and every supporting
entry linked to its source note. Summaries count only *recorded* entries and
always carry an incompleteness disclaimer — the app never claims a
definitive real-world count from an incomplete set (spec §6.4).

Retrieval is configurable: `CHRONICLE_RETRIEVER` (`bm25`, default, or
`substring` for the Phase 1 baseline) and `CHRONICLE_EMBEDDING_MODEL`
(reserved for the Phase 2 embedding stack; changing it invalidates the
index — re-indexing on model change is enforced in code).

```bash
# run the evaluation (writes eval/reports/report.{json,md})
cd backend && python -m eval.run
# …with the regression guard (fails if BM25 drops below the baseline)
cd backend && python -m eval.run --check
# end-to-end check: ranked search, research mode, harness, both retrievers
scripts/smoke_phase3.sh python3
```

### Using Chronicle before the cloud VM

The cloud stack (Oracle VM, TLS, Khoj — issue #2) does not exist yet, but
Chronicle is usable today — including the deployed Netlify site, which now
runs its own **hosted notes backend** (Netlify Functions + a free-tier Neon
Postgres table; see the end of this section). Locally, three ways to use the
app now, most local first:

1. **Single process on your computer — fully functional today.** Build the
   frontend once and run the backend as described above: the app at
   `http://localhost:8000` is the whole of Chronicle, installable as a PWA.
2. **On your phone over the same Wi-Fi.** Start the backend with
   `uvicorn chronicle.main:app --host 0.0.0.0 --app-dir backend` and open
   `http://<your-computer-ip>:8000` on the phone. It works in the phone
   browser; installing as a PWA and the offline shell need a *secure
   context* (localhost or HTTPS), which a plain LAN address is not.
3. **The deployed Netlify site on its own notes backend — no computer
   needed.** A trimmed Chronicle API (Netlify Functions + Neon Postgres)
   answers `/api/*` at the site's own address: sign in from any device and
   capture, browse, edit, rename, delete and search your notes. Three Netlify
   environment variables switch it on — see ["The hosted notes backend"](#the-hosted-notes-backend-netlify-functions--neon) below.
4. **The deployed Netlify frontend + a full backend reachable over HTTPS.** Run
   your backend anywhere reachable — e.g. your computer behind a free HTTPS
   tunnel (Tailscale Funnel terminates TLS on your machine; Cloudflare
   Tunnel relays through Cloudflare's edge) — then connect from the app:
   1. On the backend, allow the frontend's origin and require a password,
      since the API is reachable beyond localhost:
      `CHRONICLE_CORS_ORIGINS=https://<your-netlify-site>` plus
      `CHRONICLE_PASSWORD_HASH` / `CHRONICLE_SESSION_SECRET` (see
      `backend/chronicle/auth.py`).
   2. In the app: **API connection** → enter the backend origin →
      **Test** → **Save & connect**. The origin is stored per device; no
      rebuild is needed, and an HTTPS page cannot call a plain-http backend
      (the screen says so before the browser does). To return to the built-in
      API of option 3, use **Use same-origin API** on the connection screen.

Without any backend, the deployed app still runs in **capture-only offline
mode**: quick captures queue in the browser — the offline banner's *View
queued captures* lists and deletes them — and sync automatically once an API
is connected. The "Powered by Netlify" badge is hidden by the app stylesheet;
it can also be switched off in the Netlify UI (Project configuration →
General → Powered by Netlify badge) where the plan allows.

A fourth option now exists: the **stopgap backend** ([docs/STOPGAP.md](docs/STOPGAP.md)) — the same Netlify site runs a small serverless API (`netlify/functions/`) backed by a free-tier Neon Postgres table, so the deployed app stores and syncs notes today: sign-in gate, daily notes, editing, quick capture with offline replay, links, search and stats all work, single-user as designed; photographs stay on the full Phase 2 backend. Both backends speak the same REST contract and the same auth scheme, so the VM can take over (or not) without frontend changes. It also hosts an optional **AI layer** ([docs/STOPGAP.md](docs/STOPGAP.md), "AI capabilities"): the **Retouch** editor action rewrites the day's rough bullets into prose (always shown for review before anything is applied); **Search** becomes hybrid — pgvector semantic retrieval fused with BM25 keyword ranking on the same Neon database — once embeddings are configured; **Chat** answers questions about your archive with `[n]` citations linking back to the notes they came from — retrieval works on note chunks either way, so facts buried deep in a long note are still found; and **Research mode** turns a question into a durable job (persisted in Neon, stepped past the serverless time limit) that combines your notes with web sources and writes a structured, cited report. A durable pending set plus a nightly scheduled tick keeps the semantic index caught up — saves index immediately, provider outages and never-indexed notes are swept overnight. One Google AI Studio (Gemini) key — free — powers all of it; every provider is swappable behind the same OpenAI-compatible interface.

### Pointing the frontend at a different backend

The frontend talks to the backend exclusively through the REST API. Its origin
defaults to same-origin (dev proxy or single-process mode); set
`VITE_API_BASE_URL` (see `frontend/.env.example`) to target a deployed backend,
e.g. when hosting on Netlify — or change it per device at runtime with the
in-app connection screen (see above). On the backend side, add the frontend's
origin to `CHRONICLE_CORS_ORIGINS`. This is the boundary that lets the Oracle
VM arrive in Phase 2 without frontend changes.

### Where notes live

The archive location is controlled by the `CHRONICLE_ARCHIVE` environment variable (default: `~/Chronicle`, i.e. `%USERPROFILE%\Chronicle` on Windows). The standard folder structure is created automatically on first start — see [spec §4.1](docs/SPEC.md#41-directory-structure).

### Tests

```bash
cd backend
python -m pip install -r requirements-dev.txt
python -m pytest

# hosted notes backend (Netlify Functions): router, auth interop with the
# Python backend, note semantics — in-memory, no database needed
scripts/smoke_neon_backend.sh
```

## Status

Phase 1 (core diary, #7) and the Phase 2 API work (#9) are merged: the PWA builds on Netlify from `main`, API authentication (scrypt + signed session cookies), the frontend sign-in gate and the full Oracle VM provisioning runbook (`deploy/` + [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)) are in; Khoj/Ollama follow once the VM exists and can be benchmarked (#2). Phase 4 (#4) adds Explore's category/timeline/statistics views, offline capture with synchronisation and conflict handling, the note rename UI, attachment upload and install prompts. Phase 5 (#5) adds the photograph media index: EXIF extraction, the Photos gallery with detail/similar views, date-based retrieval in the journal, text and (optionally, with an embedding model) semantic image search, and Google Takeout import. Phase 3 (#3) delivers the retrieval evaluation harness (golden corpus, judged queries, metrics, regression guard), upgrades search from substring matching to ranked BM25, and adds evidence-based research mode with cancelled-plan separation, date filters and honest recorded-entry counts — semantic embedding benchmarking follows with the Phase 2 VM. The frontend also works before the VM exists: a runtime connection screen points any deployment at a reachable backend, or the app continues in capture-only offline mode (see "Using Chronicle before the cloud VM"). A hosted notes backend (Netlify Functions + Neon Postgres) now also serves the deployed site's own `/api/*` — sign-in, capture, editing and baseline search from any device until the VM exists (same section). Linking is Obsidian-grade: heading links (`[[Note#Heading]]`), same-note links, alias/display text, heading autocomplete, Ctrl/Cmd-click link following with hover previews of the target note, a force-directed graph view over `/api/graph`, and research mode that reads the notes linked around an entity (spec §4.5, §6.4). The editor's live preview renders the full default Obsidian syntax: syntax-highlighted code fences, `$LaTeX$` math, ==highlights==, #tags, `> [!callouts]`, images, rules and tables whose cells keep their inline formatting.

## Licence

Not yet chosen. Note that Khoj, the reference retrieval engine, is AGPL-3.0 — read [§2 Zero-Cost and Licensing Requirements](docs/SPEC.md#2-zero-cost-and-licensing-requirements) before deciding.
