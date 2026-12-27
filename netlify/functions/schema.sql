-- Chronicle stopgap backend — Neon Postgres schema (docs/STOPGAP.md).
--
-- One row per Markdown note: `content` holds the full .md text, frontmatter
-- included, byte-for-byte as the Python backend would write it to disk.
-- Markdown stays the source of truth — the export query in docs/STOPGAP.md
-- turns the table back into a folder of .md files at any time.
--
-- The Netlify Function creates everything below idempotently on first use;
-- this file documents the layout and can be applied directly with psql:
--
--   psql "<your Neon connection string>" -f netlify/functions/schema.sql
--
-- user_id is the single user ("chronicle") today; Netlify Identity, if
-- adopted later, subdivides it without a schema change.

-- Notes: the store, not an index.
create table if not exists notes (
  user_id  text not null default 'chronicle',
  path     text not null,
  content  text not null,
  created  timestamptz not null default now(),
  updated  timestamptz not null default now(),
  primary key (user_id, path)
);

-- Incremental sync / "what changed since" queries (future phases).
create index if not exists notes_updated_idx on notes (user_id, updated);

-- Login throttling. The Python backend throttles in memory (one process);
-- on serverless every instance would have its own counter, so the counter
-- lives here. Rows are pruned opportunistically after one hour.
create table if not exists login_failures (
  ip text not null,
  at timestamptz not null default now(),
  primary key (ip, at)
);

-- ---------------------------------------------------------------------------
-- Semantic search (optional): derived, regenerable, disposable.
--
-- note_chunks is an INDEX over notes.content, never a second source of
-- truth: chunks are computed deterministically from a note's body, hashed,
-- and re-embedded only when the text changes. Drop the table and POST
-- /api/ai/reindex rebuilds it from the notes alone. Requires the pgvector
-- extension (available on every Neon plan); the whole layer stays off —
-- search remains keyword-only — until an embeddings provider is configured.

create extension if not exists vector;

create table if not exists note_chunks (
  user_id    text not null,
  path       text not null,
  chunk_index int not null,
  content    text not null,          -- chunk text, "# Title > Section" prefixed
  chunk_hash text not null,          -- sha256: unchanged chunks skip re-embedding
  embedding  vector(768),            -- null until embedded
  primary key (user_id, path, chunk_index)
);

create index if not exists note_chunks_hnsw_idx
  on note_chunks using hnsw (embedding vector_cosine_ops);

-- Notes whose chunks are not known to be current ("needs work" set).
-- Every note mutation marks its path before responding; the immediate
-- background pass clears the mark on success; anything it cannot reach —
-- a provider outage, a redeploy, a note written before embeddings existed —
-- stays marked, and the nightly scheduled tick
-- (netlify/functions/index-tick.mjs) drains the set. Disposable
-- bookkeeping: drop it and the marks rebuild from the next writes (and a
-- POST /api/ai/reindex pass never hurts).
create table if not exists index_pending (
  user_id text not null,
  path    text not null,
  reason  text not null default 'changed',  -- changed | renamed | deleted
  since   timestamptz not null default now(),
  primary key (user_id, path)
);

-- ---------------------------------------------------------------------------
-- Research mode (optional): durable jobs stepped past the serverless
-- function time limit. Each HTTP step advances a job by one unit of work
-- (plan / search notes / search the web / synthesize); a job survives
-- closed tabs and redeploys, and can always be resumed by its id.

create table if not exists research_jobs (
  id                text primary key,          -- uuid4, minted by the function
  user_id           text not null,
  query             text not null,
  include_web       boolean not null default true,
  status            text not null default 'queued',  -- queued|running|done|failed|cancelled
  progress          jsonb not null default '{}'::jsonb,
  plan              jsonb,                     -- {note_queries, web_queries}
  sources           jsonb not null default '[]'::jsonb,
  report            text,                      -- final markdown with [n] citations
  error             text,
  attempts          int not null default 0,
  lease_expires_at  timestamptz,               -- crash-safety for stepping
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists research_jobs_updated_idx
  on research_jobs (user_id, updated desc);
