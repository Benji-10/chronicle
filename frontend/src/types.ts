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

export interface Backlink {
  path: string;
  title: string;
  contexts: string[];
}

export interface NoteDetail {
  path: string;
  content: string;
  meta: Record<string, unknown>;
  title: string;
  backlinks: Backlink[];
}

export interface SearchHit {
  path: string;
  title: string;
  snippet: string;
}

export interface TreeNode {
  name: string;
  path: string;
  children: Record<string, TreeNode>;
  notes: NoteInfo[];
}

export interface OutgoingLink {
  path: string;
  title: string;
}

export interface RelatedNote {
  path: string;
  title: string;
  shared: number;
}

export interface RelatedResult {
  outgoing: OutgoingLink[];
  related: RelatedNote[];
}

export interface BrokenLink {
  source: string;
  target: string;
}

export interface ArchiveStats {
  notes: number;
  by_type: Record<string, number>;
  daily_count: number;
  first_day: string | null;
  last_day: string | null;
  current_streak: number;
  longest_streak: number;
  words: number;
  top_linked: { target: string; path: string; title: string; count: number }[];
  mentions: Record<string, number>;
}
