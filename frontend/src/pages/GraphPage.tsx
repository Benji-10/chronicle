import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import type { GraphData } from "../types";

/** Canvas node: note + physics state. */
interface NodeDatum {
  path: string;
  title: string;
  type: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  degree: number;
  radius: number;
  color: string;
}

interface EdgeDatum {
  a: NodeDatum;
  b: NodeDatum;
}

/** Same accent family as the app's links, but independent of CSS vars. */
const TYPE_PALETTE = [
  "#2b7fd9", "#c93a63", "#2e9e6b", "#b58a1f", "#7c5cff",
  "#0e9aa7", "#d95f2b", "#8a5a2b", "#5f7c2b", "#946b9e",
  "#4a6a8a", "#a0526b",
];

const EDGE_BASE = { light: "rgba(60, 60, 67, 0.16)", dark: "rgba(235, 235, 245, 0.14)" };
const LABEL_BASE = { light: "rgba(60, 60, 67, 0.9)", dark: "rgba(235, 235, 245, 0.9)" };
const EDGE_HIGHLIGHT = { light: "rgba(43, 127, 217, 0.85)", dark: "rgba(126, 173, 235, 0.85)" };
const RING = { light: "#ffffff", dark: "#1c1c22" };

/** Assign each present type a stable palette colour (alphabetical order). */
function typeColors(types: string[]): Map<string, string> {
  const sorted = [...new Set(types)].sort();
  return new Map(
    sorted.map((type, index) => [type, TYPE_PALETTE[index % TYPE_PALETTE.length]]),
  );
}

/** Interface for the imperative zoom controls exposed by the canvas effect. */
interface ZoomApi {
  by: (factor: number) => void;
  reset: () => void;
  reheat: () => void;
}

/**
 * The graph view (spec §4.5): every note a node, every resolved wikilink an
 * edge, drawn on a canvas with a small force-directed layout — no graph
 * library, just repulsion + link springs + centre gravity, damped and
 * cooled like d3's classic simulation. Pan by dragging the background,
 * zoom with the wheel or the +/− buttons, drag nodes to rearrange, hover to
 * spotlight a note's neighbourhood, click (or tap) a note to open it.
 */
export default function GraphPage({ theme }: { theme: "light" | "dark" }) {
  const [data, setData] = useState<GraphData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hideOrphans, setHideOrphans] = useState(false);
  const navigate = useNavigate();

  // Interaction state that must not restart the simulation when it changes.
  const queryRef = useRef(query);
  queryRef.current = query;
  const orphanRef = useRef(hideOrphans);
  orphanRef.current = hideOrphans;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const nodeStateRef = useRef<{ nodes: NodeDatum[]; edges: EdgeDatum[] } | null>(
    null,
  );
  const zoomApiRef = useRef<ZoomApi | null>(null);

  useEffect(() => {
    api
      .graph()
      .then(setData)
      .catch((err: Error) => setError(err.message));
  }, []);

  const legend = useMemo(() => {
    if (!data) return [];
    const counts = new Map<string, number>();
    for (const node of data.nodes) {
      counts.set(node.type, (counts.get(node.type) ?? 0) + 1);
    }
    const colors = typeColors(data.nodes.map((node) => node.type));
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([type, count]) => ({
        type,
        count,
        color: colors.get(type) ?? "#888888",
      }));
  }, [data]);

  const visibleCount = useMemo(() => {
    if (!data) return { nodes: 0, edges: 0 };
    const needle = query.trim().toLowerCase();
    const match = (path: string, title: string, type: string) =>
      !needle ||
      title.toLowerCase().includes(needle) ||
      path.toLowerCase().includes(needle) ||
      type.toLowerCase().includes(needle);
    const degree = new Map(data.nodes.map((node) => [node.path, 0]));
    for (const edge of data.edges) {
      degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
      degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    }
    const visible = new Set(
      data.nodes
        .filter(
          (node) =>
            match(node.path, node.title, node.type) &&
            (!hideOrphans || (degree.get(node.path) ?? 0) > 0),
        )
        .map((node) => node.path),
    );
    const edges = data.edges.filter(
      (edge) => visible.has(edge.source) && visible.has(edge.target),
    );
    return { nodes: visible.size, edges: edges.length };
  }, [data, query, hideOrphans]);

  useEffect(() => {
    if (!data) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // ---- Node state, keeping previous positions where possible ----
    const previous = nodeStateRef.current;
    const positions = new Map(
      previous
        ? previous.nodes.map((node) => [node.path, [node.x, node.y] as const])
        : [],
    );
    const degree = new Map<string, number>();
    for (const edge of data.edges) {
      degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
      degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    }
    const colors = typeColors(data.nodes.map((node) => node.type));
    const radius = 40 * Math.sqrt(data.nodes.length || 1);
    const nodes: NodeDatum[] = data.nodes.map((node, index) => {
      const [px, py] = positions.get(node.path) ?? [
        radius * Math.cos((2 * Math.PI * index) / data.nodes.length),
        radius * Math.sin((2 * Math.PI * index) / data.nodes.length),
      ];
      const links = degree.get(node.path) ?? 0;
      return {
        path: node.path,
        title: node.title,
        type: node.type,
        x: px,
        y: py,
        vx: 0,
        vy: 0,
        degree: links,
        radius: Math.min(4 + Math.sqrt(links) * 1.7, 15),
        color: colors.get(node.type) ?? "#888888",
      };
    });
    const index = new Map(nodes.map((node) => [node.path, node]));
    const edges: EdgeDatum[] = [];
    for (const edge of data.edges) {
      const a = index.get(edge.source);
      const b = index.get(edge.target);
      if (a && b && a !== b) edges.push({ a, b });
    }
    // Adjacency for hover spotlights (both directions).
    const neighbours = new Map<string, Set<string>>(
      nodes.map((node) => [node.path, new Set<string>()]),
    );
    for (const { a, b } of edges) {
      neighbours.get(a.path)?.add(b.path);
      neighbours.get(b.path)?.add(a.path);
    }
    nodeStateRef.current = { nodes, edges };

    // ---- Simulation + interaction state ----
    const view = { zoom: 1, panX: 0, panY: 0 };
    const sim = {
      alpha: 1,
      hover: -1,
      mode: "" as "" | "pan" | "node",
      dragNode: null as NodeDatum | null,
      moved: 0,
      width: 1,
      height: 1,
    };
    let frame = 0;
    let lastPointer: { x: number; y: number } | null = null;

    const toGraph = (sx: number, sy: number): [number, number] => [
      (sx - sim.width / 2 - view.panX) / view.zoom,
      (sy - sim.height / 2 - view.panY) / view.zoom,
    ];

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(rect.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      sim.width = rect.width;
      sim.height = rect.height;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    const hitTest = (sx: number, sy: number): number => {
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const x = node.x * view.zoom + view.panX + sim.width / 2;
        const y = node.y * view.zoom + view.panY + sim.height / 2;
        const d = Math.hypot(x - sx, y - sy);
        if (d < node.radius * view.zoom + 6 && d < bestDist) {
          best = i;
          bestDist = d;
        }
      }
      return best;
    };

    const step = () => {
      const n = nodes.length;
      if (n < 2 || sim.alpha < 0.01) return;
      const pairCap = 220000;
      const stride = Math.max(1, Math.ceil((n * n) / pairCap));
      const alpha = sim.alpha;
      // Pairwise repulsion (Coulomb-ish), stabilised by the alpha cool-down.
      for (let i = 0; i < n; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < n; j += stride) {
          const b = nodes[j];
          let dx = a.x - b.x;
          let dy = a.y - b.y;
          let d2 = dx * dx + dy * dy;
          if (d2 < 1e-4) {
            dx = ((i % 7) - 3) * 0.5 || 0.3;
            dy = ((j % 5) - 2) * 0.5 || 0.25;
            d2 = dx * dx + dy * dy;
          }
          const force = Math.min((2400 * alpha) / d2, 26);
          const d = Math.sqrt(d2);
          const fx = (dx / d) * force;
          const fy = (dy / d) * force;
          a.vx += fx;
          a.vy += fy;
          b.vx -= fx;
          b.vy -= fy;
        }
      }
      // Link springs.
      for (const { a, b } of edges) {
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.max(Math.hypot(dx, dy), 1);
        const force = (d - 95) * 0.014 * alpha;
        const fx = (dx / d) * force;
        const fy = (dy / d) * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
      // Weak centring + damping; the dragged node is pinned to the pointer.
      for (const node of nodes) {
        node.vx = (node.vx - node.x * 0.003 * alpha) * 0.86;
        node.vy = (node.vy - node.y * 0.003 * alpha) * 0.86;
        if (node === sim.dragNode) {
          node.vx = 0;
          node.vy = 0;
        } else {
          node.x += node.vx;
          node.y += node.vy;
        }
      }
      sim.alpha *= 0.985;
    };

    const draw = () => {
      const t = themeRef.current;
      const needle = queryRef.current.trim().toLowerCase();
      const orphans = orphanRef.current;
      ctx.clearRect(0, 0, sim.width, sim.height);

      const matches = (node: NodeDatum) =>
        !needle ||
        node.title.toLowerCase().includes(needle) ||
        node.path.toLowerCase().includes(needle) ||
        node.type.toLowerCase().includes(needle);
      // The hover spotlight: hovered node + its neighbours stay bright.
      let spotlight: Set<string> | null = null;
      if (sim.hover >= 0) {
        const hovered = nodes[sim.hover];
        spotlight = new Set([hovered.path, ...(neighbours.get(hovered.path) ?? [])]);
      }

      // Edges: an edge shows when both ends are bright — i.e. inside the
      // spotlight, or (no hover) matching the filter.
      ctx.lineWidth = 1;
      for (const { a, b } of edges) {
        if (orphans && (a.degree === 0 || b.degree === 0)) continue;
        const both =
          spotlight !== null
            ? spotlight.has(a.path) && spotlight.has(b.path)
            : (!needle || (matches(a) && matches(b)));
        if (!both) continue;
        ctx.strokeStyle =
          spotlight !== null ? EDGE_HIGHLIGHT[t] : EDGE_BASE[t];
        ctx.beginPath();
        ctx.moveTo(
          a.x * view.zoom + view.panX + sim.width / 2,
          a.y * view.zoom + view.panY + sim.height / 2,
        );
        ctx.lineTo(
          b.x * view.zoom + view.panX + sim.width / 2,
          b.y * view.zoom + view.panY + sim.height / 2,
        );
        ctx.stroke();
      }

      // Nodes (labels once zoomed in, or for the hovered note).
      const showLabels = view.zoom >= 0.85;
      ctx.textAlign = "center";
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (orphans && node.degree === 0) continue;
        const x = node.x * view.zoom + view.panX + sim.width / 2;
        const y = node.y * view.zoom + view.panY + sim.height / 2;
        if (x < -40 || x > sim.width + 40 || y < -40 || y > sim.height + 40) {
          continue;
        }
        const bright =
          (spotlight === null || spotlight.has(node.path)) && matches(node);
        ctx.globalAlpha = bright ? 1 : 0.14;
        ctx.fillStyle = node.color;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(node.radius * view.zoom, 1.2), 0, Math.PI * 2);
        ctx.fill();
        if (i === sim.hover) {
          ctx.lineWidth = 2;
          ctx.strokeStyle = RING[t];
          ctx.stroke();
        }
        if (showLabels || i === sim.hover) {
          ctx.fillStyle = LABEL_BASE[t];
          ctx.font = "11px system-ui, sans-serif";
          const label =
            node.title.length > 24 ? `${node.title.slice(0, 23)}…` : node.title;
          ctx.fillText(label, x, y + node.radius * view.zoom + 12);
        }
      }
      ctx.globalAlpha = 1;
    };

    const loop = () => {
      step();
      draw();
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);

    const onPointerDown = (event: PointerEvent) => {
      canvas.setPointerCapture(event.pointerId);
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(event.clientX - rect.left, event.clientY - rect.top);
      sim.moved = 0;
      if (hit >= 0) {
        sim.mode = "node";
        sim.dragNode = nodes[hit];
      } else {
        sim.mode = "pan";
        canvas.style.cursor = "grabbing";
      }
      lastPointer = { x: event.clientX, y: event.clientY };
      sim.alpha = Math.max(sim.alpha, 0.3);
    };

    const onPointerMove = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const sx = event.clientX - rect.left;
      const sy = event.clientY - rect.top;
      if (sim.mode === "") {
        const hit = hitTest(sx, sy);
        sim.hover = hit;
        canvas.style.cursor = hit >= 0 ? "pointer" : "grab";
        return;
      }
      sim.moved +=
        Math.abs(event.clientX - (lastPointer?.x ?? event.clientX)) +
        Math.abs(event.clientY - (lastPointer?.y ?? event.clientY));
      if (sim.mode === "node" && sim.dragNode) {
        const [gx, gy] = toGraph(sx, sy);
        sim.dragNode.x = gx;
        sim.dragNode.y = gy;
        sim.alpha = Math.max(sim.alpha, 0.25);
      } else if (sim.mode === "pan" && lastPointer) {
        view.panX += event.clientX - lastPointer.x;
        view.panY += event.clientY - lastPointer.y;
      }
      lastPointer = { x: event.clientX, y: event.clientY };
    };

    const onPointerUp = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (sim.mode === "node" && sim.moved < 5) {
        const hit = hitTest(event.clientX - rect.left, event.clientY - rect.top);
        if (hit >= 0) {
          navigate(`/note?path=${encodeURIComponent(nodes[hit].path)}`);
        }
      }
      sim.mode = "";
      sim.dragNode = null;
      lastPointer = null;
      canvas.style.cursor = "grab";
    };

    const onPointerLeave = () => {
      sim.hover = -1;
      canvas.style.cursor = "grab";
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = event.clientX - rect.left;
      const sy = event.clientY - rect.top;
      const next = Math.min(
        Math.max(view.zoom * Math.exp(-event.deltaY * 0.0014), 0.15),
        5,
      );
      const [gx, gy] = toGraph(sx, sy);
      view.zoom = next;
      view.panX = sx - sim.width / 2 - gx * view.zoom;
      view.panY = sy - sim.height / 2 - gy * view.zoom;
    };

    zoomApiRef.current = {
      by(factor: number) {
        const [gx, gy] = toGraph(sim.width / 2, sim.height / 2);
        view.zoom = Math.min(Math.max(view.zoom * factor, 0.15), 5);
        view.panX = sim.width / 2 - gx * view.zoom;
        view.panY = sim.height / 2 - gy * view.zoom;
      },
      reset() {
        view.zoom = 1;
        view.panX = 0;
        view.panY = 0;
        sim.alpha = Math.max(sim.alpha, 0.3);
      },
      reheat() {
        sim.alpha = 1;
      },
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointerleave", onPointerLeave);
    canvas.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("wheel", onWheel);
      zoomApiRef.current = null;
    };
  }, [data, navigate]);

  if (error) {
    return <div className="pane error-text">{error}</div>;
  }
  if (!data) {
    return <div className="pane muted">Loading the graph…</div>;
  }

  return (
    <div className="graph-page">
      <div className="graph-toolbar">
        <input
          type="search"
          className="graph-search"
          placeholder="Filter notes…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Filter graph notes"
        />
        <label className="graph-orphans">
          <input
            type="checkbox"
            checked={hideOrphans}
            onChange={(event) => setHideOrphans(event.target.checked)}
          />{" "}
          Hide unlinked
        </label>
        <span className="graph-count muted">
          {visibleCount.nodes} notes · {visibleCount.edges} links
        </span>
        <button
          type="button"
          className="linkbtn"
          onClick={() => zoomApiRef.current?.reheat()}
        >
          Rearrange
        </button>
      </div>
      <div className="graph-wrap">
        <canvas ref={canvasRef} aria-label="Note graph" role="img" />
        <div className="graph-zoom">
          <button
            type="button"
            onClick={() => zoomApiRef.current?.by(1.3)}
            aria-label="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => zoomApiRef.current?.by(1 / 1.3)}
            aria-label="Zoom out"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => zoomApiRef.current?.reset()}
            aria-label="Reset view"
          >
            ⤢
          </button>
        </div>
      </div>
      <div className="graph-legend">
        {legend.map((entry) => (
          <span className="graph-legend-item" key={entry.type}>
            <span
              className="graph-dot"
              style={{ background: entry.color }}
              aria-hidden="true"
            />
            {entry.type} ({entry.count})
          </span>
        ))}
      </div>
      <p className="graph-hint muted">
        Drag the background to pan, scroll or +/− to zoom, drag a note to move
        it, hover to spotlight its links, click a note to open it. In the
        editor, type <code>[[</code> to link notes and <code>#</code> after a
        note name to link one of its headings; Ctrl/Cmd-click a link to follow
        it.
      </p>
    </div>
  );
}
