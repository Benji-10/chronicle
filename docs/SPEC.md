# CHRONICLE

## Personal Life Archive & AI Memory System

**Project Requirements Specification**

Version: 1.0  
Status: Initial development specification  
Architecture: Local-first, open-source, zero-cost  
Primary platform: Windows, with cross-platform support as a design goal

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
2. **Local-first:** Personal information and AI processing should remain on the user's machine.
3. **Human-readable storage:** Original notes must be stored as ordinary Markdown files.
4. **Non-destructive AI:** AI must not silently modify, rewrite or delete original memories.
5. **Interconnected information:** Notes should support internal links, backlinks and relationships.
6. **Natural-language retrieval:** Users should not need to know database syntax or manually organise every entry.
7. **Portability:** The archive must remain usable independently of Chronicle.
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

All model weights must have their individual licences checked. An open-source runtime does not automatically make every model it can run freely licensed.

## 2.3 Offline requirements

After initial installation and model downloads:

- Daily note creation must work offline.
- Note editing and linking must work offline.
- Existing photographs must remain accessible offline.
- Local AI retrieval must work offline.
- No telemetry or analytics should transmit personal information.
- No external API should be required for ordinary operation.

Internet access may be used for software updates, initial model downloads and explicitly enabled optional integrations.

# 3. System Architecture

## 3.1 Overview

The application should consist of four independent components.

### A. Chronicle frontend

A lightweight local web application providing:

- Markdown diary editor.
- Navigation and calendar.
- Quick capture.
- Note management.
- Wikilinks and backlinks.
- Search interface.
- Photograph browsing.

### B. Chronicle backend

A local Python service responsible for:

- Reading and writing Markdown files.
- Creating and managing notes.
- Parsing Markdown and YAML frontmatter.
- Resolving internal links.
- Maintaining a note index.
- Detecting file changes.
- Managing attachments.
- Communicating with Khoj.

### C. Khoj retrieval service

A locally hosted AI search system responsible for:

- Document indexing.
- Embedding generation.
- Vector search.
- Semantic retrieval.
- Reranking.
- Multi-step research.
- Natural-language question answering.

Khoj must be self-hosted. Its optional external search and commercial AI integrations must remain disabled by default.

Khoj's official self-hosting implementation uses PostgreSQL with pgvector in its Docker Compose configuration. This database is managed separately from Chronicle's own metadata database.

Reference: https://github.com/khoj-ai/khoj/blob/master/docker-compose.yml

### D. Local model runtime

Ollama or another free, locally hosted model runtime.

Responsibilities:

- Hosting the conversational LLM.
- Supporting local model inference.
- Providing an API to Chronicle and/or Khoj.
- Preventing personal data from being sent to external inference providers.

## 3.2 Architectural independence

Chronicle must not be tightly coupled to Khoj.

The backend should communicate with retrieval engines through a dedicated adapter/interface.

This allows Khoj to be replaced with another semantic retrieval engine in the future without changing the diary application or Markdown storage format.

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

Required behaviour:

- Autocomplete existing notes after typing `[[`.
- Display note suggestions.
- Allow creation of missing destination notes.
- Support aliases and display text.
- Resolve links when notes are renamed or moved.
- Display backlinks.
- Identify broken links.
- Support links from daily notes to people, places, ideas and projects.

The application should preserve compatibility with Obsidian.

# 5. User Interface Requirements

## 5.1 General design

The application should prioritise writing comfort and ease of use.

It should resemble a lightweight personal notebook rather than a conventional productivity dashboard.

Requirements:

- Minimal, clean interface.
- Dark and light themes.
- Responsive layout.
- Keyboard shortcuts.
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

## 5.5 Browsing

The Explore section should support browsing:

- People.
- Ideas.
- Projects.
- Activities.
- Places.
- Events.

Each category should display its corresponding notes, relevant links and backlinks.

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

- Importing photographs from the local filesystem.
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

All model downloads and inference must be free and local. Model licences must be reviewed before adoption.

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

- Copying imported photographs into Chronicle's attachment directory.
- Referencing photographs in an existing local folder.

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

# 9. Privacy and Security

Requirements:

- Localhost-only access by default.
- No automatic public internet exposure.
- No external AI processing.
- No telemetry.
- No automatic uploading of diary entries.
- No unnecessary logging of personal content.
- Explicit user permission for external integrations.
- Secure handling of Google OAuth tokens.
- Clear controls for importing and deleting photographs.
- Backup recommendations.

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

Deliverable: A fully functional diary application with no AI dependency.

## Phase 2: Khoj integration

Priority: P0

Implement:

- Self-hosted Khoj deployment.
- Local embedding models.
- Local LLM integration through Ollama.
- Markdown archive synchronisation.
- Incremental indexing.
- Natural-language search.
- Search result references.
- Source note navigation.

Deliverable: An operational AI-powered personal archive.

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

## Phase 4: Archive exploration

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

Deliverable: An interactive personal knowledge archive.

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

All integrations must preserve the zero-cost and local-first requirements wherever technically possible.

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
- [ ] No cloud database is required.
- [ ] No external LLM inference is required.
- [ ] No data is transmitted to an external AI provider during ordinary operation.
- [ ] All mandatory dependencies have documented free licences.
- [ ] The application works offline after installation and model downloads.

# 12. Explicit Non-Goals for the Initial Release

The first release should NOT attempt to:

- Train a custom LLM.
- Build a bespoke vector database.
- Create a sophisticated event extraction pipeline.
- Automatically ingest all phone data.
- Synchronise across multiple devices.
- Replace Google Photos.
- Implement complex financial analytics.
- Build an elaborate productivity or task-management system.
- Require users to categorise every diary entry manually.

These may be considered later, but must not delay the initial diary and retrieval system.

# 13. Final Design Philosophy

Chronicle should preserve life as it happens.

It should not require the user to turn everyday experiences into formal records, complete daily questionnaires or maintain an elaborate personal database.

The user writes naturally. The application handles storage, organisation and linking. AI makes the archive searchable and helps rediscover information.

The original writing remains the authoritative record.

The system should ultimately make it possible to revisit not just important milestones, but also the insignificant experiences, conversations, spontaneous adventures, meals, friendships and ideas that would otherwise gradually disappear from memory.

**The primary measure of success is whether the user can reliably rediscover experiences and information from their own life, even years after they happened.**
