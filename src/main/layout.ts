import type { LayoutNode, PaneNode, Rect, SplitDir, SplitNode } from "../shared";

/** The split tree of the work area. Pane nodes keep their identity through every change, so callers may hold on to them. */

export type Direction = "left" | "right" | "up" | "down";

/** The panes in reading order. */
export function panes(node: LayoutNode): PaneNode[] {
  return node.kind === "pane" ? [node] : [...panes(node.a), ...panes(node.b)];
}

/** Put `fresh` beside the pane `at`: to its right for a row, below it for a column. */
export function splitAt(node: LayoutNode, at: string, dir: SplitDir, fresh: PaneNode, splitId: string): LayoutNode {
  if (node.kind === "pane") return node.id === at ? { kind: "split", id: splitId, dir, ratio: 0.5, a: node, b: fresh } : node;
  return { ...node, a: splitAt(node.a, at, dir, fresh, splitId), b: splitAt(node.b, at, dir, fresh, splitId) };
}

/** The tree without one pane, its neighbour taking the space; null if that pane was the whole tree. */
export function without(node: LayoutNode, id: string): LayoutNode | null {
  if (node.kind === "pane") return node.id === id ? null : node;
  const a = without(node.a, id);
  const b = without(node.b, id);
  if (!a) return b;
  if (!b) return a;
  return { ...node, a, b };
}

export function findSplit(node: LayoutNode, id: string): SplitNode | null {
  if (node.kind === "pane") return null;
  return node.id === id ? node : (findSplit(node.a, id) ?? findSplit(node.b, id));
}

/** The pane next to `from` in a direction, judged by where the panes are on screen: the closest one, then the one sharing the most edge. */
export function neighbour(rects: ReadonlyMap<string, Rect>, from: string, dir: Direction): string | null {
  const f = rects.get(from);
  if (!f) return null;
  const horizontal = dir === "left" || dir === "right";
  let best: { id: string; gap: number; shared: number } | null = null;
  for (const [id, r] of rects) {
    if (id === from) continue;
    const gap = dir === "left" ? f.x - (r.x + r.width) : dir === "right" ? r.x - (f.x + f.width) : dir === "up" ? f.y - (r.y + r.height) : r.y - (f.y + f.height);
    const shared = horizontal ? Math.min(f.y + f.height, r.y + r.height) - Math.max(f.y, r.y) : Math.min(f.x + f.width, r.x + r.width) - Math.max(f.x, r.x);
    // Panes that touch are a divider apart, and rounding can make them overlap by a pixel.
    if (gap < -2 || shared <= 0) continue;
    if (!best || gap < best.gap - 2 || (Math.abs(gap - best.gap) <= 2 && shared > best.shared)) best = { id, gap, shared };
  }
  return best?.id ?? null;
}
