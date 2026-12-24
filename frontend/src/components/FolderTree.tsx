import type React from "react";
import { useState } from "react";
import type { TreeNode } from "../types";

/** Where a context menu should anchor (viewport coordinates). */
export interface MenuAnchor {
  x: number;
  y: number;
}

interface FolderTreeProps {
  node: TreeNode;
  selectedPath?: string;
  onSelect: (path: string) => void;
  /** Note actions (right-click or "⋯"): open / rename / duplicate / delete. */
  onNoteContext?: (path: string, at: MenuAnchor) => void;
  /** Folder actions: new note inside the folder. */
  onFolderContext?: (folderPath: string, at: MenuAnchor) => void;
}

/**
 * Collapsible archive folder tree (spec §5.5: Explore browsing). Notes and
 * folders open an actions menu on right-click — and on their "⋯" button,
 * the same menu for touch, where there is no right-click.
 */
export default function FolderTree({
  node,
  selectedPath,
  onSelect,
  onNoteContext,
  onFolderContext,
}: FolderTreeProps) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const childNames = Object.keys(node.children);
  return (
    <ul className="tree">
      {childNames.map((name) => {
        const child = node.children[name];
        const isOpen = open[name] ?? true;
        return (
          <li key={name}>
            <span className="tree-row">
              <button
                type="button"
                className="folder"
                onClick={() =>
                  setOpen((current) => ({ ...current, [name]: !isOpen }))
                }
                onContextMenu={
                  onFolderContext
                    ? (event: React.MouseEvent) => {
                        event.preventDefault();
                        onFolderContext(child.path, {
                          x: event.clientX,
                          y: event.clientY,
                        });
                      }
                    : undefined
                }
              >
                <span className="chevron">{isOpen ? "▾" : "▸"}</span> {name}
              </button>
              {onFolderContext && (
                <button
                  type="button"
                  className="kebab"
                  aria-label={`Actions for ${name}`}
                  onClick={(event) =>
                    onFolderContext(child.path, {
                      x: event.currentTarget.getBoundingClientRect().left,
                      y: event.currentTarget.getBoundingClientRect().bottom + 4,
                    })
                  }
                >
                  ⋯
                </button>
              )}
            </span>
            {isOpen && (
              // The recursion renders the child's folders AND its notes;
              // listing child.notes here as well showed every note twice.
              <FolderTree
                node={child}
                selectedPath={selectedPath}
                onSelect={onSelect}
                onNoteContext={onNoteContext}
                onFolderContext={onFolderContext}
              />
            )}
          </li>
        );
      })}
      {node.notes.map((note) => (
        <li key={note.path}>
          <span className="tree-row">
            <button
              type="button"
              className={note.path === selectedPath ? "note selected" : "note"}
              onClick={() => onSelect(note.path)}
              onContextMenu={
                onNoteContext
                  ? (event: React.MouseEvent) => {
                      event.preventDefault();
                      onNoteContext(note.path, {
                        x: event.clientX,
                        y: event.clientY,
                      });
                    }
                  : undefined
              }
            >
              {note.title}
            </button>
            {onNoteContext && (
              <button
                type="button"
                className="kebab"
                aria-label={`Actions for ${note.title}`}
                onClick={(event) =>
                  onNoteContext(note.path, {
                    x: event.currentTarget.getBoundingClientRect().left,
                    y: event.currentTarget.getBoundingClientRect().bottom + 4,
                  })
                }
              >
                ⋯
              </button>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}
