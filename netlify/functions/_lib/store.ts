/**
 * Storage for the stopgap backend: one row per Markdown note.
 *
 * The Neon Postgres table (deploy/neon/schema.sql) stores the *full* Markdown
 * text — frontmatter included — exactly as the Python backend would write it
 * to disk. Markdown stays the source of truth; the export in docs/STOPGAP.md
 * turns the table back into a folder of .md files at any time.
 *
 * `user_id` is the single-user constant "solo" today. When Netlify Identity
 * lands (docs/STOPGAP.md, "Adding accounts later"), rows keep their shape and
 * the Identity user id simply replaces the constant — no migration.
 */
import { neon } from "@neondatabase/serverless";
import { ApiFail } from "./http.ts";

export const SOLO_USER = "solo";
export const SYSTEM_PREFIX = "System/";

export interface NoteRow {
  path: string;
  content: string;
}

export class NoteExistsError extends Error {}

export interface Store {
  /** All non-System notes, ordered by path (mirrors the Python rglob walk). */
  list(): Promise<NoteRow[]>;
  get(path: string): Promise<NoteRow | null>;
  /** Insert; throws NoteExistsError when the path is taken. */
  insert(path: string, content: string): Promise<void>;
  /** Overwrite content (existence is checked by the caller, as in Python). */
  put(path: string, content: string): Promise<void>;
  /** Move a note; the caller checks both paths first. */
  rename(oldPath: string, newPath: string): Promise<void>;
}

class NeonStore implements Store {
  private sql: ReturnType<typeof neon>;

  constructor(url: string) {
    this.sql = neon(url);
  }

  async list(): Promise<NoteRow[]> {
    const rows = await this.sql`
      select path, content from notes
      where user_id = ${SOLO_USER} and path not like ${SYSTEM_PREFIX + "%"}
      order by path
    `;
    return rows as NoteRow[];
  }

  async get(path: string): Promise<NoteRow | null> {
    const rows = (await this.sql`
      select path, content from notes
      where user_id = ${SOLO_USER} and path = ${path}
      limit 1
    `) as NoteRow[];
    return rows[0] ?? null;
  }

  async insert(path: string, content: string): Promise<void> {
    const rows = await this.sql`
      insert into notes (user_id, path, content)
      values (${SOLO_USER}, ${path}, ${content})
      on conflict (user_id, path) do nothing
      returning path
    `;
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new NoteExistsError(path);
    }
  }

  async put(path: string, content: string): Promise<void> {
    await this.sql`
      update notes set content = ${content}, updated = now()
      where user_id = ${SOLO_USER} and path = ${path}
    `;
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await this.sql`
      update notes set path = ${newPath}, updated = now()
      where user_id = ${SOLO_USER} and path = ${oldPath}
    `;
  }
}

let singleton: Store | null = null;

/** The production store, lazily built. Throws 503 when DATABASE_URL is unset. */
export function requireStore(): Store {
  if (!singleton) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new ApiFail(
        503,
        "DATABASE_URL is not configured — connect a Neon Postgres database to this Netlify site (docs/STOPGAP.md)",
      );
    }
    singleton = new NeonStore(url);
  }
  return singleton;
}
