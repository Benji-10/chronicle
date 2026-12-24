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
 * Optional — enables the AI retouch editor action (POST /api/ai/retouch)
 * through any OpenAI-compatible chat-completions API:
 *   CHRONICLE_AI_API_KEY        provider API key (the feature stays off
 *                               and the button hidden until this is set)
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
 * All logic lives in _lib.mjs; this file only binds the platform pieces.
 */

import {
  envValue,
  handleApi,
  makeSqlRepo,
  readAuthConfig,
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
  return handleApi(req, {
    repo,
    auth: readAuthConfig(process.env),
    context,
  });
};
