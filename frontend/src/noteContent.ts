// Stored-note content vs. what the editor shows.
//
// A note on disk is `frontmatter + body`, and daily notes from the template
// also start with a `# Weekday, D Month YYYY` heading. That header is
// metadata, not prose: the journal already shows the date above the editor
// and the index derives titles from it. So the editor only ever shows and
// edits the *body*; the header is carried along invisibly and re-attached
// byte-for-byte on save. The storage format, server-side `updated:` patching
// and `[[Note#Heading]]` links are all untouched.

const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n?/;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

/** `.`-escaped literal for building regexes from user-influenced text. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The heading the daily-note template writes for this path:
 * `Daily/2026/12/2026-12-24.md` → "Thursday, 24 December 2026".
 * Null for non-daily paths (or a malformed date).
 */
export function dailyHeadingFor(path: string): string | null {
  const match = /^Daily\/(\d{4})\/(\d{2})\/(\d{4})-(\d{2})-(\d{2})\.md$/i.exec(
    path,
  );
  if (!match) return null;
  const [folderYear, folderMonth, fileYear, fileMonth, fileDay] = match.slice(1);
  // The date in the filename must agree with the folders it lives in.
  if (folderYear !== fileYear || folderMonth !== fileMonth) return null;
  const [y, m, d] = [Number(fileYear), Number(fileMonth), Number(fileDay)];
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${weekday}, ${d} ${MONTHS[m - 1]} ${y}`;
}

/** Offset just past the run of blank lines starting at `from`. */
function skipBlankLines(content: string, from: number): number {
  let end = from;
  while (end < content.length) {
    const newline = content.indexOf("\n", end);
    const lineEnd = newline === -1 ? content.length : newline;
    if (content.slice(end, lineEnd).trim() !== "") return end;
    if (newline === -1) return content.length;
    end = newline + 1;
  }
  return end;
}

export interface SplitNote {
  /** The hidden prefix (frontmatter, plus a template date heading). */
  header: string;
  /** What the editor shows and the user edits. */
  body: string;
}

/**
 * Split stored content into the hidden metadata header and the editable
 * body. Re-joining with {@link joinNoteHeader} reproduces the input
 * byte-for-byte: only a prefix is ever carved off.
 *
 * The daily heading is hidden only while it still equals the generated
 * template title — a hand-edited heading is content and stays visible.
 */
export function splitNoteHeader(content: string, path: string): SplitNote {
  let split = 0;
  const frontmatter = FRONTMATTER_RE.exec(content);
  if (frontmatter) {
    split = skipBlankLines(content, frontmatter[0].length);
  }
  const heading = dailyHeadingFor(path);
  if (heading) {
    // Exactly the template's form: a single `#` and the generated title.
    const headingRe = new RegExp(`^#[ \t]+${escapeRegExp(heading)}[ \t]*$`);
    const rest = content.slice(split);
    const lines = rest.split("\n", 1);
    if (lines.length === 1 && headingRe.test(lines[0])) {
      split = skipBlankLines(content, split + lines[0].length);
    }
  }
  return { header: content.slice(0, split), body: content.slice(split) };
}

/** Re-attach the hidden header to an edited body for saving. */
export function joinNoteHeader(header: string, body: string): string {
  return header ? header + body : body;
}

/** "2026-12-24T09:00:00" → "24 Dec 2026, 09:00"; null when unparseable. */
export function formatCreated(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) return null;
  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(match[3])} ${shortMonths[Number(match[2]) - 1]} ${match[1]}, ${match[4]}:${match[5]}`;
}
