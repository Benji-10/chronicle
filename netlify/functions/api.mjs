/**
 * Chronicle API — Netlify Function (Functions 2.0, plain ESM JavaScript).
 *
 * Serves the whole REST surface of the Python backend's notes API from the
 * same origin as the deployed frontend: netlify.toml rewrites /api/* here
 * (placed above the SPA fallback), so the frontend's same-origin default
 * works with no VITE_API_BASE_URL and no runtime connection setup.
 *
 * Environment variables (Netlify UI → Site configuration → Environment
 * variables; scopes must include Functions, then redeploy):
 *   DATABASE_URL                Neon connection string
 *   CHRONICLE_PASSWORD          password, or CHRONICLE_PASSWORD_HASH
 *                               (scrypt; `echo 'pw' | python -m chronicle.auth`)
 *   CHRONICLE_SESSION_SECRET    hex secret (`openssl rand -hex 32`)
 *
 * Optional — enables the AI features through any OpenAI-compatible
 * chat-completions API (all stay off and hidden until configured):
 *   CHRONICLE_AI_API_KEY        provider API key
 *   CHRONICLE_AI_MODEL          default "gpt-4o-mini"
 *   CHRONICLE_AI_BASE_URL       default "https://api.openai.com/v1"; a
 *                               Google AI Studio URL (host
 *                               generativelanguage.googleapis.com) is
 *                               detected and routed through Gemini's
 *                               native API, since the new AQ.-format
 *                               keys don't Bearer-authenticate on the
 *                               OpenAI-compatible route
 *   CHRONICLE_AI_TIMEOUT_MS     default 9000 (sync functions are cut at
 *                               ~10 s unless Netlify raises the limit)
 *
 * Reliability chain — busy free-tier providers never silence the AI: a
 * completion retries transient failures (429, 5xx, timeouts), moves to
 * fallback models and then a fallback provider, all inside the shared
 * CHRONICLE_AI_TIMEOUT_MS budget (docs/STOPGAP.md, "AI capabilities"):
 *   CHRONICLE_AI_FALLBACK_MODELS     extra model IDs on the primary key
 *   CHRONICLE_AI_FALLBACK_API_KEY    second provider key (own quota pool)
 *   CHRONICLE_AI_FALLBACK_BASE_URL   default: the primary base URL
 *   CHRONICLE_AI_FALLBACK_MODEL      default: the primary model
 *   CHRONICLE_AI_FALLBACK_TIMEOUT_MS default: the primary timeout
 *
 * Semantic search (pgvector on Neon) — the same key powers embeddings when
 * the provider is Google AI Studio; any OpenAI-compatible /embeddings
 * endpoint works too:
 *   CHRONICLE_EMBEDDINGS_API_KEY     falls back to CHRONICLE_AI_API_KEY
 *   CHRONICLE_EMBEDDINGS_BASE_URL   falls back to CHRONICLE_AI_BASE_URL
 *   CHRONICLE_EMBEDDINGS_MODEL      default text-embedding-004 (Gemini) or
 *                                   text-embedding-3-small (elsewhere),
 *                                   always projected to 768 dimensions
 *   CHRONICLE_EMBEDDINGS_TIMEOUT_MS default 9000
 *
 * Research-mode web search (optional, swappable):
 *   CHRONICLE_WEB_SEARCH_PROVIDER  wikipedia (default, keyless) | brave |
 *                                  tavily | none
 *   CHRONICLE_WEB_SEARCH_KEY       key for brave/tavily (both have free
 *                                  tiers; wikipedia needs none)
 *   CHRONICLE_WEB_SEARCH_COUNT     default 5 (max 8)
 *
 * Overnight indexing (docs/STOPGAP.md, "Overnight indexing") — the
 * scheduled function netlify/functions/index-tick.mjs drains the
 * index_pending set nightly; this env var additionally lets a header-
 * authorised caller run a sweep over HTTP without a session:
 *   CHRONICLE_CRON_SECRET          optional; `x-chronicle-cron: <secret>`
 *                                  authorises POST /api/ai/index-pending
 *
 * All logic lives in _lib.mjs; this file only binds the platform pieces.
 */

import {
  envValue,
  handleApi,
  makeNeonDb,
  makeNoteIndexer,
  makeSqlRepo,
  readAiConfig,
  readAuthConfig,
  readEmbeddingsConfig,
  readWebSearchConfig,
} from "./_lib.mjs";

export default async (req, context) => {
  const connString =
    envValue(process.env, "DATABASE_URL") ??
    envValue(process.env, "NEON_CONNECTION_STRING");
  const repo = typeof connString === "string" && connString.trim()
    ? makeSqlRepo(makeNeonDb(connString.trim()))
    : null;
  const embeddings = readEmbeddingsConfig(process.env);
  // Note mutations mark index_pending and queue semantic-index work after
  // the response is sent (waitUntil keeps the function alive for it); a
  // provider outage is logged and skipped, never a failed save — the mark
  // stays and the nightly tick retries (index-tick.mjs).
  const indexer = repo
    ? makeNoteIndexer({
        repo,
        embeddings,
        waitUntil: (promise) => context?.waitUntil?.(promise),
      })
    : null;
  return handleApi(req, {
    repo,
    auth: readAuthConfig(process.env),
    ai: readAiConfig(process.env),
    embeddings,
    web: readWebSearchConfig(process.env),
    indexer,
    context,
  });
};
