/** Nodes and routing channels use the same layout units and scale together horizontally. */
export const NODE_WIDTH = 260;
const NODE_HEIGHT = 104;
const COLUMN_GAP = 94;
const ROW_GAP = 28;
const PADDING = 24;

/**
 * Vertical layers share one fixed reference column. Consumers scale node x/width percentages
 * against the real stage width, while y/height stay CSS pixels so card text keeps its size.
 */
const VERTICAL_WIDTH = 320;
export const VERTICAL_NODE_MIN_HEIGHT = 56;
const VERTICAL_NODE_WIDTH = 200;
const VERTICAL_PAIR_WIDTH = 120;
const VERTICAL_SINGLE_WIDTH = 268;
const VERTICAL_PADDING = 20;
const VERTICAL_SIDE = 14;
const VERTICAL_COLUMN_GAP = 12;
const VERTICAL_ROW_GAP = 26;
const VERTICAL_LAYER_GAP = 44;
const VERTICAL_COMPONENT_GAP = 36;
const VERTICAL_LANE_GAP = 8;
const VERTICAL_CHANNEL_GAP = 4;
const VERTICAL_CHANNEL_CLEARANCE = 6;
/** Cap the gutter so a paired card keeps 118 units and a single card targets 268. */
const VERTICAL_MAX_SIDE = 36;

type GraphInput = { key: string; dependsOn: string[] };

export type GraphLayout = {
  width: number;
  height: number;
  nodes: Array<{ key: string; x: number; y: number; width: number; height: number }>;
  edges: Array<{ from: string; to: string; path: string }>;
};

type Edge = { from: string; to: string };

type Topology = {
  nodes: GraphInput[];
  edges: Edge[];
  ranks: Map<string, number>;
  components: string[][];
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Round orthogonal corners without changing their routing through the empty channels. */
function roundedPath(points: Array<[number, number]>): string {
  let path = `M ${points[0][0]} ${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [previousX, previousY] = points[i - 1];
    const [nextX, nextY] = points[i + 1];
    const before = Math.abs(x - previousX) + Math.abs(y - previousY);
    const after = Math.abs(nextX - x) + Math.abs(nextY - y);
    const radius = Math.min(10, before / 2, after / 2);
    if (!radius) continue;
    const inX = Math.sign(x - previousX);
    const inY = Math.sign(y - previousY);
    const outX = Math.sign(nextX - x);
    const outY = Math.sign(nextY - y);
    path += ` L ${x - inX * radius} ${y - inY * radius}`;
    path += ` Q ${x} ${y} ${x + outX * radius} ${y + outY * radius}`;
  }
  const [x, y] = points[points.length - 1];
  return `${path} L ${x} ${y}`;
}

/**
 * Dependencies already point to nodes in the same project/session. Ranks are the longest path
 * from a root, so even cross-plan dependencies always travel from left to right.
 */
function topology(input: GraphInput[]): Topology {
  const nodes = [...input].sort((a, b) => compare(a.key, b.key));
  const keys = new Set(nodes.map((node) => node.key));
  const outgoing = new Map(nodes.map((node) => [node.key, [] as string[]]));
  const neighbours = new Map(nodes.map((node) => [node.key, [] as string[]]));
  const incoming = new Map(nodes.map((node) => [node.key, 0]));
  const ranks = new Map(nodes.map((node) => [node.key, 0]));
  const edges: Edge[] = [];

  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (!keys.has(dependency)) continue;
      outgoing.get(dependency)!.push(node.key);
      neighbours.get(dependency)!.push(node.key);
      neighbours.get(node.key)!.push(dependency);
      incoming.set(node.key, incoming.get(node.key)! + 1);
      edges.push({ from: dependency, to: node.key });
    }
  }

  const queue = nodes.filter((node) => incoming.get(node.key) === 0).map((node) => node.key);
  while (queue.length) {
    const key = queue.shift()!;
    for (const next of outgoing.get(key)!) {
      ranks.set(next, Math.max(ranks.get(next)!, ranks.get(key)! + 1));
      incoming.set(next, incoming.get(next)! - 1);
      if (incoming.get(next) === 0) {
        queue.push(next);
        queue.sort(compare);
      }
    }
  }

  // Unrelated graphs share a canvas but get their own vertical space. In particular, extra
  // standalone runs cannot pull a diamond's root or sink away from the middle of its branches.
  const components: string[][] = [];
  const visited = new Set<string>();
  for (const node of nodes) {
    if (visited.has(node.key)) continue;
    const component: string[] = [];
    const pending = [node.key];
    visited.add(node.key);
    while (pending.length) {
      const key = pending.pop()!;
      component.push(key);
      for (const next of neighbours.get(key)!) {
        if (visited.has(next)) continue;
        visited.add(next);
        pending.push(next);
      }
    }
    components.push(component.sort(compare));
  }

  return { nodes, edges, ranks, components };
}

/** Both layouts order a node's edges by the other endpoint's row and then its key. */
function sortedPorts(edges: Edge[], positions: ReadonlyMap<string, { y: number }>) {
  const outgoingEdges = new Map<string, Edge[]>();
  const incomingEdges = new Map<string, Edge[]>();
  const add = (lists: Map<string, Edge[]>, key: string, edge: Edge) => {
    const list = lists.get(key);
    if (list) list.push(edge);
    else lists.set(key, [edge]);
  };
  for (const edge of edges) {
    add(outgoingEdges, edge.from, edge);
    add(incomingEdges, edge.to, edge);
  }
  for (const list of outgoingEdges.values()) list.sort((a, b) =>
    positions.get(a.to)!.y - positions.get(b.to)!.y || compare(a.to, b.to));
  for (const list of incomingEdges.values()) list.sort((a, b) =>
    positions.get(a.from)!.y - positions.get(b.from)!.y || compare(a.from, b.from));
  return { outgoingEdges, incomingEdges };
}

const portOffset = (list: Edge[], edge: Edge) =>
  (list.indexOf(edge) - (list.length - 1) / 2) * Math.min(16, 72 / Math.max(1, list.length - 1));

function layoutHorizontal(topology: Topology): GraphLayout {
  const { edges, ranks, components } = topology;
  const positions = new Map<string, { x: number; y: number }>();
  const longEdgeLanes = new Map<Edge, number>();
  const positioned: GraphLayout["nodes"] = [];
  let top = PADDING;
  let widest = 1;
  for (const component of components) {
    const componentKeys = new Set(component);
    const columns: string[][] = [];
    for (const key of component) (columns[ranks.get(key)!] ??= []).push(key);
    const largestColumn = Math.max(...columns.map((column) => column.length));
    const longEdges = edges.filter((edge) => componentKeys.has(edge.from) &&
      ranks.get(edge.to)! - ranks.get(edge.from)! > 1);
    // Edges that skip a column use separate lanes above all the nodes, so they never cut through one.
    const laneHeight = longEdges.length ? longEdges.length * 14 + 12 : 0;
    longEdges.forEach((edge, index) => longEdgeLanes.set(edge, top + index * 14));
    columns.forEach((column, rank) => column.forEach((key, index) => {
      const x = PADDING + rank * (NODE_WIDTH + COLUMN_GAP);
      const y = top + laneHeight +
        ((largestColumn - column.length) / 2 + index) * (NODE_HEIGHT + ROW_GAP);
      positions.set(key, { x, y });
      positioned.push({ key, x, y, width: NODE_WIDTH, height: NODE_HEIGHT });
    }));
    widest = Math.max(widest, columns.length);
    top += laneHeight + largestColumn * NODE_HEIGHT + (largestColumn - 1) * ROW_GAP + ROW_GAP;
  }

  const { outgoingEdges, incomingEdges } = sortedPorts(edges, positions);
  const renderedEdges = edges.map((edge) => {
    const from = positions.get(edge.from)!;
    const to = positions.get(edge.to)!;
    const startX = from.x + NODE_WIDTH;
    const startY = from.y + NODE_HEIGHT / 2 + portOffset(outgoingEdges.get(edge.from)!, edge);
    const endX = to.x;
    const endY = to.y + NODE_HEIGHT / 2 + portOffset(incomingEdges.get(edge.to)!, edge);
    const lane = longEdgeLanes.get(edge);
    const points: Array<[number, number]> = lane === undefined
      ? [[startX, startY], [(startX + endX) / 2, startY], [(startX + endX) / 2, endY], [endX, endY]]
      : [[startX, startY], [startX + COLUMN_GAP / 2, startY],
          [startX + COLUMN_GAP / 2, lane],
          [endX - COLUMN_GAP / 2, lane],
          [endX - COLUMN_GAP / 2, endY], [endX, endY]];
    return { ...edge, path: roundedPath(points) };
  });

  return {
    width: PADDING * 2 + NODE_WIDTH * widest + COLUMN_GAP * (widest - 1),
    height: top - ROW_GAP + PADDING,
    nodes: positioned,
    edges: renderedEdges,
  };
}

type Row = { keys: string[]; rank: number };
type Gap = { height: number; exits: Edge[]; shorts: Edge[]; entries: Edge[]; entryTargets: string[] };

/**
 * Layers run top-down. One card per row is centered across the reference column, two cards
 * share it, and larger layers wrap into further rows without inventing edges between them.
 * The single-column variant keeps the same topology but gives every node its own full-width row.
 */
function layoutVertical(
  topology: Topology,
  singleColumn: boolean,
  measuredHeights?: ReadonlyMap<string, number>,
): GraphLayout {
  const { edges, ranks, components } = topology;
  const positions = new Map<string, GraphLayout["nodes"][number]>();
  const positioned: GraphLayout["nodes"] = [];
  const pathByEdge = new Map<Edge, string>();
  let top = VERTICAL_PADDING;
  let bottom = top;

  for (const component of components) {
    const columns: string[][] = [];
    for (const key of component) (columns[ranks.get(key)!] ??= []).push(key);
    const rows: Row[] = [];
    columns.forEach((column, rank) => {
      const width = singleColumn ? 1 : 2;
      for (let index = 0; index < column.length; index += width) {
        rows.push({ keys: column.slice(index, index + width), rank });
      }
    });
    const rowOf = new Map<string, number>();
    rows.forEach((row, index) => row.keys.forEach((key) => rowOf.set(key, index)));
    const componentEdges = edges.filter((edge) => rowOf.has(edge.from));
    const gaps: Gap[] = rows.slice(0, -1).map((row, index) => ({
      height: rows[index + 1].rank === row.rank ? VERTICAL_ROW_GAP : VERTICAL_LAYER_GAP,
      exits: [],
      shorts: [],
      entries: [],
      entryTargets: [],
    }));
    for (const edge of componentEdges) {
      const sourceRow = rowOf.get(edge.from)!;
      const targetRow = rowOf.get(edge.to)!;
      if (targetRow === sourceRow + 1) gaps[sourceRow].shorts.push(edge);
      else {
        // Long edges get a horizontal segment in the gap below their source and the gap above
        // their target, plus an outside lane between the two.
        gaps[sourceRow].exits.push(edge);
        gaps[targetRow - 1].entries.push(edge);
      }
    }
    gaps.forEach((gap, index) => {
      gap.entryTargets = rows[index + 1]!.keys.filter((key) =>
        gap.entries.some((edge) => edge.to === key));
      const topSlots = gap.exits.length + gap.shorts.length;
      const topBand = topSlots ? (topSlots - 1) * VERTICAL_LANE_GAP + 12 : 0;
      const entryBand = gap.entryTargets.length === 2 ? 14 : gap.entryTargets.length ? 6 : 0;
      gap.height = Math.max(gap.height, topBand + entryBand + (entryBand ? 6 : 0));
    });

    const heightOf = (key: string) =>
      Math.max(VERTICAL_NODE_MIN_HEIGHT, measuredHeights?.get(key) ?? VERTICAL_NODE_MIN_HEIGHT);
    const heights = rows.map((row) => Math.max(...row.keys.map(heightOf)));
    const rowTops: number[] = [];
    let y = top;
    rows.forEach((row, rowIndex) => {
      rowTops.push(y);
      y += heights[rowIndex]! + (gaps[rowIndex]?.height ?? 0);
    });
    bottom = y;

    const gapTop = (gapIndex: number) =>
      rowTops[gapIndex]! + heights[gapIndex]!;
    // Exits and adjacent-row bends occupy the top band; incoming long edges get their own
    // target-anchored slots below, so unrelated verticals cannot join across the gap.
    const slotY = (gapIndex: number, gap: Gap, index: number) => {
      const topSlots = gap.exits.length + gap.shorts.length;
      const entryBand = gap.entryTargets.length === 2 ? 14 : gap.entryTargets.length ? 6 : 0;
      const topBand = topSlots ? (topSlots - 1) * VERTICAL_LANE_GAP + 12 : 0;
      const start = entryBand
        ? gapTop(gapIndex) + Math.max(0, (gap.height - entryBand - topBand) / 2)
        : gapTop(gapIndex) + (gap.height - (topSlots - 1) * VERTICAL_LANE_GAP) / 2;
      return start + index * VERTICAL_LANE_GAP;
    };
    // Incoming long edges share one slot per real target, anchored just above that card.
    // Two targets in a row get separate 8px slots so their final horizontals cannot merge.
    const entryY = (gapIndex: number, target: string) => {
      const targets = gaps[gapIndex]!.entryTargets;
      if (targets.length < 2) return rowTops[gapIndex + 1]! - 6;
      // Keep both slots in the lower half of the gap, so each is closer to its own card than
      // to the unrelated card above. Tight gaps get 12px/6px; roomy gaps get 14px/6px.
      const upperDistance = Math.min(14, Math.max(6, Math.floor((gaps[gapIndex]!.height - 1) / 2)));
      return rowTops[gapIndex + 1]! - (targets.indexOf(target) === 0 ? upperDistance : 6);
    };

    const longEdges = componentEdges.filter((edge) =>
      rowOf.get(edge.to)! - rowOf.get(edge.from)! > 1);
    const sourceSides = new Map<string, boolean>();
    const pending = longEdges.map((edge) => {
      const sourceRow = rowOf.get(edge.from)!;
      const targetRow = rowOf.get(edge.to)!;
      const sourceGap = gaps[sourceRow];
      const yLeave = slotY(sourceRow, sourceGap, sourceGap.exits.indexOf(edge));
      const yEnter = entryY(targetRow - 1, edge.to);
      const sourceKeys = rows[sourceRow].keys;
      const targetKeys = rows[targetRow].keys;
      let right = (sourceKeys.length === 2 && sourceKeys[1] === edge.from) ||
        (sourceKeys.length === 1 && targetKeys.length === 2 && targetKeys[1] === edge.to);
      // A single column has a free side on both edges; alternate its source trunks so a wide
      // fan does not need one excessive gutter.
      if (singleColumn) {
        if (!sourceSides.has(edge.from)) sourceSides.set(edge.from, sourceSides.size % 2 === 1);
        right = sourceSides.get(edge.from)!;
      }
      return { edge, right, yLeave, yEnter, key: `${right ? "r" : "l"}:${edge.from}` };
    });

    // Edges branching from one source share a real trunk. Its occupied interval is the union of
    // those edges, so unrelated trunks stay on different lanes while the branch stays readable.
    const groups = new Map<string, { right: boolean; start: number; end: number }>();
    for (const route of pending) {
      const start = Math.min(route.yLeave, route.yEnter);
      const end = Math.max(route.yLeave, route.yEnter);
      const group = groups.get(route.key);
      if (group) {
        group.start = Math.min(group.start, start);
        group.end = Math.max(group.end, end);
      } else groups.set(route.key, { right: route.right, start, end });
    }

    // Label each outside lane by the part of the canvas it occupies. A lane can be reused after
    // its previous trunk has finished, but overlapping trunks never share a line.
    const laneEnds = { left: [] as number[], right: [] as number[] };
    const laneByGroup = new Map<string, number>();
    const ordered = [...groups].sort((a, b) =>
      a[1].start - b[1].start || a[1].end - b[1].end || compare(a[0], b[0]));
    for (const [key, group] of ordered) {
      const ends = group.right ? laneEnds.right : laneEnds.left;
      let lane = ends.findIndex((laneEnd) => laneEnd + VERTICAL_CHANNEL_CLEARANCE <= group.start);
      if (lane < 0) {
        lane = ends.length;
        ends.push(group.end);
      } else ends[lane] = group.end;
      laneByGroup.set(key, lane);
    }

    const laneCount = Math.max(laneEnds.left.length, laneEnds.right.length);
    const naturalSide = 4 + Math.max(0, laneCount - 1) * VERTICAL_CHANNEL_GAP +
      (laneCount > 3 ? 4 : 2);
    const side = Math.max(VERTICAL_SIDE, Math.min(VERTICAL_MAX_SIDE, naturalSide));
    // When the gutter reaches its readable limit, tighten the channel spacing instead of
    // squeezing or overflowing the cards.
    const channelGap = naturalSide > side && laneCount > 1
      ? (side - 8) / (laneCount - 1)
      : VERTICAL_CHANNEL_GAP;
    const available = VERTICAL_WIDTH - side * 2;
    const routes = new Map<Edge, { channelX: number; yLeave: number; yEnter: number }>();
    for (const route of pending) {
      const lane = laneByGroup.get(route.key)!;
      routes.set(route.edge, {
        channelX: route.right
          ? VERTICAL_WIDTH - 4 - lane * channelGap
          : 4 + lane * channelGap,
        yLeave: route.yLeave,
        yEnter: route.yEnter,
      });
    }

    rows.forEach((row, rowIndex) => {
      const width = row.keys.length === 1
        ? Math.min(singleColumn ? VERTICAL_SINGLE_WIDTH : VERTICAL_NODE_WIDTH, available)
        : Math.min(VERTICAL_PAIR_WIDTH, (available - VERTICAL_COLUMN_GAP) / 2);
      const rowWidth = row.keys.length === 1
        ? width
        : width * 2 + VERTICAL_COLUMN_GAP;
      const left = side + (available - rowWidth) / 2;
      row.keys.forEach((key, index) => {
        const x = left + index * (width + VERTICAL_COLUMN_GAP);
        const node = { key, x, y: rowTops[rowIndex]!, width, height: heightOf(key) };
        positions.set(key, node);
        positioned.push(node);
      });
    });

    const { outgoingEdges, incomingEdges } = sortedPorts(componentEdges, positions);
    const portX = (node: GraphLayout["nodes"][number], offset: number) => {
      const limit = Math.max(0, node.width / 2 - 8);
      return node.x + node.width / 2 + Math.max(-limit, Math.min(limit, offset));
    };
    const sourceX = (edge: Edge) => portX(positions.get(edge.from)!,
      portOffset(outgoingEdges.get(edge.from)!, edge));
    const targetX = (edge: Edge) => portX(positions.get(edge.to)!,
      portOffset(incomingEdges.get(edge.to)!, edge));

    // A gap is ambiguous when an upper card and a lower card overlap but their wires do not
    // belong to the same dependency. Give every wire in that gap a role band: outgoing ports
    // on the left quarter, incoming ports on the right quarter. This is a final port position,
    // not a nudge from the old center, so a rounded corner cannot join unrelated cards.
    const sourcePortX = new Map<Edge, number>();
    const targetPortX = new Map<Edge, number>();
    gaps.forEach((_, gapIndex) => {
      const sources = componentEdges.filter((edge) => rowOf.get(edge.from) === gapIndex);
      const targets = componentEdges.filter((edge) => rowOf.get(edge.to) === gapIndex + 1);
      const overlaps = (source: Edge, target: Edge) => {
        const upper = positions.get(source.from)!;
        const lower = positions.get(target.to)!;
        return Math.min(upper.x + upper.width, lower.x + lower.width) >
          Math.max(upper.x, lower.x) + 0.5;
      };
      const ambiguous = sources.some((source) => targets.some((target) =>
        source.from !== target.from && source.to !== target.to && overlaps(source, target)));
      if (!ambiguous) return;
      for (const edge of sources) {
        const node = positions.get(edge.from)!;
        sourcePortX.set(edge, node.x + node.width / 4);
      }
      for (const edge of targets) {
        const node = positions.get(edge.to)!;
        targetPortX.set(edge, node.x + (node.width * 3) / 4);
      }
    });
    for (const edge of componentEdges) {
      const from = positions.get(edge.from)!;
      const to = positions.get(edge.to)!;
      const startX = sourcePortX.get(edge) ?? sourceX(edge);
      const startY = from.y + from.height;
      const endX = targetPortX.get(edge) ?? targetX(edge);
      const endY = to.y;
      const route = routes.get(edge);
      let points: Array<[number, number]>;
      if (route) {
        points = [[startX, startY], [startX, route.yLeave], [route.channelX, route.yLeave],
          [route.channelX, route.yEnter], [endX, route.yEnter], [endX, endY]];
      } else {
        const sourceRow = rowOf.get(edge.from)!;
        const gap = gaps[sourceRow];
        const midY = slotY(sourceRow, gap,
          gap.exits.length + gap.shorts.indexOf(edge));
        points = [[startX, startY], [startX, midY], [endX, midY], [endX, endY]];
      }
      pathByEdge.set(edge, roundedPath(points));
    }

    top = bottom + VERTICAL_COMPONENT_GAP;
  }

  return {
    width: VERTICAL_WIDTH,
    height: components.length ? bottom + VERTICAL_PADDING : VERTICAL_PADDING * 2,
    nodes: positioned,
    edges: edges.map((edge) => ({ ...edge, path: pathByEdge.get(edge)! })),
  };
}

export type LiveTaskLayoutMode = "horizontal" | "vertical" | "vertical-single";

export function layoutLiveTasks(
  input: GraphInput[],
  mode: LiveTaskLayoutMode = "horizontal",
  measuredHeights?: ReadonlyMap<string, number>,
): GraphLayout {
  const graph = topology(input);
  return mode === "horizontal"
    ? layoutHorizontal(graph)
    : layoutVertical(graph, mode === "vertical-single", measuredHeights);
}
