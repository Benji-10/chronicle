import { Link } from "react-router-dom";
import type { Backlink } from "../types";

/** Notes that link to the current note, with context snippets (spec §4.5). */
export default function BacklinksPanel({ backlinks }: { backlinks: Backlink[] }) {
  return (
    <section className="backlinks">
      <h3>Backlinks ({backlinks.length})</h3>
      {backlinks.length === 0 && (
        <p className="muted">No other notes link here yet.</p>
      )}
      <ul>
        {backlinks.map((link) => (
          <li key={link.path}>
            <Link to={`/note?path=${encodeURIComponent(link.path)}`}>
              {link.title}
            </Link>
            {link.contexts[0] && (
              <span className="muted context">{link.contexts[0]}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
