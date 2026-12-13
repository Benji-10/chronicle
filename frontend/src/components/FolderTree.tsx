import { useState } from "react";
import type { TreeNode } from "../types";

interface FolderTreeProps {
  node: TreeNode;
  selectedPath?: string;
  onSelect: (path: string) => void;
}

/** Collapsible archive folder tree (spec §5.5: Explore browsing). */
export default function FolderTree({
  node,
  selectedPath,
  onSelect,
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
            <button
              type="button"
              className="folder"
              onClick={() =>
                setOpen((current) => ({ ...current, [name]: !isOpen }))
              }
            >
              <span className="chevron">{isOpen ? "▾" : "▸"}</span> {name}
            </button>
            {isOpen && (
              <>
                <FolderTree
                  node={child}
                  selectedPath={selectedPath}
                  onSelect={onSelect}
                />
                <ul>
                  {child.notes.map((note) => (
                    <li key={note.path}>
                      <button
                        type="button"
                        className={
                          note.path === selectedPath
                            ? "note selected"
                            : "note"
                        }
                        onClick={() => onSelect(note.path)}
                      >
                        {note.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </li>
        );
      })}
      {node.notes.map((note) => (
        <li key={note.path}>
          <button
            type="button"
            className={note.path === selectedPath ? "note selected" : "note"}
            onClick={() => onSelect(note.path)}
          >
            {note.title}
          </button>
        </li>
      ))}
    </ul>
  );
}
