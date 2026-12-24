import { useEffect, useRef } from "react";

/** One entry in a {@link ContextMenu}. */
export interface MenuItem {
  label: string;
  onClick: () => void;
  /** Destructive actions (delete) render in the danger colour. */
  danger?: boolean;
}

interface ContextMenuProps {
  /** Viewport coordinates to anchor the menu at. */
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
}

/**
 * A small floating menu — the note actions behind the Explore tree's
 * right-click (and its "⋯" button, for touch). Closes on outside click,
 * Escape and scroll, like a native context menu.
 */
export default function ContextMenu({ x, y, items, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const scroll = () => onClose();
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("wheel", scroll, { passive: true });
    window.addEventListener("resize", scroll);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("wheel", scroll);
      window.removeEventListener("resize", scroll);
    };
  }, [onClose]);

  // Keep the menu inside the viewport (small screens, low anchors).
  const left = Math.min(x, Math.max(4, window.innerWidth - 190));
  const top = Math.min(y, Math.max(4, window.innerHeight - items.length * 34 - 16));

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left, top }}
      role="menu"
    >
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className={item.danger ? "context-item danger" : "context-item"}
          onClick={() => {
            onClose();
            item.onClick();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
