import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError } from "../api";
import { renderMarkdown } from "../markdown";
import type { AiStatus, ResearchJob, ResearchSource } from "../types";

/**
 * Research mode (durable jobs): a question becomes a job in Neon; the panel
 * steps it (plan → search your notes → search the web → write the report)
 * with each HTTP step inside the serverless time limit, so progress
 * survives reloads and the report cites both Chronicle notes and web
 * pages. Closing the tab pauses a job; reopening resumes it from the list.
 */

const STEP_DELAY_MS = 250;

export default function ResearchPanel({ status }: { status: AiStatus | null }) {
  const [query, setQuery] = useState("");
  const [includeWeb, setIncludeWeb] = useState(true);
  const [job, setJob] = useState<ResearchJob | null>(null);
  const [jobs, setJobs] = useState<ResearchJob[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const steppingRef = useRef(false);
  const navigate = useNavigate();

  const researchEnabled = !status || status.research;
  const webAvailable = !status || status.web_search.enabled;

  const refreshJobs = useCallback(async () => {
    try {
      const result = await api.researchJobs();
      setJobs(result.jobs);
    } catch {
      // The list is a convenience; a stopgap backend simply has no jobs.
    }
  }, []);

  useEffect(() => {
    void refreshJobs();
  }, [refreshJobs]);

  /**
   * Drive the job to completion: each POST /step performs one unit of work
   * on the backend and returns the refreshed job, so the loop can stop the
   * moment the job becomes terminal. 409 (another step still running)
   * just waits a beat and retries.
   */
  const runToCompletion = useCallback(async (initial: ResearchJob) => {
    if (steppingRef.current) return;
    steppingRef.current = true;
    setBusy(true);
    try {
      let current: ResearchJob = initial;
      while (current.status === "queued" || current.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, STEP_DELAY_MS));
        try {
          current = await api.researchStep(current.id);
          setJob(current);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) continue; // leased elsewhere
          throw err;
        }
      }
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "The research step failed.",
      );
    } finally {
      steppingRef.current = false;
      setBusy(false);
      void refreshJobs();
    }
  }, [refreshJobs]);

  const start = async (event: FormEvent) => {
    event.preventDefault();
    const question = query.trim();
    if (!question || busy) return;
    setError(null);
    setBusy(true);
    try {
      const created = await api.researchCreate(
        question,
        includeWeb && webAvailable,
      );
      setJob(created);
      setQuery("");
      await runToCompletion(created);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "The research could not start.",
      );
      setBusy(false);
    }
  };

  const openJob = async (existing: ResearchJob) => {
    setJob(existing);
    setError(null);
    if (existing.status === "queued" || existing.status === "running") {
      await runToCompletion(existing);
    }
  };

  const cancel = async () => {
    if (!job) return;
    try {
      await api.researchCancel(job.id);
      setJob({ ...job, status: "cancelled" });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not cancel.");
    }
    void refreshJobs();
  };

  const sourceLink = (source: ResearchSource) =>
    source.kind === "note" ? (
      <button
        type="button"
        className="linklike"
        onClick={() =>
          source.path && navigate(`/note?path=${encodeURIComponent(source.path)}`)
        }
        title={source.path}
      >
        [{source.n}] {source.title} — note
      </button>
    ) : (
      <a href={source.url} target="_blank" rel="noopener noreferrer">
        [{source.n}] {source.title} — web
      </a>
    );

  if (!researchEnabled) {
    return (
      <div className="research-disabled">
        <p className="muted">
          Research is off on this backend — it needs an AI provider key
          (CHRONICLE_AI_API_KEY in the Netlify environment; see
          docs/STOPGAP.md).
        </p>
      </div>
    );
  }

  const running = job?.status === "queued" || job?.status === "running";
  const doneSources = job?.sources ?? [];

  return (
    <div className="research">
      <form onSubmit={start} className="research-form">
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="e.g. what's the history of my ramen obsession?"
          disabled={busy}
        />
        <button
          className="primary"
          type="submit"
          disabled={busy || !query.trim()}
        >
          {busy ? "Researching…" : "Research"}
        </button>
      </form>
      {webAvailable ? (
        <label className="research-scope">
          <input
            type="checkbox"
            checked={includeWeb}
            onChange={(event) => setIncludeWeb(event.target.checked)}
          />
          Include the web (
          {status?.web_search.provider === "wikipedia"
            ? "Wikipedia, keyless"
            : status?.web_search.provider}
          ) alongside your notes
        </label>
      ) : (
        <p className="muted">Your notes only — no web search provider is configured.</p>
      )}

      {error && <p className="chat-error">{error}</p>}

      {job && (
        <div className="research-job">
          <div className="research-head">
            <strong>{job.query}</strong>
            <span className="badge research-status" data-status={job.status}>
              {job.status}
            </span>
            {running && (
              <button type="button" className="linklike" onClick={cancel}>
                Cancel
              </button>
            )}
          </div>

          {job.status !== "done" && job.status !== "cancelled" && (
            <div className="research-progress" role="status">
              <p>
                {job.progress.detail}
                {job.progress.notes.total > 0 &&
                  ` — notes ${job.progress.notes.done}/${job.progress.notes.total}`}
                {job.progress.web.total > 0 &&
                  ` · web ${job.progress.web.done}/${job.progress.web.total}`}
              </p>
              {job.plan && (
                <ul className="research-plan">
                  {job.plan.note_queries.map((sub) => (
                    <li key={`n-${sub}`}>{sub} <span className="muted">(notes)</span></li>
                  ))}
                  {job.plan.web_queries.map((sub) => (
                    <li key={`w-${sub}`}>{sub} <span className="muted">(web)</span></li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {job.status === "failed" && (
            <p className="chat-error">{job.error ?? "The research failed."}</p>
          )}
          {job.status === "cancelled" && (
            <p className="muted">Cancelled — nothing further will run.</p>
          )}

          {job.status === "done" && job.report && (
            <>
              <div
                className="research-report md-render"
                dangerouslySetInnerHTML={{ __html: renderMarkdown(job.report) }}
              />
              <div className="chat-citations">
                <h4>Sources</h4>
                <ul>
                  {doneSources.map((source) => (
                    <li key={source.n}>{sourceLink(source)}</li>
                  ))}
                </ul>
              </div>
            </>
          )}
        </div>
      )}

      {jobs.length > 0 && (
        <div className="research-history">
          <h4>Recent research</h4>
          <ul>
            {jobs.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className="linklike"
                  onClick={() => void openJob(entry)}
                >
                  {entry.query}
                </button>
                <span className="badge research-status" data-status={entry.status}>
                  {entry.status}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
