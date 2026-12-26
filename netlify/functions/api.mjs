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
 * All logic lives in _lib.mjs; this file only binds the platform pieces.
 */

import {
  envValue,
  handleApi,
  makeNoteIndexer,
  makeSqlRepo,
  readAiConfig,
  readAuthConfig,
  readEmbeddingsConfig,
  readWebSearchConfig,
} from "./_lib.mjs";

/** Lazily construct the Neon HTTP client (imported only when first used). */
function makeNeonDb(connString) {
  let client = null;
  return {
    async query(text, params = []) {
      if (client === null) {
        const { neon } = await import("@neondatabase/serverless");
        client = neon(connString);
      }
      // One statement per call: sql.query takes $1 placeholders and returns
      // row arrays — the sql function itself is tagged-template-only in
      // @neondatabase/serverless 1.2, so client(text, params) is rejected.
      const rows = await client.query(text, params);
      return { rows };
    },
  };
}

export default async (req, context) => {
  const connString =
    envValue(process.env, "DATABASE_URL") ??
    envValue(process.env, "NEON_CONNECTION_STRING");
  const repo = typeof connString === "string" && connString.trim()
    ? makeSqlRepo(makeNeonDb(connString.trim()))
    : null;
  const embeddings = readEmbeddingsConfig(process.env);
  // Note mutations queue semantic-index work after the response is sent
  // (waitUntil keeps the function alive for it); a provider outage is
  // logged and skipped, never a failed save.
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
