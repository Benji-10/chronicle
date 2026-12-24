// Obsidian-style live preview for the note editor.
//
// Blocks the cursor is NOT in render their markdown — headings grow, **bold**
// loses its asterisks, [[wikilinks]] become plain links, list markers turn
// into bullets, tables become real tables. The block touched by the
// selection always shows the raw syntax, exactly like Obsidian's live-preview
// mode, so typing never fights the formatting. When the editor loses focus,
// everything renders.
//
// Markdown structure comes from the Lezer tree @codemirror/lang-markdown
// already parses; wikilinks and task checkboxes are not in that grammar and
// are matched per line with regexes instead.
//
// Tables are the one block that cannot render through the view plugin: a
// plugin's decorations may not replace line breaks, and a real table needs
// whole lines at once. Their block widgets come from a StateField instead
// (state-field decorations may cross line boundaries).
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Range } from "@codemirror/state";
import { StateField } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";

const hide = () => Decoration.replace({});

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-bullet";
    span.textContent = "•";
    return span;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(private readonly checked: boolean) {
    super();
  }
  override eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked;
  }
  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = this.checked ? "cm-md-checkbox checked" : "cm-md-checkbox";
    return span;
  }
}

const WIKILINK_RE = /(!?)\[\[([^\[\]\n]+?)]]/g;
const TASK_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[([ xX])\][ \t]/;

const CODE_MARKS = new Set(["CodeMark"]);
const EMPHASIS_MARKS = new Set(["EmphasisMark", "StrikethroughMark"]);

/** Nodes that only group other blocks — they never style anything. */
const CONTAINERS = new Set(["Document", "BulletList", "OrderedList"]);

function overlaps(
  from: number,
  to: number,
  spans: ReadonlyArray<readonly [number, number]>,
): boolean {
  return spans.some(([a, b]) => from < b && to > a);
}

/** Hide the given mark-named children, returning the inner [from, to]. */
function hideMarkChildren(
  node: SyntaxNode,
  markNames: ReadonlySet<string>,
  ranges: Range<Decoration>[],
): [number, number] | null {
  let first: SyntaxNode | null = null;
  let last: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (markNames.has(child.name)) {
      if (!first) first = child;
      last = child;
    }
  }
  if (!first || !last) return null;
  ranges.push(hide().range(first.from, first.to));
  if (last !== first) ranges.push(hide().range(last.from, last.to));
  return [first.to, last.from];
}

/** First pass: ranges where raw text is literal (code spans/blocks). */
function collectCodeRanges(tree: Tree): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  const visit = (node: SyntaxNode): void => {
    if (
      node.name === "FencedCode" ||
      node.name === "CodeBlock" ||
      node.name === "InlineCode"
    ) {
      spans.push([node.from, node.to]);
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      visit(child);
    }
  };
  visit(tree.topNode);
  return spans;
}

/**
 * Second pass: `[[Note#Heading|Alias]]`, `[[Note]]`, `![[embeds]]` and
 * `- [ ]` task checkboxes per non-active line, skipping code interiors.
 */
function regexDecorations(
  state: EditorState,
  active: Set<number>,
  codeSpans: ReadonlyArray<readonly [number, number]>,
): { ranges: Range<Decoration>[]; spans: Array<readonly [number, number]> } {
  const ranges: Range<Decoration>[] = [];
  const spans: Array<readonly [number, number]> = [];
  for (let n = 1; n <= state.doc.lines; n += 1) {
    if (active.has(n)) continue;
    const line = state.doc.line(n);
    for (const match of line.text.matchAll(WIKILINK_RE)) {
      const from = line.from + (match.index ?? 0);
      const to = from + match[0].length;
      if (overlaps(from, to, codeSpans)) continue;
      const embed = match[1] === "!";
      const bodyStart = from + (embed ? 3 : 2);
      const bodyEnd = to - 2;
      ranges.push(hide().range(from, bodyStart)); // "!" "[[" …
      ranges.push(hide().range(bodyEnd, to)); // … "]]"
      let displayFrom = bodyStart;
      const pipe = match[2].indexOf("|");
      if (pipe !== -1) {
        const pipePos = bodyStart + pipe;
        // Hide "Note#anchor|" when an alias follows the pipe.
        ranges.push(hide().range(bodyStart, pipePos + 1));
        displayFrom = pipePos + 1;
      }
      if (displayFrom < bodyEnd) {
        ranges.push(
          Decoration.mark({
            class: embed ? "cm-md-link cm-md-embed" : "cm-md-link",
          }).range(displayFrom, bodyEnd),
        );
      }
      spans.push([from, to]);
    }
    const task = TASK_RE.exec(line.text);
    if (task?.index !== undefined) {
      const boxFrom = line.from + task.index + task[1].length;
      if (!overlaps(boxFrom, boxFrom + 3, codeSpans)) {
        const done = task[2] !== " ";
        ranges.push(
          Decoration.replace({
            widget: new CheckboxWidget(done),
          }).range(boxFrom, boxFrom + 3),
        );
        // A finished task reads as finished: dimmed, struck-through text.
        if (done && boxFrom + 3 < line.to) {
          ranges.push(
            Decoration.mark({ class: "cm-md-task-done" }).range(
              boxFrom + 3,
              line.to,
            ),
          );
        }
      }
    }
  }
  return { ranges, spans };
}

/** Third pass: tree-driven decorations for blocks the cursor is not in. */
function treeDecorations(
  state: EditorState,
  active: Set<number>,
  wikilinks: ReadonlyArray<readonly [number, number]>,
  tree: Tree,
): Range<Decoration>[] {
  const { doc } = state;
  const ranges: Range<Decoration>[] = [];

  const lineIsActive = (from: number, to: number): boolean => {
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(Math.max(from, to - 1)).number;
    for (let n = first; n <= last; n += 1) {
      if (active.has(n)) return true;
    }
    return false;
  };

  /** Hide the ``` fence lines of a code block the cursor is outside of. */
  const hideFences = (node: SyntaxNode): void => {
    const first = doc.lineAt(node.from);
    const last = doc.lineAt(Math.max(node.from, node.to - 1));
    for (const line of first === last ? [] : [first, last]) {
      if (lineIsActive(line.from, line.to)) continue;
      if (/^[ \t]*(```|~~~)/.test(line.text)) {
        ranges.push(hide().range(line.from, line.to));
      }
    }
  };

  /** Give every line of a block a class (plus first/last variants). */
  const addLineClass = (
    node: SyntaxNode,
    className: string,
    firstClass: string | undefined,
    lastClass: string | undefined,
  ): void => {
    const first = doc.lineAt(node.from).number;
    const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
    for (let n = first; n <= last; n += 1) {
      const line = doc.line(n);
      let cls = className;
      if (n === first && firstClass) cls += ` ${firstClass}`;
      if (n === last && lastClass) cls += ` ${lastClass}`;
      ranges.push(Decoration.line({ class: cls }).range(line.from));
    }
  };

  const visit = (node: SyntaxNode): void => {
    // Inside a wikilink the inner "[...]" parses as a Link, but the regex
    // pass already rendered the whole construct — skip just those nodes,
    // not their ancestors (a paragraph containing a wikilink still renders
    // the rest of its markdown).
    if (
      (node.name === "Link" || node.name === "Image") &&
      overlaps(node.from, node.to, wikilinks)
    ) {
      return;
    }

    // Block styles that persist even on the cursor's line: the quote's
    // left border and the code block's background read as container
    // styling, not as syntax to reveal while editing.
    if (node.name === "FencedCode" || node.name === "CodeBlock") {
      addLineClass(node, "cm-md-code-block", "cm-md-code-first", "cm-md-code-last");
      if (node.name === "FencedCode") hideFences(node);
      return; // the code itself stays exactly as typed
    }
    if (node.name === "Blockquote") {
      addLineClass(node, "cm-md-quote-line", "cm-md-quote-first", undefined);
      ranges.push(
        Decoration.mark({ class: "cm-md-quote" }).range(node.from, node.to),
      );
      // fall through: inline hiding below applies when not active
    }

    // The block the cursor is in always shows its raw syntax.
    if (!CONTAINERS.has(node.name) && lineIsActive(node.from, node.to)) {
      return;
    }

    switch (node.name) {
      case "InlineCode": {
        // `code` → hide the backticks, style the inner text.
        const inner = hideMarkChildren(node, CODE_MARKS, ranges);
        if (inner && inner[0] < inner[1]) {
          ranges.push(
            Decoration.mark({ class: "cm-md-code" }).range(inner[0], inner[1]),
          );
        }
        return;
      }

      case "HeaderMark":
        return; // handled by the enclosing heading

      case "ATXHeading1":
      case "ATXHeading2":
      case "ATXHeading3":
      case "ATXHeading4":
      case "ATXHeading5":
      case "ATXHeading6": {
        const mark = node.firstChild;
        if (mark && mark.name === "HeaderMark") {
          const textFrom = Math.min(mark.to + 1, node.to); // "# " hidden too
          ranges.push(hide().range(mark.from, textFrom));
          if (textFrom < node.to) {
            ranges.push(
              Decoration.mark({ class: `cm-md-h${node.name.slice(-1)}` }).range(
                textFrom,
                node.to,
              ),
            );
          }
        }
        break; // inline emphasis inside a heading still renders
      }

      case "StrongEmphasis":
      case "Emphasis":
      case "Strikethrough": {
        const inner = hideMarkChildren(node, EMPHASIS_MARKS, ranges);
        if (inner && inner[0] < inner[1]) {
          const cls =
            node.name === "StrongEmphasis"
              ? "cm-md-strong"
              : node.name === "Emphasis"
                ? "cm-md-em"
                : "cm-md-strike";
          ranges.push(Decoration.mark({ class: cls }).range(inner[0], inner[1]));
        }
        break; // ***both*** nests StrongEmphasis inside Emphasis
      }

      case "QuoteMark": {
        // "> " is hidden; the persistent left border marks the quote. Quote
        // Marks sit both directly under the Blockquote and inside its
        // paragraphs, so every one needs hiding.
        const line = doc.lineAt(node.from);
        const end = doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
        ranges.push(hide().range(node.from, Math.min(end, line.to)));
        return;
      }

      case "ListItem": {
        const mark = node.firstChild;
        if (mark && mark.name === "ListMark") {
          if (/\d/.test(doc.sliceString(mark.from, mark.to))) {
            ranges.push(
              Decoration.mark({ class: "cm-md-ordered" }).range(
                mark.from,
                mark.to,
              ),
            );
          } else {
            ranges.push(
              Decoration.replace({ widget: new BulletWidget() }).range(
                mark.from,
                mark.to,
              ),
            );
          }
        }
        break; // descend into the item's content
      }

      case "Link":
      case "Image": {
        // [label](url) / ![label](url): hide the syntax, style the label.
        const marks: SyntaxNode[] = [];
        let url: SyntaxNode | null = null;
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.name === "LinkMark") marks.push(child);
          else if (child.name === "URL") url = child;
        }
        const open = marks[0];
        const close = marks[1];
        if (open && close && close !== open) {
          for (const mark of marks) {
            ranges.push(hide().range(mark.from, mark.to));
          }
          if (url) ranges.push(hide().range(url.from, url.to));
          if (open.to < close.from) {
            ranges.push(
              Decoration.mark({ class: "cm-md-link" }).range(
                open.to,
                close.from,
              ),
            );
          }
        }
        return;
      }

      default:
        break;
    }

    for (let child = node.firstChild; child; child = child.nextSibling) {
      visit(child);
    }
  };

  visit(tree.topNode);
  return ranges;
}

function buildDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const active = new Set<number>();
  if (view.hasFocus) {
    for (const range of state.selection.ranges) {
      const first = state.doc.lineAt(range.from).number;
      const last = state.doc.lineAt(range.to).number;
      for (let n = first; n <= last; n += 1) active.add(n);
    }
  }
  const tree =
    ensureSyntaxTree(state, state.doc.length) ?? syntaxTree(state);
  const codeSpans = collectCodeRanges(tree);
  const { ranges, spans: wikilinks } = regexDecorations(
    state,
    active,
    codeSpans,
  );
  const treeRanges = treeDecorations(state, active, wikilinks, tree);
  return Decoration.set([...treeRanges, ...ranges], true);
}

class LivePreviewPlugin {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = buildDecorations(view);
  }
  update(update: ViewUpdate): void {
    if (
      update.docChanged ||
      update.selectionSet ||
      update.focusChanged ||
      update.viewportChanged
    ) {
      this.decorations = buildDecorations(update.view);
    }
  }
}

// ---------------------------------------------------------------------------
// Tables — block widgets, so they cannot come from the plugin above.

type CellAlign = "left" | "center" | "right" | null;

/** A rendered GFM table: one real <table>, shown for whole blocks at once. */
class TableWidget extends WidgetType {
  constructor(
    private readonly header: string[],
    private readonly rows: string[][],
    private readonly aligns: CellAlign[],
  ) {
    super();
  }

  override eq(other: TableWidget): boolean {
    return (
      this.header.length === other.header.length &&
      this.aligns.length === other.aligns.length &&
      this.header.every((cell, i) => cell === other.header[i]) &&
      this.aligns.every((align, i) => align === other.aligns[i]) &&
      this.rows.length === other.rows.length &&
      this.rows.every(
        (row, i) =>
          row.length === other.rows[i].length &&
          row.every((cell, j) => cell === other.rows[i][j]),
      )
    );
  }

  override toDOM(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-table";
    const table = document.createElement("table");
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    this.header.forEach((text, i) => {
      const th = document.createElement("th");
      th.textContent = text;
      if (this.aligns[i]) th.style.textAlign = this.aligns[i] as string;
      headRow.appendChild(th);
    });
    head.appendChild(headRow);
    table.appendChild(head);
    if (this.rows.length > 0) {
      const body = document.createElement("tbody");
      for (const row of this.rows) {
        const tr = document.createElement("tr");
        // Pad to the header's width — GFM renders short rows with empty cells.
        for (let i = 0; i < this.header.length; i += 1) {
          const td = document.createElement("td");
          td.textContent = row[i] ?? "";
          if (this.aligns[i]) td.style.textAlign = this.aligns[i] as string;
          tr.appendChild(td);
        }
        body.appendChild(tr);
      }
      table.appendChild(body);
    }
    wrap.appendChild(table);
    return wrap;
  }
}

/** `:---` / `---:` / `:---:` / `---` → the column's alignment. */
function alignmentOf(cellText: string): CellAlign {
  const trimmed = cellText.trim();
  if (!/^:?-{3,}:?$/.test(trimmed)) return null;
  const left = trimmed.startsWith(":");
  const right = trimmed.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

/** One cell of a table row: its text and where a click into it lands. */
interface RowCell {
  text: string;
  /** Offset (within the line) of the first non-blank character. */
  start: number;
}

/**
 * Split a row line into its cells on unescaped pipes — the way GFM counts
 * columns, so empty cells (`| |`) exist here even though the Lezer grammar
 * emits no TableCell node for them. Blank outer segments are the row's
 * leading/trailing pipe, not cells.
 */
function rowCells(line: string): RowCell[] {
  const pipes: number[] = [];
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === "|") {
      pipes.push(i);
    }
  }
  if (pipes.length === 0) return [];
  const segments: Array<[number, number]> = [[0, pipes[0]]];
  for (let i = 0; i + 1 < pipes.length; i += 1) {
    segments.push([pipes[i] + 1, pipes[i + 1]]);
  }
  segments.push([pipes[pipes.length - 1] + 1, line.length]);
  const isBlank = (span: [number, number]) =>
    line.slice(span[0], span[1]).trim() === "";
  let first = 0;
  let last = segments.length;
  if (last > 1 && isBlank(segments[0])) first = 1;
  if (last - 1 > first && isBlank(segments[last - 1])) last -= 1;
  const cells: RowCell[] = [];
  for (let i = first; i < last; i += 1) {
    const [from, to] = segments[i];
    const text = line.slice(from, to).trim();
    const offset = line.slice(from, to).search(/\S/);
    cells.push({ text, start: offset === -1 ? from : from + offset });
  }
  return cells;
}

interface ParsedTable {
  header: string[];
  rows: string[][];
  aligns: CellAlign[];
  /** Caret positions per row (header first), per cell — for click-to-edit. */
  cellRows: number[][];
}

/** Header cells, body rows, alignments and caret positions of a Table node. */
function parseTable(state: EditorState, node: SyntaxNode): ParsedTable | null {
  let headerNode: SyntaxNode | null = null;
  let delimiterNode: SyntaxNode | null = null;
  const rowNodes: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "TableHeader") headerNode = child;
    else if (child.name === "TableDelimiter") delimiterNode = child;
    else if (child.name === "TableRow") rowNodes.push(child);
  }
  if (!headerNode || !delimiterNode) return null;
  const headerLine = state.doc.lineAt(headerNode.from);
  const delimiterLine = state.doc.lineAt(delimiterNode.from);
  const header = rowCells(headerLine.text);
  if (header.length === 0) return null;
  const aligns = rowCells(delimiterLine.text).map((cell) =>
    alignmentOf(cell.text),
  );
  const rows: string[][] = [];
  const cellRows: number[][] = [header.map((cell) => headerLine.from + cell.start)];
  for (const rowNode of rowNodes) {
    const line = state.doc.lineAt(rowNode.from);
    const cells = rowCells(line.text);
    rows.push(cells.map((cell) => cell.text));
    cellRows.push(cells.map((cell) => line.from + cell.start));
  }
  return {
    header: header.map((cell) => cell.text),
    rows,
    aligns,
    cellRows,
  };
}

/**
 * One block-widget decoration per Table the selection is outside of.
 * Built in the StateField below — the view plugin may not provide block
 * decorations.
 */
function buildTableDecorations(state: EditorState): DecorationSet {
  const active = new Set<number>();
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    for (let n = first; n <= last; n += 1) active.add(n);
  }
  const tree = ensureSyntaxTree(state, state.doc.length) ?? syntaxTree(state);
  const ranges: Range<Decoration>[] = [];
  const visit = (node: SyntaxNode): void => {
    if (node.name === "Table") {
      const firstLine = state.doc.lineAt(node.from);
      const lastLine = state.doc.lineAt(Math.max(node.from, node.to - 1));
      let isActive = false;
      for (let n = firstLine.number; n <= lastLine.number; n += 1) {
        if (active.has(n)) {
          isActive = true;
          break;
        }
      }
      if (!isActive) {
        const parsed = parseTable(state, node);
        if (parsed) {
          // A block replace spans from the start of its first line to the
          // start of the line after it (or the end of the document).
          const end =
            lastLine.to >= state.doc.length
              ? state.doc.length
              : lastLine.to + 1;
          ranges.push(
            Decoration.replace({
              block: true,
              widget: new TableWidget(parsed.header, parsed.rows, parsed.aligns),
            }).range(firstLine.from, end),
          );
        }
      }
      return; // the widget replaces the whole block (or the cursor is in it)
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
      visit(child);
    }
  };
  visit(tree.topNode);
  return Decoration.set(ranges, true);
}

const tableField = StateField.define<DecorationSet>({
  create: buildTableDecorations,
  update(value, tr) {
    if (!tr.docChanged && !tr.selection) return value;
    return buildTableDecorations(tr.state);
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * Caret positions for the rendered table around `tablePos`: one array
 * per row (header first), one entry per cell — the DOM order of the
 * rendered <th>/<td> elements. `tablePos` is wherever posAtCoords maps a
 * click inside the widget — the block's start or end boundary — so the
 * table is matched by distance, not by exact tree resolution.
 */
export function tableCellRows(state: EditorState, tablePos: number): number[][] {
  const tree = ensureSyntaxTree(state, state.doc.length) ?? syntaxTree(state);
  let target: SyntaxNode | null = null;
  let best = Infinity;
  tree.iterate({
    from: 0,
    to: state.doc.length,
    enter: (node) => {
      if (node.name !== "Table") return true;
      const distance =
        tablePos < node.from
          ? node.from - tablePos
          : tablePos > node.to
            ? tablePos - node.to
            : 0;
      if (distance < best) {
        best = distance;
        target = node.node;
      }
      return false; // do not descend into tables
    },
  });
  if (!target || best > 1) return [];
  return parseTable(state, target)?.cellRows ?? [];
}

/** Add to the editor's extensions to render markdown as you type. */
export function livePreview(): Extension[] {
  return [
    ViewPlugin.fromClass(LivePreviewPlugin, {
      decorations: (plugin) => plugin.decorations,
    }),
    // Table widgets are block decorations, which the plugin may not
    // provide — they come from this state field instead.
    tableField,
  ];
}
