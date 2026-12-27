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

-- ---------------------------------------------------------------------------
-- Semantic search (optional): note_chunks is a derived, regenerable index
-- over notes.content (chunked, hashed, embedded; drop + POST /api/ai/reindex
-- rebuilds it from the notes alone). Off until an embeddings provider is
-- configured; keyword search keeps working meanwhile.

create extension if not exists vector;

create table if not exists note_chunks (
  user_id     text not null,
  path        text not null,
  chunk_index int  not null,
  content     text not null,          -- chunk text, "# Title > Section" prefixed
  chunk_hash  text not null,          -- sha256: unchanged chunks skip re-embedding
  embedding   vector(768),            -- null until embedded
  primary key (user_id, path, chunk_index)
);

create index if not exists note_chunks_hnsw_idx
  on note_chunks using hnsw (embedding vector_cosine_ops);

-- Overnight indexing: the durable "needs work" set. Every note mutation
-- marks its path before responding; the immediate background pass clears
-- the mark on success; anything it cannot reach stays marked and the
-- nightly scheduled tick (netlify/functions/index-tick.mjs) drains the
-- set. The function creates this table idempotently — this entry just
-- documents the layout for manual setups.
create table if not exists index_pending (
  user_id text not null,
  path    text not null,
  reason  text not null default 'changed',  -- changed | renamed | deleted
  since   timestamptz not null default now(),
  primary key (user_id, path)
);

-- Research mode (optional): durable jobs — each HTTP step advances a job by
-- one unit of work (plan / search notes / search web / synthesize), so a
-- research question survives the serverless function time limit, closed
-- tabs and redeploys.

create table if not exists research_jobs (
  id                text primary key,           -- uuid4, minted by the function
  user_id           text not null,
  query             text not null,
  include_web       boolean not null default true,
  status            text not null default 'queued',  -- queued|running|done|failed|cancelled
  progress          jsonb not null default '{}'::jsonb,
  plan              jsonb,                    -- {note_queries, web_queries}
  sources           jsonb not null default '[]'::jsonb,
  report            text,                     -- final markdown with [n] citations
  error             text,
  attempts          int not null default 0,
  lease_expires_at  timestamptz,              -- crash-safety for stepping
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists research_jobs_updated_idx
  on research_jobs (user_id, updated desc);

-- The notes table itself is unchanged: full-text/BM25 over the same rows
-- can still be added later with no redesign (Postgres tsvector, or the
-- in-function BM25 the stopgap already runs in memory).
