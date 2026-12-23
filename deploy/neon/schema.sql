-- Chronicle stopgap backend — Neon Postgres schema (docs/STOPGAP.md).
--
-- One row per Markdown note: `content` holds the full .md text, frontmatter
-- included, byte-for-byte as the Python backend would write it to disk.
-- Markdown stays the source of truth — the export query in docs/STOPGAP.md
-- turns the table back into a folder of .md files at any time.
--
-- Run once: Neon console → SQL Editor → paste → run.
-- Then set DATABASE_URL in the Netlify environment to the *pooled*
-- connection string (host contains "-pooler").

create table if not exists notes (
  -- Reserved for per-account rows when Netlify Identity arrives
  -- (docs/STOPGAP.md, "Adding accounts later"): today every row is 'solo'.
  user_id    text        not null default 'solo',
  path       text        not null,
  content    text        not null,
  created    timestamptz not null default now(),
  updated    timestamptz not null default now(),
  primary key (user_id, path)
);

-- Delta-sync queries ("what changed since …") and cheap ordering.
create index if not exists notes_user_updated_idx
  on notes (user_id, updated desc);

comment on table notes is
  'Chronicle stopgap store: one row per Markdown note; content is the full '
  '.md text (frontmatter included), exportable to plain files at any time.';

-- Search can be added later with no redesign — Postgres full-text indexing
-- over the same rows, e.g.:
--   alter table notes add column search tsvector
--     generated always as (to_tsvector('english', content)) stored;
--   create index notes_search_idx on notes using gin (search);
-- BM25-style ranking and pgvector remain options on the same table.
