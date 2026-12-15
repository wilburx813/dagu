// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import type { EdgeSpec, NodeSpec, SessionGraph } from './api';

export const NODE_WIDTH = 228;
export const NODE_HEIGHT = 96;

const START_X = 90;
const START_Y = 100;
const COL_GAP = 310;
const ROW_GAP = 148;

/**
 * Computes clean left-to-right layered coordinates for all nodes in `graph`,
 * ignoring loop back-edges during topological depth assignment so cyclic graphs
 * lay out cleanly without collapsing.
 */
export function computeAutoLayout(graph: SessionGraph): NodeSpec[] {
  const nodes = graph.nodes;
  if (nodes.length === 0) return [];

  const forwardEdges = graph.edges.filter((e) => !e.loop && e.from !== e.to);
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    inDeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of forwardEdges) {
    if (!adj.has(e.from) || !inDeg.has(e.to)) continue;
    adj.get(e.from)!.push(e.to);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDeg.get(n.id) ?? 0) === 0) {
      layer.set(n.id, 0);
      queue.push(n.id);
    }
  }
  if (queue.length === 0) {
    layer.set(nodes[0]!.id, 0);
    queue.push(nodes[0]!.id);
  }

  const visited = new Set<string>(queue);
  while (queue.length > 0) {
    const u = queue.shift()!;
    const uLayer = layer.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      const nextL = uLayer + 1;
      if ((layer.get(v) ?? -1) < nextL && nextL < nodes.length + 2) {
        layer.set(v, nextL);
      }
      const rem = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, rem);
      if (rem <= 0 && !visited.has(v)) {
        visited.add(v);
        queue.push(v);
      }
    }
  }

  for (const n of nodes) {
    if (!layer.has(n.id)) {
      layer.set(n.id, 0);
    }
  }

  const columns = new Map<number, NodeSpec[]>();
  let maxRows = 1;
  for (const n of nodes) {
    const col = layer.get(n.id) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(n);
    columns.set(col, list);
    if (list.length > maxRows) maxRows = list.length;
  }

  const totalHeight = maxRows * ROW_GAP;
  const posMap = new Map<string, { x: number; y: number }>();
  for (const [col, list] of columns.entries()) {
    const colHeight = list.length * ROW_GAP;
    const offsetY = START_Y + Math.max(0, (totalHeight - colHeight) / 2);
    list.forEach((n, idx) => {
      posMap.set(n.id, {
        x: START_X + col * COL_GAP,
        y: Math.round(offsetY + idx * ROW_GAP),
      });
    });
  }

  return nodes.map((n) => {
    const pos = posMap.get(n.id)!;
    return { ...n, x: pos.x, y: pos.y };
  });
}

/** Ensures nodes lacking coordinates (e.g. written by a local CLI agent) get laid out cleanly. */
export function ensureNodeCoordinates(graph: SessionGraph): SessionGraph {
  if (graph.nodes.length === 0) return graph;
  const missingCount = graph.nodes.filter(
    (n) => !n.x && !n.y
  ).length;
  if (missingCount === graph.nodes.length || missingCount > 0) {
    const auto = computeAutoLayout(graph);
    const autoMap = new Map(auto.map((n) => [n.id, n]));
    return {
      ...graph,
      nodes: graph.nodes.map((n) => {
        if (n.x || n.y) return n;
        const a = autoMap.get(n.id);
        return a ? { ...n, x: a.x, y: a.y } : n;
      }),
    };
  }
  return graph;
}

export interface EdgeGeometry {
  path: string;
  labelX: number;
  labelY: number;
  isBackArc: boolean;
}

export function buildEdgeGeometry(
  fromNode: NodeSpec,
  toNode: NodeSpec,
  edge: EdgeSpec,
  loopRank: number,
  maxCanvasBottomY: number
): EdgeGeometry {
  const fx = (fromNode.x ?? 0) + NODE_WIDTH;
  const fy = (fromNode.y ?? 0) + NODE_HEIGHT / 2;
  const tx = toNode.x ?? 0;
  const ty = (toNode.y ?? 0) + NODE_HEIGHT / 2;

  const isBackArc = Boolean(edge.loop) || tx <= fx - 20;

  if (!isBackArc) {
    const dx = Math.max(60, Math.abs(tx - fx) * 0.45);
    const path = `M ${fx} ${fy} C ${fx + dx} ${fy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
    return {
      path,
      labelX: (fx + tx) / 2,
      labelY: (fy + ty) / 2 - 10,
      isBackArc: false,
    };
  }

  // Sweep underneath the graph so multiple loop back-edges stay separated and readable!
  const baseBottom = Math.max(
    (fromNode.y ?? 0) + NODE_HEIGHT,
    (toNode.y ?? 0) + NODE_HEIGHT,
    maxCanvasBottomY
  );
  const arcY = baseBottom + 56 + loopRank * 36;
  const outX = fx + 36 + loopRank * 10;
  const inX = tx - 36 - loopRank * 10;

  const path = [
    `M ${fx} ${fy}`,
    `C ${outX} ${fy}, ${outX} ${arcY}, ${(fx + outX) / 2} ${arcY}`,
    `L ${(tx + inX) / 2} ${arcY}`,
    `C ${inX} ${arcY}, ${inX} ${ty}, ${tx} ${ty}`,
  ].join(' ');

  return {
    path,
    labelX: (fx + tx) / 2,
    labelY: arcY - 10,
    isBackArc: true,
  };
}
