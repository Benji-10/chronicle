/**
 * Chronicle — scheduled pending-index tick (Netlify scheduled function).
 *
 * Netlify invokes this on its own schedule — free tier included (docs/
 * STOPGAP.md, "Overnight indexing"): hour by hour through the night it
 * drains index_pending, the durable set of notes whose chunks are not
 * known to be current — saved while the embedding provider was unreachable,
 * renamed, deleted, or written before embeddings were configured at all
 * (a reconcile inside the sweep pulls those in). Each invocation stays
 * inside the 30-second scheduled-function limit: indexPendingNotes stops
 * at a wall-clock budget, and the next tick — or any manual
 * POST /api/ai/index-pending — resumes with exactly what remains, the same
 * stepping pattern the rest of the AI layer uses for the serverless time
 * limit.
 *
 * Runs against the same env vars as api.mjs: DATABASE_URL plus the optional
 * CHRONICLE_EMBEDDINGS_* settings. With no embeddings provider configured
 * the tick logs one line and returns; the pending marks simply wait until
 * one is.
 */

import {
  embeddingsAvailable,
  envValue,
  indexPendingNotes,
  makeNeonDb,
  makeSqlRepo,
  readEmbeddingsConfig,
} from "./_lib.mjs";

// 01:17–06:17 UTC: six bounded passes across the night (minute 17 avoids
// the top-of-hour cron crowd and any provider maintenance windows).
export const config = { schedule: "17 1-6 * * *" };

// The scheduled-function limit is 30 s; keep headroom for the Neon
// round-trips and the final count.
const TIME_BUDGET_MS = 22_000;
const BATCH = 10;

export default async () => {
  const connString =
    envValue(process.env, "DATABASE_URL") ??
    envValue(process.env, "NEON_CONNECTION_STRING");
  if (typeof connString !== "string" || !connString.trim()) {
    console.warn("chronicle: index tick skipped — DATABASE_URL is not set");
    return { statusCode: 200 };
  }
  const embeddings = readEmbeddingsConfig(process.env);
  if (!embeddingsAvailable(embeddings)) {
    console.log(
      "chronicle: index tick skipped — no embeddings provider configured," +
        " pending marks keep waiting",
    );
    return { statusCode: 200 };
  }
  try {
    const repo = makeSqlRepo(makeNeonDb(connString.trim()));
    const result = await indexPendingNotes(repo, embeddings, {
      batch: BATCH,
      timeBudgetMs: TIME_BUDGET_MS,
    });
    console.log(`chronicle: index tick — ${JSON.stringify(result)}`);
  } catch (err) {
    // One bad night must never break the schedule.
    console.warn(
      "chronicle: index tick failed:",
      err?.detail ?? err?.message ?? err,
    );
  }
  return { statusCode: 200 };
};
