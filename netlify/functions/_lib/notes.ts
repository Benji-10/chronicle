/**
 * Note semantics for the stopgap backend — a TypeScript port of the relevant
 * parts of backend/chronicle/archive.py. Response shapes, timestamps, error
 * messages and status codes match the Python backend so the frontend (and its
 * tests) cannot tell the difference.
 *
 * Frontmatter support is the flat subset Chronicle itself writes
 * (`key: value` lines, block lists, `_patch_updated`'s single managed line);
 * the raw Markdown is always stored verbatim, so exotic YAML degrades only in
 * the *derived* metadata (title/tags display), never in stored content.
 */
import { NoteExistsError, type Store } from "./store.ts";

const FRONTMATTER_RE = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n?/;
export const WIKILINK_RE = /\[\[([^\[\]|]+?)(?:\|([^\[\]]+?))?\]\]/g;

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export type Meta = Record<string, string | string[]>;

/** Local-time-free ISO timestamp with seconds precision, like Python's
 * datetime.now().isoformat(timespec="seconds") on a UTC host. */
export function nowIso(): string {
  return new Date().toISOString().slice(0, 19);
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Path safety (mirrors archive.safe_join: refuse anything that escapes)

export function safeRelPath(raw: string): string {
  const rel = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (rel === "" || rel === ".") {
    throw new MdError(400, `path escapes the archive: ${JSON.stringify(raw)}`);
  }
  for (const segment of rel.split("/")) {
    if (segment === "..") {
      throw new MdError(400, `path escapes the archive: ${JSON.stringify(raw)}`);
    }
  }
  return rel;
}

export function requireMd(rel: string): string {
  if (!rel.toLowerCase().endsWith(".md")) {
    throw new MdError(400, "only .md notes are supported");
  }
  return rel;
}

/** Small typed failures the router maps to HTTP errors. */
export class MdError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Frontmatter

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1);
  }
  return value;
}

function parseBlock(block: string): Meta {
  const meta: Meta = {};
  const lines = block.split("\n");
  let i = 0;
  while (i < lines.length) {
    const match = /^([A-Za-z0-9_.-]+):(?:[ \t]*(.*))?$/.exec(lines[i]);
    if (!match) {
      i += 1;
      continue;
    }
    const key = match[1];
    const value = (match[2] ?? "").trim();
    if (value === "") {
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length && /^-(?:[ \t]|$)/.test(lines[j])) {
        items.push(lines[j].replace(/^-[ \t]*/, "").trim());
        j += 1;
      }
      if (items.length > 0) {
        meta[key] = items.map(unquote);
        i = j;
      } else {
        meta[key] = "";
        i += 1;
      }
      continue;
    }
    meta[key] = unquote(value);
    i += 1;
  }
  return meta;
}

export function parseNote(text: string): { meta: Meta; body: string } {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta = parseBlock(match[1]);
  return { meta, body: text.slice(match[0].length) };
}

function yamlScalar(value: string): string {
  if (
    value === "" ||
    /^[ \t]/.test(value) ||
    /[ \t]$/.test(value) ||
    /[:#]/.test(value) ||
    /^[-?]/.test(value) ||
    value.includes("'")
  ) {
    return `'${value.replace(/'/g, "''")}'`;
  }
  return value;
}

/** Serialise flat metadata the way Chronicle's create_note composes it.
 * Lists become comma-separated scalars — the same form _as_list reads back. */
export function dumpNote(
  entries: Array<[string, string | string[]]>,
  body: string,
): string {
  const lines = entries.map(([key, value]) =>
    Array.isArray(value)
      ? `${key}: ${yamlScalar(value.join(", "))}`
      : `${key}: ${yamlScalar(value)}`,
  );
  return `---\n${lines.join("\n")}\n---\n\n${body}`;
}

/** Set the managed `updated:` line, byte-preserving like archive._patch_updated. */
export function patchUpdated(content: string, now: string): string {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) {
    return `---\nupdated: ${now}\n---\n\n${content}`;
  }
  const block = match[1];
  let newBlock: string;
  if (/^updated:/m.test(block)) {
    newBlock = block.replace(/^updated:.*$/m, `updated: ${now}`);
  } else {
    newBlock = block.replace(/[ \t\n]+$/, "") + `\nupdated: ${now}`;
  }
  const blockStart = match.index + match[0].indexOf(block);
  const blockEnd = blockStart + block.length;
  return content.slice(0, blockStart) + newBlock + content.slice(blockEnd);
}

// ---------------------------------------------------------------------------
// Derived metadata (mirrors archive.list_notes / note_title / default_type)

export function asList(value: string | string[] | undefined): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map((item) => String(item));
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

export function noteTitle(rel: string, meta: Meta, body: string): string {
  const heading = /^#\s+(.+?)\s*$/m.exec(body);
  if (heading) return heading[1];
  const aliases = asList(meta.aliases);
  if (aliases.length > 0) return aliases[0];
  return stem(rel);
}

export function stem(rel: string): string {
  const name = rel.split("/").pop() ?? rel;
  return name.replace(/\.md$/i, "");
}

export function defaultType(rel: string): string {
  const first = rel.split("/")[0];
  return first ? first.toLowerCase() : "note";
}

export interface NoteInfo {
  path: string;
  title: string;
  type: string;
  date: string;
  created: string;
  updated: string;
  tags: string[];
  aliases: string[];
}

export function noteInfo(row: { path: string; content: string }): NoteInfo {
  const { meta, body } = parseNote(row.content);
  return {
    path: row.path,
    title: noteTitle(row.path, meta, body),
    type: String(meta.type || defaultType(row.path)),
    date: String(meta.date ?? ""),
    created: String(meta.created ?? ""),
    updated: String(meta.updated ?? ""),
    tags: asList(meta.tags),
    aliases: asList(meta.aliases),
  };
}

export async function listNotes(store: Store): Promise<NoteInfo[]> {
  return (await store.list()).map(noteInfo);
}

export interface TreeNode {
  name: string;
  path: string;
  children: Record<string, TreeNode>;
  notes: NoteInfo[];
}

export function folderTree(rows: Array<{ path: string; content: string }>): TreeNode {
  const root: TreeNode = { name: "", path: "", children: {}, notes: [] };
  for (const info of rows.map(noteInfo)) {
    let node = root;
    const parts = info.path.split("/");
    let prefix = "";
    for (const part of parts.slice(0, -1)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      node.children[part] ??= { name: part, path: prefix, children: {}, notes: [] };
      node = node.children[part];
    }
    node.notes.push(info);
  }
  return root;
}

// ---------------------------------------------------------------------------
// Daily notes (spec §4.2) — same paths, titles and template as archive.py

export function dailyRelPath(dayIso: string): string {
  const [year, month] = dayIso.split("-");
  return `Daily/${year}/${month}/${dayIso}.md`;
}

export function dailyTitle(dayIso: string): string {
  const date = new Date(`${dayIso}T00:00:00Z`);
  return `${WEEKDAYS[date.getUTCDay()]}, ${date.getUTCDate()} ${
    MONTHS[date.getUTCMonth()]
  } ${date.getUTCFullYear()}`;
}

export async function ensureDailyNote(store: Store, dayIso: string): Promise<string> {
  const rel = dailyRelPath(dayIso);
  const existing = await store.get(rel);
  if (existing) return rel;
  const now = nowIso();
  const compact = dayIso.replace(/-/g, "");
  const content =
    "---\n" +
    `id: ${compact}\n` +
    "type: daily\n" +
    `date: ${dayIso}\n` +
    `created: ${now}\n` +
    "---\n\n" +
    `# ${dailyTitle(dayIso)}\n\n`;
  try {
    await store.insert(rel, content);
  } catch (error) {
    // Two devices requesting the same new daily note: first writer wins —
    // any other error (database down) must still propagate.
    if (!(error instanceof NoteExistsError)) throw error;
  }
  return rel;
}

// ---------------------------------------------------------------------------
// Read / write / create / quick capture — error messages and codes as in main.py

export interface Backlink {
  path: string;
  title: string;
  contexts: string[];
}

export async function readNoteDetail(
  store: Store,
  rel: string,
  backlinks: Backlink[],
): Promise<{
  path: string;
  content: string;
  meta: Meta;
  title: string;
  backlinks: Backlink[];
}> {
  const row = await store.get(requireMd(rel));
  if (!row) throw new MdError(404, `note not found: ${rel}`);
  const { meta, body } = parseNote(row.content);
  return {
    path: rel,
    content: row.content,
    meta,
    title: noteTitle(rel, meta, body),
    backlinks,
  };
}

export async function writeNote(
  store: Store,
  rel: string,
  content: string,
  expectedUpdated: string | null,
): Promise<{ path: string; updated: string }> {
  requireMd(rel);
  const row = await store.get(rel);
  if (!row) throw new MdError(404, `note not found: ${rel}`);
  if (expectedUpdated !== null && expectedUpdated !== undefined) {
    const { meta } = parseNote(row.content);
    if (String(meta.updated ?? "") !== expectedUpdated) {
      throw new MdError(
        409,
        `note was changed elsewhere while you were editing: ${rel}`,
      );
    }
  }
  const now = nowIso();
  await store.put(rel, patchUpdated(content, now));
  return { path: rel, updated: now };
}

export async function createNote(
  store: Store,
  rel: string,
  content: string,
  meta: Record<string, unknown> | null,
): Promise<{ path: string; id: string }> {
  requireMd(rel);
  const now = nowIso();
  const noteId =
    stem(rel)
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || now.replace(/[-:T]/g, "").slice(0, 14);
  const entries = new Map<string, string | string[]>([
    ["id", noteId],
    ["type", defaultType(rel)],
    ["created", now],
    ["updated", now],
  ]);
  // Caller values win over the defaults, exactly like dict.update in Python.
  for (const [key, value] of Object.entries(meta ?? {})) {
    entries.set(
      key,
      Array.isArray(value) ? value.map((item) => String(item)) : String(value),
    );
  }
  const body = content.endsWith("\n") || content === "" ? content : `${content}\n`;
  try {
    await store.insert(rel, dumpNote([...entries], body));
  } catch (error) {
    if (error instanceof NoteExistsError) {
      throw new MdError(409, `note already exists: ${rel}`);
    }
    throw error;
  }
  return { path: rel, id: noteId };
}

const HHMM_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

export async function quickCapture(
  store: Store,
  body: {
    text: string;
    destination: string | null;
    client_date: string | null;
    client_time: string | null;
  },
): Promise<{ path: string; appended: string }> {
  const entryText = body.text.trim();
  if (!entryText) {
    throw new MdError(400, "quick capture text is empty");
  }
  const now = new Date();
  const day =
    body.client_date && /^\d{4}-\d{2}-\d{2}$/.test(body.client_date)
      ? body.client_date
      : now.toISOString().slice(0, 10);
  const stamp =
    body.client_time && HHMM_RE.test(body.client_time.trim())
      ? body.client_time.trim()
      : now.toISOString().slice(11, 16);
  let rel: string;
  let row: { path: string; content: string } | null;
  if (body.destination) {
    const destination = safeRelPath(body.destination);
    row = await store.get(destination);
    if (!row) {
      throw new MdError(404, `destination note not found: ${destination}`);
    }
    rel = destination;
  } else {
    rel = await ensureDailyNote(store, day);
    row = await store.get(rel);
    if (!row) {
      throw new MdError(404, `note not found: ${rel}`);
    }
  }
  const existing = row.content.endsWith("\n") || row.content === ""
    ? row.content
    : `${row.content}\n`;
  const appended = `${existing}\n- ${stamp} — ${entryText}\n`;
  await store.put(rel, patchUpdated(appended, nowIso()));
  return { path: rel, appended: entryText };
}
