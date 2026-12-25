# CHRONICLE

## Personal Life Archive & AI Memory System

**Project Requirements Specification**

Version: 1.1  
Status: Revised architecture — cloud-hosted, mobile-first PWA  
Architecture: Netlify-hosted PWA frontend + self-hosted backend (Oracle Cloud Always Free); zero ongoing cost  
Primary platform: Mobile (installable PWA via iOS Safari and Android/desktop browsers)

> **Changelog**
>
> - **v1.1 (2026-12-13):** Architecture direction revised from a fully local application to a cloud-hosted, mobile-first web application (PWA). Netlify hosts the frontend; an Oracle Cloud Always Free VM (Ampere A1, 2 OCPU / 12 GB target) hosts the backend, the Markdown archive and the self-hosted AI stack. Multi-device access, authentication, encrypted backups, installable PWA support and offline capture with synchronisation are added as requirements. The storage format (§4), AI retrieval design (§6) and photo integration scope (§7) are unchanged apart from hosting references.
> - **v1.0 (2026-12-12):** Initial specification (local-first architecture).

---

# 1. Project Overview

## 1.1 Purpose

Chronicle is a personal life archive designed to record, organise, connect and retrieve an individual's experiences, thoughts, activities, relationships, ideas and memories.

Unlike conventional journalling applications, Chronicle is intended to preserve the entirety of everyday life, including mundane experiences, spontaneous events, conversations, achievements, observations and personal reflections.

The system will use Markdown as its primary storage format and integrate an AI-powered semantic retrieval system to make the archive searchable using natural language.

The long-term objective is to create a searchable, interconnected record of an individual's life.

Example queries:

- What did I do on 15 July?
- How many times did I play badminton this year?
- Who have I played badminton with most frequently?
- What interesting or spontaneous things have I done at university?
- What projects have I thought about but never started?
- What did I eat last Tuesday?
- When did I last meet a professional badminton player?
- Who messaged me on a particular day?
- Find photographs of food I ate in Japan.

## 1.2 Core principles

1. **Zero monetary cost:** All mandatory software, databases, models and services must be free to use. No paid subscriptions, APIs or hosted infrastructure.
2. **Self-hosted and private:** The archive and all AI processing must run on infrastructure controlled by the user (a personal VM), accessed over HTTPS. No third-party AI providers, no telemetry.
3. **Human-readable storage:** Original notes must be stored as ordinary Markdown files.
4. **Non-destructive AI:** AI must not silently modify, rewrite or delete original memories.
5. **Interconnected information:** Notes should support internal links, backlinks and relationships.
6. **Natural-language retrieval:** Users should not need to know database syntax or manually organise every entry.
7. **Portability:** The archive must remain usable independently of Chronicle, and independently of any particular host.
8. **Incremental processing:** Only changed or new content should need re-indexing.
9. **Evidence-based answers:** AI responses should link back to the original information supporting them.
10. **Extensibility:** The architecture should allow future retrieval engines, models and external data integrations to be added without redesigning the storage format.

# 2. Zero-Cost and Licensing Requirements

This is a hard requirement.

## 2.1 Prohibited dependencies

The core application must not require:

- OpenAI API or other paid LLM APIs.
- Paid embedding or reranking APIs.
- Paid vector database hosting.
- Paid SQL database hosting.
- Paid backend hosting.
- Paid image recognition services.
- Paid cloud storage.
- Subscription-based authentication.
- Mandatory proprietary applications.

No functionality should silently fall back to a paid service.

## 2.2 Approved technology candidates

| Component | Preferred technology | Licensing / cost |
|---|---|---|
| Frontend | React + TypeScript + Vite | Open source |
| Markdown editor | CodeMirror 6 | MIT |
| Backend | Python + FastAPI | MIT |
| Frontend hosting | Netlify (free tier) | Free for personal use |
| Backend host | Oracle Cloud Always Free — Ampere A1 (2 OCPU / 12 GB) | Free tier |
| Reverse proxy / TLS | Caddy or Nginx + Let's Encrypt | Open source |
| Permanent storage | Markdown files | No licence required |
| Application metadata | SQLite | Public domain |
| AI retrieval | Khoj | AGPL-3.0 |
| Khoj vector storage | PostgreSQL + pgvector | Free open-source software |
| Local LLM runtime | Ollama | MIT |
| Embedding model | Qwen3-Embedding-0.6B | Apache 2.0 |
| Alternative embedding | BAAI bge-m3 | MIT |
| Image metadata | Pillow / compatible EXIF tools | Free open source |

References:

- [Khoj repository](https://github.com/khoj-ai/khoj)
- [Ollama](https://github.com/ollama/ollama)
- [Qwen3 Embedding](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)
- [BGE-M3](https://huggingface.co/BAAI/bge-m3)
- [SQLite licensing](https://www.sqlite.org/copyright.html)
- [Oracle Cloud Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)

All model weights must have their individual licences checked. An open-source runtime does not automatically make every model it can run freely licensed.

## 2.3 Connectivity and offline requirements

The backend is the authoritative archive and must be reachable over HTTPS for reading and editing. Oracle's Always Free tier is a best-effort environment (§3.3); the application must behave sensibly when the server is unreachable.

- Quick capture must work offline: entries composed without connectivity are queued on the device and synchronised when connectivity returns, with sensible conflict handling (§5.6).
- Existing notes remain readable in the installed PWA shell where previously cached; the archive itself is not fully replicated to devices.
- Local AI retrieval must work whenever the server is up, without external AI services.
- No telemetry or analytics should transmit personal information.
- No external API should be required for ordinary operation.

Internet access is used for: deployments, software updates, initial model downloads, backups and explicitly enabled optional integrations.

# 3. System Architecture

## 3.1 Overview

The application should consist of four independent components.

### A. Chronicle frontend

A mobile-first, responsive web application (PWA) providing:

- Markdown diary editor.
- Navigation and calendar.
- Quick capture.
- Note management.
- Wikilinks and backlinks.
- Search interface.
- Photograph browsing.

The frontend is a standard static build, hosted on Netlify (or any other static host, or served directly by the Chronicle backend). It must be installable as a PWA on iOS Safari and desktop browsers. It must not depend on hosting-provider-specific functionality.

### B. Chronicle backend

A Python (FastAPI) service, hosted on the user's own Oracle Cloud Always Free VM, responsible for:

- Reading and writing Markdown files — the authoritative archive.
- Creating and managing notes.
- Parsing Markdown and YAML frontmatter.
- Resolving internal links.
- Maintaining a note index.
- Detecting file changes.
- Managing attachments.
- Authenticating clients and communicating with Khoj.
- Serving the archive to multiple devices over HTTPS.

The backend binds to localhost and is exposed to the internet only through a reverse proxy with TLS (§3.3).

### C. Khoj retrieval service

A self-hosted AI search system, running on the same VM (Docker), responsible for:

- Document indexing.
- Embedding generation.
- Vector search.
- Semantic retrieval.
- Reranking.
- Multi-step research.
- Natural-language question answering.

Khoj must be self-hosted. Its optional external search and commercial AI integrations must remain disabled by default. Khoj is optional at runtime: the diary must remain fully functional without it (§8.4).

Khoj's official self-hosting implementation uses PostgreSQL with pgvector in its Docker Compose configuration. This database is managed separately from Chronicle's own metadata database.

Reference: https://github.com/khoj-ai/khoj/blob/master/docker-compose.yml

### D. Local model runtime

Ollama or another free, locally hosted model runtime, on the same VM.

Responsibilities:

- Hosting the conversational LLM.
- Supporting local model inference.
- Providing an API to Chronicle and/or Khoj.
- Preventing personal data from being sent to external inference providers.

The model runtime is optional at runtime and subject to the VM's resource constraints (§3.3). Model selection must be configurable, and the system must remain usable with no LLM running.

## 3.2 Architectural independence

Chronicle must not be tightly coupled to Khoj.

The backend should communicate with retrieval engines through a dedicated adapter/interface.

This allows Khoj to be replaced with another semantic retrieval engine in the future without changing the diary application or Markdown storage format.

The frontend must likewise remain independent of the hosting provider and of the backend implementation. It communicates with the backend exclusively through the documented HTTPS REST API, with a configurable API base URL, so the backend can move between localhost (development) and the Oracle VM (production) without frontend redesign.

## 3.3 Deployment topology

Target topology (not provisioned during Phase 1 — see §10):

```text
Phone / laptop — browser or installed PWA
        │  HTTPS
        ▼
Netlify — static frontend (React build)
        │  HTTPS — REST API only
        ▼
Oracle Cloud Always Free VM (Ampere A1: 2 OCPU, 12 GB RAM)
 ├── Reverse proxy (Caddy or Nginx, TLS via Let's Encrypt)   ← only 80/443 public
 ├── Chronicle API (FastAPI)
 │    ├── Markdown archive on disk (authoritative)
 │    └── SQLite (metadata and application state)
 ├── Khoj (Docker) + PostgreSQL + pgvector
 └── Ollama (optional, resource permitting)
```

Constraints and requirements:

- **Constrained environment:** 2 OCPU and 12 GB RAM are shared by every component. The complete stack must be benchmarked on the VM before committing to resource-intensive services (notably Ollama and embedding models). If resources are insufficient, the LLM layer is reduced or omitted — the diary and plain-text search must still work.
- **No guaranteed uptime:** Oracle applies capacity limitations and may reclaim idle Always Free instances. The system must treat the VM as best-effort: the archive must be exportable and backed up off the VM (§8.5), and all indexes must be rebuildable from the Markdown files (§8.3).
- **Port policy:** Only the reverse proxy's ports (80/443) are exposed. Chronicle API, SQLite, PostgreSQL, Khoj and Ollama bind to localhost or private Docker networks and are never published to the public internet.
- **Development:** Day-to-day development runs entirely on localhost (backend + Vite dev server), which remains the primary inner loop. The topology above is the production target introduced in Phase 2.

## 3.4 Data ownership and access

- The server holds the single authoritative copy of the archive, accessible from multiple devices (phone and laptop) concurrently.
- Authentication is required for all API access in production. Credential management must not rely on subscription-based auth services (§2.1).
- Markdown files remain portable: no proprietary database lock-in. Export must produce a standalone, Obsidian-readable copy of the archive at any time.
- Backups are automated, encrypted, and stored outside the VM (§8.5).
- Frontend and backend communicate only over HTTPS with the API described in §3.2; no direct database or file access from clients.

# 4. Markdown Storage and Organisation

## 4.1 Directory structure

Proposed initial organisation:

```text
Chronicle/
│
├── Daily/
│   └── 2026/
│       ├── 11/
│       └── 12/
│
├── Inbox/
│   ├── Quick Entries.md
│   └── Retrospective Memories.md
│
├── People/
│
├── Ideas/
│   ├── Active/
│   ├── Incubating/
│   └── Archived/
│
├── Projects/
│
├── Activities/
│
├── Places/
│
├── Events/
│
├── Attachments/
│   ├── Photos/
│   ├── Documents/
│   └── Other/
│
└── System/
    ├── Settings/
    ├── Index/
    └── Logs/
```

The structure should be configurable.

## 4.2 Daily notes

A new daily note should be generated automatically.

Default filename:

`YYYY-MM-DD.md`

Example:

`Daily/2026/12/2026-12-12.md`

Daily notes should use a minimal template:

```markdown
---
id: 20261212
type: daily
date: 2026-12-12
created: 2026-12-12T11:00:00
---

# Saturday, 12 December 2026

```

The user should be able to write freely without needing to complete predefined fields.

The application should support multiple entries throughout the day, but should not impose mandatory sections or questions.

## 4.3 Retrospective memories

The system must support memories whose dates are unknown or uncertain.

For example:

"I once gave a Dragon's Den presentation for a random student at university."

The memory should be recordable without requiring an exact date.

Suggested metadata:

```yaml
type: retrospective
event_date: null
date_precision: unknown
recorded_at: 2026-12-12
```

The application must distinguish:

- Date of the original experience.
- Date the memory was recorded.
- Exact, approximate or unknown event dates.

Retrospective memories should not be forced into the chronological daily diary.

## 4.4 Note metadata

Notes may contain controlled YAML frontmatter.

Recommended universal properties:

- `id`
- `type`
- `created`
- `updated`
- `aliases`
- `tags`

Additional properties should be defined by the application where appropriate.

The application must not rely on an LLM independently inventing metadata fields.

## 4.5 Internal links

Support Obsidian-compatible Wikilinks:

```markdown
[[People/Quynn]]
[[Ideas/Hybrid smartwatch]]
[[Projects/Personal SRS application]]
```

Obsidian's full internal-link syntax also applies (help.obsidian.md, "Internal
links"):

```markdown
[[People/Quynn|Quynn]]        <!-- alias/display text -->
[[Ideas/Hybrid smartwatch#Risks]]  <!-- a specific heading -->
[[#Journal]]                  <!-- a heading of the current note -->
[[People/Quynn#^summary]]     <!-- a block reference (opaque anchor) -->
![[Attachments/Photos/…]]      <!-- embed (attachments, Phase 4+) -->
```

Required behaviour:

- Autocomplete existing notes after typing `[[`.
- Display note suggestions.
- List the referenced note's headings after `#` inside the link — "# lists
  all the headings in that note" — completing `[[Note#Heading]]` links.
- Ctrl/Cmd-click a wikilink in the editor to open the note it points to;
  a plain click places the caret (edit in place), and hovering a link shows
  a preview card of the target note (the URL for external links).
- Allow creation of missing destination notes.
- Support aliases and display text.
- Resolve links when notes are renamed or moved — heading anchors and
  aliases are preserved in rewritten links.
- Display backlinks.
- Identify broken links (a link is broken when its *note* part does not
  resolve; `[[#Heading]]` same-note links never break).
- Support links from daily notes to people, places, ideas and projects.
- Graph view: every note a node, every resolved link between two notes an
  edge — a canvas force-directed graph (pan, zoom, drag, hover to
  spotlight a note's neighbourhood, click to open), backed by
  `GET /api/graph`.
- Research mode reads linked notes (spec §6.4): the link neighbourhood of
  a detected entity — its outgoing links and backlinks — is added to the
  evidence even when the note's wording never matches the query.

The application should preserve compatibility with Obsidian.

# 5. User Interface Requirements

## 5.1 General design

The application should prioritise writing comfort and ease of use.

It should resemble a lightweight personal notebook rather than a conventional productivity dashboard.

Requirements:

- Minimal, clean interface.
- Dark and light themes.
- Mobile-first responsive layout: designed for phones first, adapting up to desktop.
- Installable as a PWA (§5.6).
- Keyboard shortcuts on desktop.
- Autosaving.
- Fast navigation.
- Minimal interaction required to create a note.
- No mandatory journalling questionnaires.
- No unnecessary gamification.

## 5.2 Main navigation

Five primary sections:

| Section | Purpose |
|---|---|
| Journal | Daily notes and chronological browsing |
| Quick Capture | Record spontaneous memories |
| Explore | Browse people, ideas, projects and activities |
| Search | Natural-language AI retrieval |
| Archive | Historical memories and attachments |

On small screens, primary navigation must remain reachable with a thumb (bottom navigation), with quick capture available as a single prominent action.

## 5.3 Daily journal

Required features:

- Automatically create the daily note.
- Navigate between dates.
- Calendar view.
- Markdown editing.
- Autosave.
- Wikilink autocomplete.
- Backlink display.
- Attachment insertion.
- Word count, optionally.
- Search within the current note.

## 5.4 Quick capture

A globally accessible quick-entry function.

The user should be able to type a short observation, event or memory without manually navigating to a daily note.

Default behaviour: append the entry to today's note, with a timestamp.

The user may optionally choose a different destination.

On mobile, quick capture must be reachable in a single tap from anywhere in the application.

## 5.5 Browsing

The Explore section should support browsing:

- People.
- Ideas.
- Projects.
- Activities.
- Places.
- Events.

Each category should display its corresponding notes, relevant links and backlinks.

## 5.6 Mobile and offline experience

The frontend is a PWA:

- Installable on iOS Safari (Add to Home Screen) and desktop/Android browsers, with an app manifest, icons and a service worker.
- The service worker caches the application shell; API traffic is never cached.
- When the server is unreachable, the app must show a clear offline state rather than failing silently, and quick captures made offline are queued locally (e.g. service worker / IndexedDB) and synchronised when connectivity returns.
- Conflict handling: quick captures are append-only and therefore conflict-free; concurrent edits to the same note must be detected (for example via `updated` timestamps or ETags) and surfaced to the user rather than silently overwritten.
- Timezone handling: the "current day" for daily notes and quick capture is determined by the client device's local date, not the server clock.

# 6. AI and Semantic Retrieval

## 6.1 General approach

Khoj should provide the initial retrieval infrastructure.

The system should not attempt to train an LLM on the diary entries.

Instead:

1. Markdown files are divided into meaningful chunks.
2. An embedding model converts chunks into numerical representations.
3. Embeddings are stored in the retrieval index.
4. User questions are converted into embeddings.
5. Similar passages are retrieved.
6. A reranking model improves the relevance ordering.
7. A local LLM synthesises an answer using retrieved information.

The original Markdown files remain the source of truth.

## 6.2 Embedding model evaluation

Two configurations should be tested.

**Baseline:** Khoj's default local embedding configuration.

**Alternative:** Qwen3-Embedding-0.6B.

BAAI/bge-m3 may also be evaluated.

The models must be compared using a representative collection of diary entries and natural-language questions.

Evaluation criteria:

- Recall of relevant passages.
- Precision of retrieved passages.
- Retrieval of differently worded descriptions of the same activity.
- Multilingual retrieval.
- Performance on short diary entries.
- Performance on questions involving several dates or people.
- Local resource consumption.

The model should be replaceable through configuration.

Changing embedding models must trigger re-indexing of the archive.

## 6.3 Query answering

The AI interface should support questions of varying complexity.

Examples:

**Simple retrieval**
- What did I do yesterday?
- What did I eat last Friday?

**Semantic retrieval**
- What are some interesting spontaneous experiences I've had?
- What were my thoughts about developing a smartwatch?

**Entity-related retrieval**
- What have I done with Quynn?
- When did I last see Arpit?

**Aggregated questions**
- How many times did I play badminton this year?
- How often did I wake up before midday?
- How many matches did I win?

## 6.4 Retrieval accuracy and completeness

Semantic top-k retrieval must not be treated as an exhaustive database query.

For questions requiring comprehensive results, the system should be able to use a more extensive research process.

It should:

- Search using semantic similarity.
- Use keyword and metadata filters where appropriate.
- Expand searches when necessary.
- Inspect relevant source notes.
- Avoid treating cancelled plans as completed activities.
- Present the supporting records.
- Indicate when the retrieved information may be incomplete.

The system must not invent a definitive count from an incomplete set of retrieved passages.

For example, it should say "I found 14 recorded badminton sessions" rather than claim there were exactly 14 sessions in reality.

## 6.5 Evidence and citations

Every substantive answer should ideally contain links to the original notes.

Example:

**You played badminton on 12 recorded occasions in November.**

Supporting entries:

- 2 November
- 4 November
- 7 November
- 9 November
- ...

Each date should link directly to its original daily note.

The user should be able to inspect the supporting information.

## 6.6 AI editing permissions

AI may suggest:

- New note links.
- People associations.
- Project associations.
- Relevant tags.
- Related memories.
- Potentially useful note organisation.

However, it must not silently modify original diary content.

AI-generated changes should be reviewable and reversible.

# 7. Photograph Integration

Photograph integration must be considered during the initial application design, even though sophisticated image retrieval is a later development milestone.

## 7.1 Initial photograph support

The first release should support:

- Importing photographs from the user's devices (uploaded to the server's attachment store).
- Attaching photographs to daily notes.
- Embedding photographs using relative Markdown links.
- Displaying image previews.
- Opening photographs in a larger viewer.
- Preserving original files.
- Recording file metadata.

Example:

```markdown
![Dinner in Japan](../../Attachments/Photos/IMG_1520.jpg)
```

The application should also maintain a media index containing:

- File path.
- Filename.
- Capture timestamp.
- File type.
- File size.
- Image dimensions.
- Available EXIF metadata.
- Optional GPS coordinates.
- Associated notes.

## 7.2 Photograph searching

A future version should support searching images based on their visual contents.

Examples:

- Find photographs of ramen.
- Find pictures of badminton.
- Find the restaurant where I ate sushi.
- Show photographs taken during my Japan trip.
- Find photographs of me with professional badminton players.

This should use local computer vision models.

Possible technologies include:

- CLIP-based image embeddings.
- SigLIP-based image embeddings.
- Local image captioning or vision-language models.

All model downloads and inference must be free and self-hosted. Model licences must be reviewed before adoption.

## 7.3 Date-based image retrieval

Chronicle should combine diary dates with photograph timestamps.

Example query:

"What did I eat on 15 July?"

Potential process:

1. Search diary entries around 15 July.
2. Identify food-related memories.
3. Retrieve photographs taken on or around that date.
4. Use local image understanding to identify candidate food photographs.
5. Rank the relevant results.
6. Display the photographs alongside the original diary entry.

Date ranges should be configurable because photographs may have inaccurate timestamps or timezone differences.

## 7.4 Google Photos integration

Google Photos should be treated as an optional import source, not a required dependency.

Important API limitation:

Google restricted the Photos Library API on 31 March 2025. The API no longer provides unrestricted searching and listing of all existing user-library media.

Two integration methods should be considered.

**A. Google Photos Picker API**

Allow users to select photographs from Google Photos and import them into Chronicle.

Limitations:
- Requires user participation.
- Does not provide unrestricted background searching of the entire library.
- Requires Google account authentication.
- Must comply with Google's current API policies.

Documentation: https://developers.google.com/photos/picker/reference/rest

**B. Google Takeout**

Allow users to import a Google Takeout export.

The import process should:
- Read image files.
- Parse associated JSON metadata.
- Match metadata with the correct photographs.
- Extract original timestamps and available location information.
- Index the photographs locally.

Documentation: https://support.google.com/photos/answer/3024190

This is the preferred route for bulk historical imports.

Chronicle must not depend on Google Photos remaining available as a service.

## 7.5 Image storage

The user should be able to choose between:

- Copying imported photographs into Chronicle's attachment directory on the server.
- Referencing photographs in an existing folder on the server.

The application must warn users that moving or deleting externally referenced photographs can break links.

# 8. Data Management and Reliability

## 8.1 File monitoring

The backend should monitor the Markdown archive for:

- New files.
- Modified files.
- Renamed files.
- Deleted files.
- Changed attachments.

Only changed content should need to be reprocessed.

## 8.2 Incremental indexing

When a file changes:

1. Detect the modification.
2. Parse the updated Markdown.
3. Update the application metadata index.
4. Notify Khoj to synchronise the updated document.
5. Update the relevant search index.
6. Mark processing as complete.

A periodic reconciliation task should identify inconsistencies between the filesystem and indexes.

## 8.3 Recovery

The system must support:

- Exporting the full archive.
- Backing up configuration.
- Recovering from interrupted indexing.
- Rebuilding search indexes from Markdown.
- Recovering deleted or accidentally overwritten notes where backups exist.

Search indexes must be considered disposable and rebuildable.

## 8.4 Data integrity

Original Markdown files must not be dependent on the continued operation of any AI component.

If Khoj or Ollama stops working, the journal must remain fully functional.

## 8.5 Backups and durability

The server's archive is the single authoritative copy and must be protected accordingly:

- Backups run automatically on a schedule (e.g. daily), are encrypted (e.g. age/GPG), and are stored outside the VM — for example on the user's own machines or a free-tier object store.
- A backup must be restorable to a fresh instance with no data loss beyond the last backup window.
- Full Markdown export must be available at any time from the application.
- Because the Always Free VM is best-effort (§3.3), the backup and export paths are not optional features.

# 9. Privacy and Security

Requirements:

- Authenticated access only in production; no unauthenticated API exposure. Localhost-only remains the default during development.
- TLS for all traffic: clients to Netlify, and frontend to backend.
- Only the reverse proxy's ports (80/443) exposed; database and model-inference services (SQLite, PostgreSQL, Khoj, Ollama) never exposed publicly.
- No external AI processing.
- No telemetry.
- No automatic uploading of diary entries anywhere other than the user's own server.
- No unnecessary logging of personal content.
- Explicit user permission for external integrations.
- Secure handling of Google OAuth tokens.
- Clear controls for importing and deleting photographs.
- Encrypted backups (§8.5).
- No subscription-based authentication services (§2.1).

Optional cloud integrations must be disabled by default.

# 10. Development Milestones

## Phase 1: Core diary application

Priority: P0

Implement:

- React and TypeScript frontend.
- Python backend.
- Markdown file management.
- Daily notes.
- Calendar.
- Markdown editing.
- Autosaving.
- Quick capture.
- Folder navigation.
- Wikilinks.
- Backlinks.
- Note creation and renaming.
- Local attachment support.
- Portable archive structure.
- Mobile-first responsive UI with installable PWA foundation (manifest, icons, service worker registration).
- Clean API boundary: frontend communicates only via the REST API with a configurable base URL, keeping it independent of hosting and backend location.

Deliverable: A fully functional diary application with no AI dependency, developed and running locally, structured so the backend can later move to the cloud without frontend redesign.

## Phase 2: Cloud deployment, secure access and Khoj integration

Priority: P0

Implement:

- Oracle Cloud Always Free VM provisioning (Ampere A1, 2 OCPU / 12 GB target).
- Reverse proxy with TLS (Let's Encrypt) and firewall configuration — only 80/443 public.
- Authentication for the Chronicle API.
- Netlify frontend deployment (SPA) with the backend URL configured.
- Self-hosted Khoj deployment with local embedding models.
- Local LLM integration through Ollama, subject to VM resource benchmarking; degrade gracefully when unavailable.
- Markdown archive synchronisation and incremental indexing.
- Natural-language search.
- Search result references.
- Source note navigation.
- Automated encrypted off-VM backups and archive export.

Deliverable: A securely deployed, multi-device, AI-powered personal archive on zero-cost infrastructure.

## Phase 3: Retrieval evaluation

Priority: P1

Implement:

- Embedding model benchmarking.
- Query testing.
- Retrieval recall and precision evaluation.
- Research-mode experiments.
- Search refinement.
- Evidence-based answer presentation.
- Model configuration.

Deliverable: A tested retrieval system with known strengths and limitations.

## Phase 4: Archive exploration and mobile experience

Priority: P1

Implement:

- People pages.
- Project pages.
- Idea pages.
- Activity browsing.
- Historical memory browsing.
- Related note discovery.
- Timeline views.
- Basic personal statistics.
- Offline capture and synchronisation (§5.6), including conflict handling.
- PWA polish: install prompts, offline shell, home-screen experience.

Deliverable: An interactive personal knowledge archive with a dependable mobile experience.

## Phase 5: Photo integration

Priority: P2

Implement:

- EXIF extraction.
- Photo indexing.
- Google Takeout import.
- Google Photos Picker integration.
- Local image embeddings.
- Visual similarity search.
- Date-based photo retrieval.
- Image results in AI conversations.

Deliverable: A searchable multimodal personal archive.

## Phase 6: Further integrations

Priority: P3

Potential future functionality:

- Voice recording and transcription.
- Calendar imports.
- Location history imports.
- Browser bookmarks.
- Email archives.
- Local document imports.
- Smartwatch and health/activity data imports.
- Match tracking.
- Automatic yearly summaries.

All integrations must preserve the zero-cost and self-hosted requirements wherever technically possible.

# 11. Acceptance Criteria

The project should not be considered complete until the following tests pass.

### Core diary

- [ ] User can create a daily note.
- [ ] Notes are saved as ordinary Markdown files.
- [ ] Closing and reopening the application preserves all content.
- [ ] The same files can be opened and edited in Obsidian.
- [ ] Wikilinks resolve correctly.
- [ ] Backlinks update automatically.
- [ ] Renaming notes does not unnecessarily break links.
- [ ] Quick capture works from the main interface.
- [ ] Retrospective memories can be recorded without known dates.

### Hosting, access and mobile

- [ ] The frontend is served over HTTPS and installable as a PWA on iOS and desktop.
- [ ] The archive is reachable from both phone and laptop over HTTPS with authentication.
- [ ] Database and model-inference ports are not publicly accessible.
- [ ] The frontend works unchanged against a different backend origin (configurable API base URL).
- [ ] The full archive can be exported as plain Markdown at any time.
- [ ] Encrypted backups are produced automatically and restorable to a fresh instance.
- [ ] Quick capture works offline and synchronises when connectivity returns.
- [ ] The system remains usable when no LLM is running.

### Retrieval

- [ ] Khoj indexes the diary archive.
- [ ] New notes are indexed without a full archive rebuild.
- [ ] Modified notes are re-indexed.
- [ ] Natural-language queries return relevant diary passages.
- [ ] Search results link to original notes.
- [ ] Retrieval works without external AI services.
- [ ] Uncertain or incomplete answers are clearly identified.
- [ ] The application can operate without Khoj being available.

### Photographs

- [ ] Local photographs can be imported.
- [ ] Photographs can be linked to diary entries.
- [ ] Available EXIF metadata is preserved.
- [ ] The media index can be rebuilt.
- [ ] Google Takeout imports are supported in the designated photo phase.
- [ ] Image search operates locally.
- [ ] The application does not require Google Photos for ordinary photograph management.

### Zero-cost and privacy

- [ ] No paid API keys are required.
- [ ] No subscription is required.
- [ ] No paid cloud database is required (self-hosted SQLite/PostgreSQL only).
- [ ] No external LLM inference is required.
- [ ] No data is transmitted to an external AI provider during ordinary operation.
- [ ] All mandatory dependencies have documented free licences.
- [ ] Offline capture works without connectivity; the archive itself requires the user's own server, and no third party's.

# 12. Explicit Non-Goals for the Initial Release

The first release should NOT attempt to:

- Train a custom LLM.
- Build a bespoke vector database.
- Create a sophisticated event extraction pipeline.
- Automatically ingest all phone data.
- Provide multi-user or shared access (Chronicle is a single-user system).
- Replace Google Photos.
- Implement complex financial analytics.
- Build an elaborate productivity or task-management system.
- Require users to categorise every diary entry manually.
- Promise guaranteed 24/7 uptime — the free-tier backend is best-effort (§3.3), which backups and export mitigate.

These may be considered later, but must not delay the initial diary and retrieval system.

# 13. Final Design Philosophy

Chronicle should preserve life as it happens.

It should not require the user to turn everyday experiences into formal records, complete daily questionnaires or maintain an elaborate personal database.

The user writes naturally. The application handles storage, organisation and linking. AI makes the archive searchable and helps rediscover information.

The original writing remains the authoritative record.

The system should ultimately make it possible to revisit not just important milestones, but also the insignificant experiences, conversations, spontaneous adventures, meals, friendships and ideas that would otherwise gradually disappear from memory.

**The primary measure of success is whether the user can reliably rediscover experiences and information from their own life, even years after they happened.**
