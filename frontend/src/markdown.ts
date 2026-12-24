// Safe markdown → HTML for read-only previews (the AI-retouch review panel).
//
// The editor's live preview (CodeMirror, livePreview.ts) can only render
// the document it is editing, so reviewing a *proposed* rewrite needs its
// own small renderer. The input is HTML-escaped first; only a conservative
// markdown subset is then applied — headings, lists, tables, quotes, code
// fences, rules, inline emphasis, links, wikilinks and tags. Nothing the
// author wrote can become executable: the output is safe for
// dangerouslySetInnerHTML. It is only ever a preview — once applied, the
// editor remains the source of truth.

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Inline markdown on already-escaped text. Inline code is split out first
 * so emphasis and links cannot reach inside it.
 */
function renderInline(escaped: string): string {
  const parts = escaped.split(/(`[^`\n]+`)/);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
        return `<code>${part.slice(1, -1)}</code>`;
      }
      let out = part;
      // Embeds and wikilinks are app plumbing, not prose: chip, not link.
      out = out.replace(
        /!\[\[([^\[\]\n]+)\]\]/g,
        '<span class="md-embed">$1</span>',
      );
      out = out.replace(
        /\[\[([^\[\]\n]+)\]\]/g,
        '<span class="md-wikilink">$1</span>',
      );
      out = out.replace(
        /\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
      );
      out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      out = out.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
      out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
      out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
      // #tag at a word boundary (a lone "#tag" line becomes a full chip).
      out = out.replace(
        /(^|\s)(#[A-Za-z0-9][A-Za-z0-9_\/-]*)/g,
        '$1<span class="md-tag">$2</span>',
      );
      return out;
    })
    .join("");
}

const HEADING_RE = /^(#{1,6})[ \t]+(.*)$/;
const FENCE_RE = /^```.*$/;
const HR_RE = /^ {0,3}([-*_])[ \t]*\1[ \t]*\1[\s\-*_]*$/;
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/;
const BULLET_RE = /^ {0,3}([-*+])[ \t]+(.*)$/;
const ORDERED_RE = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/;

/** A table separator row: `| --- | :---: |` (3+ dashes per column). */
function isTableSeparator(line: string): boolean {
  if (!line.includes("-")) return false;
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

/** `| a | b |` → ["a", "b"]; leading/trailing pipes are dropped. */
function tableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/** A table row: pipe-delimited, with a leading or trailing pipe. */
function isTableRow(line: string): boolean {
  const t = line.trim();
  return (t.startsWith("|") || t.endsWith("|")) && t.includes("|");
}

/** Render the markdown subset into HTML. */
export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const html: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // Fenced code block — raw until the closing fence.
    if (FENCE_RE.test(line)) {
      i += 1;
      const body: string[] = [];
      while (i < lines.length && !FENCE_RE.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence (or EOF)
      html.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      html.push(
        `<h${level}>${renderInline(escapeHtml(heading[2].trim()))}</h${level}>`,
      );
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      html.push("<hr>");
      i += 1;
      continue;
    }

    // Table: header row + separator row, then any further rows.
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const head = tableCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() !== "" && isTableRow(lines[i])) {
        rows.push(tableCells(lines[i]));
        i += 1;
      }
      html.push(
        `<table><thead><tr>${head
          .map((cell) => `<th>${renderInline(escapeHtml(cell))}</th>`)
          .join("")}</tr></thead><tbody>${rows
          .map(
            (row) =>
              `<tr>${row
                .map((cell) => `<td>${renderInline(escapeHtml(cell))}</td>`)
                .join("")}</tr>`,
          )
          .join("")}</tbody></table>`,
      );
      continue;
    }

    const quote = QUOTE_RE.exec(line);
    if (quote) {
      const inner: string[] = [];
      while (i < lines.length) {
        const m = QUOTE_RE.exec(lines[i]);
        if (!m) break;
        inner.push(m[1]);
        i += 1;
      }
      html.push(
        `<blockquote>${renderInline(escapeHtml(inner.join("\n").trim()))}</blockquote>`,
      );
      continue;
    }

    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = BULLET_RE.exec(lines[i]);
        if (!m) break;
        items.push(renderInline(escapeHtml(m[2])));
        i += 1;
      }
      html.push(`<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>`);
      continue;
    }

    const ordered = ORDERED_RE.exec(line);
    if (ordered) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = ORDERED_RE.exec(lines[i]);
        if (!m) break;
        items.push(renderInline(escapeHtml(m[2])));
        i += 1;
      }
      html.push(`<ol>${items.map((item) => `<li>${item}</li>`).join("")}</ol>`);
      continue;
    }

    // Paragraph: consecutive plain lines, joined with a space. A `|`-line
    // only interrupts when a separator row follows (a table starts); a
    // stray pipe line is ordinary text.
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i];
      const startsTable =
        isTableRow(l) && i + 1 < lines.length && isTableSeparator(lines[i + 1]);
      if (
        l.trim() === "" ||
        FENCE_RE.test(l) ||
        HEADING_RE.test(l) ||
        HR_RE.test(l) ||
        QUOTE_RE.test(l) ||
        BULLET_RE.test(l) ||
        ORDERED_RE.test(l) ||
        startsTable
      ) {
        break;
      }
      para.push(l.trim());
      i += 1;
    }
    if (para.length === 0) {
      // Safety: whatever this line is, consume it — never loop in place.
      html.push(`<p>${renderInline(escapeHtml(line.trim()))}</p>`);
      i += 1;
      continue;
    }
    html.push(`<p>${renderInline(escapeHtml(para.join(" ")))}</p>`);
  }

  return html.join("\n");
}
