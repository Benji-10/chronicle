import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api, ApiError } from "../api";
import { renderMarkdown } from "../markdown";
import type { AiStatus, ChatResponse } from "../types";

/**
 * Chat with the archive (POST /api/ai/chat): answers are grounded in
 * retrieved note excerpts and cite them as [n]; the citation list under a
 * reply links straight into the archive. History lives in React state and
 * localStorage, so follow-ups keep context across reloads while the server
 * stays stateless (serverless-friendly).
 */

const HISTORY_KEY = "chronicle-chat-history";
const HISTORY_LIMIT = 24;

type Turn = { role: "user" | "assistant"; content: string };

function loadHistory(): Turn[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as Turn[]) : [];
    return Array.isArray(parsed)
      ? parsed.filter(
          (turn) =>
            (turn.role === "user" || turn.role === "assistant") &&
            typeof turn.content === "string",
        )
      : [];
  } catch {
    return [];
  }
}

/** Split a reply into text and [n] citation chips. */
function renderReply(reply: string): string {
  return renderMarkdown(reply).replace(
    /\[(\d+)\]/g,
    '<sup class="chat-ref" data-ref="$1">[$1]</sup>',
  );
}

export default function ChatPanel({ status }: { status: AiStatus | null }) {
  const [turns, setTurns] = useState<Turn[]>(() => loadHistory());
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [lastCitations, setLastCitations] = useState<ChatResponse["citations"]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(turns.slice(-HISTORY_LIMIT)));
    } catch {
      // Storage full or blocked — the chat works without persistence.
    }
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [turns, busy]);

  /**
   * Send one question after `base` (the turns before it) — shared by the
   * form and by the retry button: the backend retries and falls through
   * its provider chain, so a remaining failure is usually one click away
   * from a provider that has caught its breath.
   */
  const ask = async (message: string, base: Turn[]) => {
    setBusy(true);
    setError(null);
    setFailed(null);
    setLastCitations([]);
    setTurns([...base, { role: "user", content: message }]);
    try {
      const history = base.slice(-12).map((turn) => ({
        role: turn.role,
        content: turn.content,
      }));
      const answer = await api.chat(message, history);
      setTurns([
        ...base,
        { role: "user", content: message },
        { role: "assistant", content: answer.reply },
      ]);
      setLastCitations(answer.citations);
    } catch (err) {
      const detail =
        err instanceof ApiError ? err.message : "The chat request failed.";
      setError(detail);
      if (
        err instanceof ApiError &&
        [502, 503, 504].includes(err.status ?? 0)
      ) {
        setFailed(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const send = (event: FormEvent) => {
    event.preventDefault();
    const message = input.trim();
    if (!message || busy) return;
    setInput("");
    void ask(message, turns);
  };

  /** Resend the question that last failed, replacing its dead turn. */
  const retry = () => {
    if (!failed || busy) return;
    const last = turns[turns.length - 1];
    const base =
      last && last.role === "user" && last.content === failed
        ? turns.slice(0, -1)
        : turns;
    void ask(failed, base);
  };

  const clear = () => {
    setTurns([]);
    setLastCitations([]);
    setError(null);
    setFailed(null);
  };

  if (status && !status.chat) {
    return (
      <div className="chat-disabled">
        <p className="muted">
          Chat is off on this backend — it needs an AI provider key
          (CHRONICLE_AI_API_KEY in the Netlify environment; see
          docs/STOPGAP.md).
        </p>
      </div>
    );
  }

  return (
    <div className="chat">
      <div className="chat-log" ref={listRef}>
        {turns.length === 0 && (
          <p className="muted chat-hint">
            Ask about your own life — answers come from your notes and cite
            them as [1], [2]… Follow-ups keep the conversation.
          </p>
        )}
        {turns.map((turn, index) => (
          <div key={index} className={`chat-turn ${turn.role}`}>
            <div
              className="chat-bubble"
              dangerouslySetInnerHTML={{ __html: renderReply(turn.content) }}
            />
          </div>
        ))}
        {busy && (
          <div className="chat-turn assistant">
            <div className="chat-bubble chat-typing">Thinking…</div>
          </div>
        )}
      </div>

      {error && (
        <p className="chat-error">
          {error}
          {failed && !busy && (
            <>
              {" "}
              <button type="button" className="linklike" onClick={retry}>
                Try again
              </button>
            </>
          )}
        </p>
      )}

      {lastCitations.length > 0 && (
        <div className="chat-citations">
          <h4>Sources</h4>
          <ul>
            {lastCitations.map((citation) => (
              <li key={citation.n}>
                <button
                  type="button"
                  className="linklike"
                  onClick={() =>
                    navigate(`/note?path=${encodeURIComponent(citation.path)}`)
                  }
                  title={citation.path}
                >
                  [{citation.n}] {citation.title}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <form onSubmit={send} className="chat-form">
        <input
          autoFocus
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="e.g. what have I written about ramen?"
          disabled={busy}
        />
        <button className="primary" type="submit" disabled={busy || !input.trim()}>
          {busy ? "…" : "Send"}
        </button>
        {turns.length > 0 && (
          <button type="button" className="linklike" onClick={clear}>
            Clear
          </button>
        )}
      </form>
    </div>
  );
}
