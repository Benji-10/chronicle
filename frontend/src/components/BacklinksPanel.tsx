import { Link } from "react-router-dom";
import type { Backlink, OutgoingLink, RelatedNote } from "../types";

interface BacklinksPanelProps {
  backlinks: Backlink[];
  /** Resolved wikilinks from the current note (Phase 4: related discovery). */
  outgoing?: OutgoingLink[];
  /** Notes linking to the same destinations (co-references). */
  related?: RelatedNote[];
}

/**
 * Connections around the current note (spec §4.5, §10 Phase 4): notes
 * linking here, the notes it links to, and notes sharing its links.
 */
export default function BacklinksPanel({
  backlinks,
  outgoing,
  related,
}: BacklinksPanelProps) {
  return (
    <section className="backlinks">
      <h3>Backlinks ({backlinks.length})</h3>
      {backlinks.length === 0 && (
        <p className="muted">No other notes link here yet.</p>
      )}
      <ul>
        {backlinks.map((link) => (
          <li key={`b-${link.path}`}>
            <Link to={`/note?path=${encodeURIComponent(link.path)}`}>
              {link.title}
            </Link>
            {link.contexts[0] && (
              <span className="muted context">{link.contexts[0]}</span>
            )}
          </li>
        ))}
      </ul>
      {outgoing && outgoing.length > 0 && (
        <>
          <h3>Links out ({outgoing.length})</h3>
          <ul>
            {outgoing.map((link) => (
              <li key={`o-${link.path}`}>
                <Link to={`/note?path=${encodeURIComponent(link.path)}`}>
                  {link.title}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      {related && related.length > 0 && (
        <>
          <h3>Related ({related.length})</h3>
          <ul>
            {related.map((note) => (
              <li key={`r-${note.path}`}>
                <Link to={`/note?path=${encodeURIComponent(note.path)}`}>
                  {note.title}
                </Link>
                <span className="muted context">
                  {" "}
                  {note.shared} shared {note.shared === 1 ? "link" : "links"}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
