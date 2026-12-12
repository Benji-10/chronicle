# Chronicle

**Personal Life Archive & AI Memory System**

Chronicle is a personal life archive designed to record, organise, connect and retrieve everyday experiences — including the mundane ones: meals, conversations, spontaneous adventures, friendships, ideas and reflections.

Three commitments shape the design:

- **Local-first & private** — notes and AI processing stay on your machine; localhost-only by default, no telemetry, no external AI providers.
- **Human-readable storage** — everything is ordinary, Obsidian-compatible Markdown, so the archive remains usable even if Chronicle itself disappears.
- **Zero monetary cost** — free, open-source components only: React + TypeScript, FastAPI, SQLite, self-hosted Khoj, Ollama. No paid APIs, subscriptions or hosted infrastructure.

The long-term objective is a searchable, interconnected record of a life: queryable in natural language, with answers that cite the original notes they came from.

> The user writes naturally. The application handles storage, organisation and linking. AI makes the archive searchable and helps rediscover information. The original writing remains the authoritative record.

## Documentation

- **[Requirements specification v1.0](docs/SPEC.md)** — full scope: architecture, Markdown storage format, UI, semantic retrieval design, photo integration, milestones and acceptance criteria.

## Roadmap

| Phase | Scope | Priority | Tracking |
| ----- | ----- | -------- | -------- |
| 1 | Core diary application | P0 | #1 |
| 2 | Khoj integration | P0 | #2 |
| 3 | Retrieval evaluation | P1 | #3 |
| 4 | Archive exploration | P1 | #4 |
| 5 | Photo integration | P2 | #5 |
| 6 | Further integrations | P3 | #6 |

The initial release is Phases 1–2: a fully functional diary with no AI dependency, then self-hosted semantic retrieval layered on top. Phase 6 items and everything in [§12 Non-goals](docs/SPEC.md#12-explicit-non-goals-for-the-initial-release) are deliberately excluded from the initial release.

## Status

Specification complete; no implementation yet. Next step: Phase 1.

## Licence

Not yet chosen. Note that Khoj, the reference retrieval engine, is AGPL-3.0 — read [§2 Zero-Cost and Licensing Requirements](docs/SPEC.md#2-zero-cost-and-licensing-requirements) before deciding.
