-- Chronicle on Neon Postgres — reference schema.
--
-- Optional: the Netlify Function creates this schema automatically on
-- first use (idempotent `create table if not exists`). This file documents
-- the layout and can be applied directly with psql:
--
--   psql "<your Neon connection string>" -f netlify/functions/schema.sql
--
-- Markdown content is the source of truth (spec §2): each note keeps its
-- full text, frontmatter included, exactly as the Python backend stores
-- it in a file. Rows are a store, not a derivative index — the archive can
-- always be exported back to a plain folder of .md files:
--
--   psql "<connection string>" -Atc \
--     "select '```' || path || '```' from notes" >/dev/null  # (paths)
--   psql "<connection string>" -Atc "select content from notes order by path"
--
-- user_id is the single user ("chronicle") today; Netlify Identity, if
-- adopted later, subdivides it without a schema change.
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
