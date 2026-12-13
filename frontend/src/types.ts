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
