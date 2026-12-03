import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  layoutLiveTasks,
  VERTICAL_NODE_MIN_HEIGHT,
  type GraphLayout,
} from "../client/liveTaskGraphLayout.js";

type Input = { key: string; dependsOn: string[] };

const graph = (rows: Array<[string, string[]?]>): Input[] =>
  rows.map(([key, dependsOn = []]) => ({ key, dependsOn }));

const box = (result: GraphLayout, key: string) =>
  result.nodes.find((node) => node.key === key)!;

const edgeNames = (result: GraphLayout) =>
  result.edges.map((edge) => `${edge.from}->${edge.to}`).sort();

/** Every card is a real box inside the canvas and no two cards cover the same pixels. */
function assertBoxes(result: GraphLayout): void {
  for (const node of result.nodes) {
    assert.ok(node.width > 0 && node.height > 0, `${node.key} has a real box`);
    assert.ok(
      node.x >= 0 && node.y >= 0 &&
        node.x + node.width <= result.width + 0.01 &&
        node.y + node.height <= result.height + 0.01,
      `${node.key} stays inside the canvas`,
    );
  }
  for (let i = 0; i < result.nodes.length; i++) {
    for (let j = i + 1; j < result.nodes.length; j++) {
      const a = result.nodes[i]!;
      const b = result.nodes[j]!;
      const overlapsX = a.x < b.x + b.width - 0.01 && b.x < a.x + a.width - 0.01;
      const overlapsY = a.y < b.y + b.height - 0.01 && b.y < a.y + a.height - 0.01;
      assert.ok(!(overlapsX && overlapsY), `${a.key} and ${b.key} overlap`);
    }
  }
}

/** The drawn from/to pairs are the real dependencies, each with a path. */
function assertEdges(result: GraphLayout, input: Input[]): void {
  const expected = input
    .flatMap((node) => node.dependsOn.map((dependency) => `${dependency}->${node.key}`))
    .sort();
  assert.deepEqual(edgeNames(result), expected);
  const keys = new Set(input.map((node) => node.key));
  for (const edge of result.edges) {
    assert.ok(keys.has(edge.from) && keys.has(edge.to), `edge ${edge.from}->${edge.to} leaves the graph`);
    assert.ok(edge.path.length > 0, `${edge.from}->${edge.to} has a path`);
  }
}

function assertCentered(result: GraphLayout, key: string): void {
  const node = box(result, key);
  assert.ok(
    Math.abs(node.x + node.width / 2 - result.width / 2) <= 1,
    `${key} is centered on its own row`,
  );
}

type Node = GraphLayout["nodes"][number];
type Edge = GraphLayout["edges"][number];
type Point = [number, number];
const QUADRATIC_STEPS = 8;
/** One drawn straight run: its axis, the fixed coordinate on that axis, and the covered interval. */
type Straight = { axis: "x" | "y"; at: number; from: number; to: number };

/**
 * M, L and Q all advance the pen, so only they move the current point. L draws a straight run;
 * Q corners are sampled into the stroke line but never treated as a straight line.
 */
function walk(edge: Edge): { points: Point[]; runs: Straight[]; line: Point[] } {
  const points: Point[] = [];
  const runs: Straight[] = [];
  const line: Point[] = [];
  let current: Point | undefined;
  for (const match of edge.path.matchAll(/([MLQ])([^MLQ]*)/g)) {
    const values = match[2]!.trim().split(/[\s,]+/).map(Number);
    if (match[1] === "Q" && current) {
      const [cx, cy] = [values[0]!, values[1]!];
      const [ex, ey] = [values[2]!, values[3]!];
      for (let step = 1; step <= QUADRATIC_STEPS; step++) {
        const t = step / QUADRATIC_STEPS;
        const rest = 1 - t;
        line.push([
          rest * rest * current[0] + 2 * rest * t * cx + t * t * ex,
          rest * rest * current[1] + 2 * rest * t * cy + t * t * ey,
        ]);
      }
      current = [ex, ey];
      points.push(current);
      continue;
    }
    const end: Point = [values[values.length - 2]!, values[values.length - 1]!];
    if (match[1] === "L" && current) {
      const [fromX, toX] = [Math.min(current[0], end[0]), Math.max(current[0], end[0])];
      const [fromY, toY] = [Math.min(current[1], end[1]), Math.max(current[1], end[1])];
      if (toY - fromY < 0.01 && toX - fromX > 0.01) {
        runs.push({ axis: "x", at: end[1], from: fromX, to: toX });
      } else if (toX - fromX < 0.01 && toY - fromY > 0.01) {
        runs.push({ axis: "y", at: end[0], from: fromY, to: toY });
      }
    }
    current = end;
    points.push(end);
    line.push(end);
  }
  return { points, runs, line };
}

const straights = (edge: Edge) => walk(edge).runs;

/** Length along which two edges draw over the exact same straight line. */
function sharedRun(first: Edge, second: Edge): number {
  let run = 0;
  for (const a of straights(first)) {
    for (const b of straights(second)) {
      if (a.axis !== b.axis || Math.abs(a.at - b.at) > 0.5) continue;
      const overlap = Math.min(a.to, b.to) - Math.max(a.from, b.from);
      if (overlap > 0.5) run += overlap;
    }
  }
  return run;
}

/** Two edges that truly branch from one card, or merge into one card, may share a stub. */
function sharedRuns(result: GraphLayout): string[] {
  const found: string[] = [];
  for (let i = 0; i < result.edges.length; i++) {
    for (let j = i + 1; j < result.edges.length; j++) {
      const a = result.edges[i]!;
      const b = result.edges[j]!;
      if (a.from === b.from || a.to === b.to) continue;
      const run = sharedRun(a, b);
      if (run > 0.5) found.push(`${a.from}->${a.to} and ${b.from}->${b.to} share ${run}px`);
    }
  }
  return found;
}

function cardAbove(result: GraphLayout, node: Node): Node {
  const above = result.nodes
    .filter((other) => other.key !== node.key && Math.abs(other.x - node.x) < 0.5 &&
      other.y + other.height <= node.y + 0.5)
    .sort((a, b) => b.y + b.height - (a.y + a.height));
  assert.ok(above[0], `${node.key} has a card directly above it`);
  return above[0]!;
}

/** The bend right above the target: the horizontal the incoming wire takes into the card. */
function approach(result: GraphLayout, edge: Edge): { above: Node; target: Node; y: number } {
  const target = box(result, edge.to);
  const above = cardAbove(result, target);
  const bends = straights(edge).filter((run) => run.axis === "x" &&
    run.at > above.y + above.height - 0.5 && run.at < target.y + 0.5);
  assert.ok(bends.length > 0, `${edge.from}->${edge.to} enters ${edge.to} across its row gap`);
  return { above, target, y: Math.max(...bends.map((bend) => bend.at)) };
}

/** The long vertical run an edge uses as an outside lane. */
function channel(edge: Edge): { x: number; top: number; bottom: number } {
  const longest = straights(edge)
    .filter((run) => run.axis === "y")
    .reduce((best, run) => (run.to - run.from > best.to - best.from ? run : best));
  return { x: longest.at, top: longest.from, bottom: longest.to };
}

const STROKE_WIDTH = 1.5;

/** The drawn 1.5px stroke as a polyline, quadratic corners sampled by `walk`. */
const stroke = (edge: Edge) => walk(edge).line;

function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length = dx * dx + dy * dy;
  const t = length
    ? Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / length))
    : 0;
  return Math.hypot(point[0] - (a[0] + t * dx), point[1] - (a[1] + t * dy));
}

/**
 * Columns inside two stacked, unrelated cards that one continuous 1.5px stroke joins top to bottom:
 * the wire would read as a dependency that does not exist. True forks and single-point crossings
 * leave a visible break, so they pass.
 */
function falseLinks(result: GraphLayout): string[] {
  const lines = result.edges.map((edge) => stroke(edge));
  const covered = (x: number, y: number) => lines.some((line) => line.some((point, index) =>
    index > 0 && distanceToSegment([x, y], line[index - 1]!, point) <= STROKE_WIDTH / 2));
  const linked = new Set(result.edges.map((edge) => `${edge.from}>${edge.to}`));
  const links: string[] = [];
  for (const upper of result.nodes) {
    for (const lower of result.nodes) {
      const gap = lower.y - (upper.y + upper.height);
      if (gap <= 0 || gap > 80) continue;
      if (linked.has(`${upper.key}>${lower.key}`) || linked.has(`${lower.key}>${upper.key}`)) continue;
      const left = Math.max(upper.x, lower.x);
      const right = Math.min(upper.x + upper.width, lower.x + lower.width);
      for (let x = left + 0.5; x < right; x += 1) {
        let open = 0;
        let widest = 0;
        for (let y = upper.y + upper.height + 0.5; y < lower.y; y += 0.5) {
          if (covered(x, y)) open = 0;
          else {
            open += 0.5;
            widest = Math.max(widest, open);
          }
        }
        if (widest < STROKE_WIDTH) links.push(`${upper.key}/${lower.key} joined at x=${x}`);
      }
    }
  }
  return links;
}

const edgeOf = (result: GraphLayout, from: string, to: string): Edge =>
  result.edges.find((edge) => edge.from === from && edge.to === to)!;

const diamond = graph([
  ["R"],
  ["P1", ["R"]],
  ["P2", ["R"]],
  ["W", ["P1", "P2"]],
]);

describe("live task layout", () => {
  test("vertical diamond: root on top, parallel pair in one row, waiting sink below", () => {
    const result = layoutLiveTasks(diamond, "vertical");
    assertBoxes(result);
    assertEdges(result, diamond);
    assert.equal(result.nodes.length, 4);

    const root = box(result, "R");
    const p1 = box(result, "P1");
    const p2 = box(result, "P2");
    const sink = box(result, "W");
    assert.ok(root.y < p1.y, "root sits above the parallel row");
    assert.equal(p1.y, p2.y, "parallel branches share a row");
    assert.ok(p1.x < p2.x, "parallel branches sit side by side");
    assert.ok(p1.x + p1.width <= p2.x, "the pair keeps its gap");
    assert.ok(sink.y > p1.y, "sink waits below the parallel row");
    assertCentered(result, "R");
    assertCentered(result, "W");
    assert.deepEqual(
      result.nodes.map((node) => node.key),
      layoutLiveTasks(diamond).nodes.map((node) => node.key),
      "vertical keeps the horizontal node order",
    );
  });

  test("vertical wraps three same-layer branches and keeps the skip-layer edge", () => {
    const input = graph([
      ["R"],
      ["A", ["R"]],
      ["B", ["R"]],
      ["C", ["R"]],
      // R->Z skips the A/B/C layer and must still be drawn.
      ["Z", ["A", "B", "C", "R"]],
    ]);
    const result = layoutLiveTasks(input, "vertical");
    assertBoxes(result);
    assertEdges(result, input);
    assert.equal(result.nodes.length, 5);
    assert.ok(edgeNames(result).includes("R->Z"), "the skip-layer edge survives");

    const a = box(result, "A");
    const b = box(result, "B");
    const c = box(result, "C");
    const z = box(result, "Z");
    assert.equal(a.y, b.y, "the first two branches share a row");
    assert.ok(a.x < b.x && a.width === b.width, "the pair splits the row evenly");
    assert.ok(c.y > a.y, "the third branch wraps to a new row");
    assertCentered(result, "C");
    assert.ok(z.y > c.y, "the sink follows the wrapped layer");
    assertCentered(result, "Z");

    // Vertical keeps one fixed reference width regardless of the widest layer.
    assert.equal(result.width, layoutLiveTasks(diamond, "vertical").width);
  });

  test("independent tasks draw no edges and a long chain stays one centered column", () => {
    const roots = graph([["S1"], ["S2"], ["S3"]]);
    for (const direction of ["horizontal", "vertical"] as const) {
      const result = layoutLiveTasks(roots, direction);
      assertBoxes(result);
      assert.deepEqual(result.edges, [], `${direction} draws no edge between roots`);
    }

    const chain = graph([
      ["N1"],
      ["N2", ["N1"]],
      ["N3", ["N2"]],
      ["N4", ["N3"]],
      ["N5", ["N4"]],
    ]);
    const vertical = layoutLiveTasks(chain, "vertical");
    assertBoxes(vertical);
    assertEdges(vertical, chain);
    for (const node of chain) assertCentered(vertical, node.key);
    for (let index = 1; index < chain.length; index++)
      assert.ok(
        box(vertical, chain[index]!.key).y > box(vertical, chain[index - 1]!.key).y,
        `${chain[index]!.key} is below ${chain[index - 1]!.key}`,
      );
    assert.ok(
      vertical.width < layoutLiveTasks(chain, "horizontal").width,
      "a long chain is not stretched into horizontal columns",
    );
  });

  test("vertical-single keeps a wide fan on one full-width row per task", () => {
    const fan = graph([
      ["R"],
      ["A", ["R"]],
      ["B", ["R"]],
      ["C", ["R"]],
      ["D", ["R"]],
      ["Z", ["A", "B", "C", "D"]],
    ]);
    const single = layoutLiveTasks(fan, "vertical-single");
    assertBoxes(single);
    assertEdges(single, fan);
    assert.deepEqual(
      single.nodes.map((node) => node.key),
      ["R", "A", "B", "C", "D", "Z"],
      "single column follows topological order",
    );
    const width = single.nodes[0]!.width;
    const x = single.nodes[0]!.x;
    for (const node of single.nodes) {
      assert.equal(node.x, x, `${node.key} shares the single column`);
      assert.equal(node.width, width, `${node.key} uses the full column width`);
    }
    for (let index = 1; index < single.nodes.length; index++) {
      assert.ok(
        single.nodes[index]!.y > single.nodes[index - 1]!.y,
        `${single.nodes[index]!.key} is below ${single.nodes[index - 1]!.key}`,
      );
    }
    assert.equal(single.edges.length, 8, "all fan-out and fan-in dependencies are drawn");
    const { above, target, y } = approach(single, edgeOf(single, "R", "C"));
    assert.ok(
      y - (above.y + above.height) > target.y - y,
      `R->C bends near C, so it cannot read as ${above.key}->C`,
    );

    const pair = layoutLiveTasks(fan, "vertical");
    assertBoxes(pair);
    assertEdges(pair, fan);
    assert.equal(pair.width, single.width, "both vertical modes use the reference width");
    assert.ok(single.height > pair.height, "one card per row uses more vertical space");
    assert.equal(box(pair, "A").y, box(pair, "B").y, "vertical still pairs the layer");
  });

  test("vertical: a long edge enters from its own card, not from the card above", () => {
    const input = graph([
      ["R"],
      ["A", ["R"]],
      ["B", ["R"]],
      ["C", ["R"]],
      ["D", ["R"]],
      ["Z", ["A", "B", "C", "D"]],
    ]);
    const result = layoutLiveTasks(input, "vertical");
    assertBoxes(result);
    assertEdges(result, input);

    for (const [from, to] of [["R", "C"], ["R", "D"]] as const) {
      const { above, target, y } = approach(result, edgeOf(result, from, to));
      assert.ok(
        y - (above.y + above.height) > target.y - y,
        `${from}->${to} bends near ${to}, so it cannot read as ${above.key}->${to}`,
      );
    }
  });

  test("vertical: crossed adjacent-row edges do not share one straight bend", () => {
    const input = graph([
      ["R"],
      ["A", ["R"]],
      ["B", ["R"]],
      ["C", ["R"]],
      ["D", ["R"]],
      ["X", ["D"]],
      ["Y", ["C"]],
    ]);
    const result = layoutLiveTasks(input, "vertical");
    assertBoxes(result);
    assertEdges(result, input);

    const crossing = sharedRun(edgeOf(result, "D", "X"), edgeOf(result, "C", "Y"));
    assert.equal(crossing, 0, `D->X and C->Y draw over each other for ${crossing}px`);
    assert.deepEqual(sharedRuns(result), [], "unrelated edges keep separate bends");
  });

  test("vertical: side channels split when their height ranges overlap", () => {
    const input = graph([
      ["A"],
      ["B"],
      ["C"],
      ["D"],
      ["E"],
      ["X", ["A", "D", "E"]],
      ["Y", ["B", "C", "D"]],
    ]);
    const result = layoutLiveTasks(input, "vertical");
    assertBoxes(result);
    assertEdges(result, input);

    const first = channel(edgeOf(result, "A", "X"));
    const second = channel(edgeOf(result, "C", "Y"));
    const sharedHeight = Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top);
    assert.ok(sharedHeight > 0, "the fixture really makes A->X and C->Y compete for the same height");
    assert.deepEqual(sharedRuns(result), [], "overlapping channels move to different lanes");
  });

  /** Seven roots feeding all six tasks: 13 cards and 42 real edges. */
  const denseFan = (): Input[] => {
    const roots = Array.from({ length: 7 }, (_, index) => `R${index}`);
    return [
      ...roots.map((key) => ({ key, dependsOn: [] })),
      ...Array.from({ length: 6 }, (_, index) => ({ key: `T${index}`, dependsOn: roots })),
    ];
  };

  test("vertical: a long branch enters its own card without a sink", () => {
    const input = graph([["R"], ["A", ["R"]], ["B", ["R"]], ["C", ["R"]], ["D", ["R"]]]);
    for (const mode of ["vertical", "vertical-single"] as const) {
      const result = layoutLiveTasks(input, mode);
      assertBoxes(result);
      assertEdges(result, input);
      const long = mode === "vertical" ? ["C", "D"] : ["B", "C", "D"];
      for (const to of long) {
        const { above, target, y } = approach(result, edgeOf(result, "R", to));
        assert.ok(
          target.y - y < y - (above.y + above.height),
          `${mode}: R->${to} bends near ${to}, not ${above.key}`,
        );
      }
      assert.deepEqual(sharedRuns(result), [], `${mode}: branches share only their source stub`);
    }
  });

  test("vertical: dense fan long edges bend at their own target row", () => {
    const input = denseFan();
    for (const mode of ["vertical", "vertical-single"] as const) {
      const result = layoutLiveTasks(input, mode);
      assertBoxes(result);
      assertEdges(result, input);
      const [from, to] = mode === "vertical" ? ["R1", "T2"] : ["R1", "T1"];
      const { above, target, y } = approach(result, edgeOf(result, from, to));
      assert.notEqual(above.key, from, `${mode}: the card above ${to} is not the source`);
      assert.ok(
        target.y - y < y - (above.y + above.height),
        `${mode}: ${from}->${to} bends at ${to}, not at ${above.key}`,
      );
      assert.deepEqual(sharedRuns(result), [], `${mode}: unrelated edges keep separate legs`);
    }
  });

  test("vertical-single keeps a dense two-layer fan readable", () => {
    const input = denseFan();
    const single = layoutLiveTasks(input, "vertical-single");
    assertBoxes(single);
    assertEdges(single, input);
    assert.equal(single.edges.length, 42, "every task depends on all seven roots");

    const width = single.nodes[0]!.width;
    const x = single.nodes[0]!.x;
    for (const node of single.nodes) {
      assert.ok(node.width > 0, `${node.key} keeps a real box`);
      assert.ok(node.width >= single.width / 2, `${node.key} keeps a readable share of the stage`);
      assert.equal(node.x, x, `${node.key} shares the single column`);
      assert.equal(node.width, width, `${node.key} uses the column width`);
    }
    for (const edge of single.edges) {
      for (const point of walk(edge).points) {
        assert.ok(
          point[0] >= -0.01 && point[0] <= single.width + 0.01 &&
            point[1] >= -0.01 && point[1] <= single.height + 0.01,
          `${edge.from}->${edge.to} stays on the stage at ${point.join(",")}`,
        );
      }
    }
  });

  test("vertical: stacked cards without an edge keep a visible break", () => {
    const input = graph([
      ["A"],
      ["B"],
      ["C", ["B"]],
      ["D", ["B", "A"]],
      ["X", ["A"]],
      ["Y", ["A"]],
      ["Z", ["A"]],
    ]);
    for (const mode of ["vertical", "vertical-single"] as const) {
      const result = layoutLiveTasks(input, mode);
      assertBoxes(result);
      assertEdges(result, input);
      for (const edge of result.edges) {
        const line = walk(edge).points;
        const from = box(result, edge.from);
        assert.equal(line[0]![1], from.y + from.height,
          `${mode}: ${edge.from}->${edge.to} leaves the real card bottom`);
        assert.equal(line[line.length - 1]![1], box(result, edge.to).y,
          `${mode}: ${edge.from}->${edge.to} reaches the real card top`);
      }
      assert.deepEqual(falseLinks(result), [],
        `${mode}: no wire reads as a dependency between unrelated stacked cards`);
    }
  });

  test("vertical: measured heights drive each card, row and port", () => {
    const input = graph([
      ["A"],
      ["B"],
      ["C", ["A"]],
      ["D", ["B", "A"]],
    ]);
    const heights = new Map([["A", 56], ["B", 132], ["C", 64], ["D", 72]]);
    const result = layoutLiveTasks(input, "vertical", heights);
    assert.equal(VERTICAL_NODE_MIN_HEIGHT, 56, "the vertical minimum height is 56");
    assertBoxes(result);
    assertEdges(result, input);
    assert.equal(box(result, "A").height, 56, "a short card keeps its measured height");
    assert.equal(box(result, "B").height, 132, "a long card keeps its measured height");
    assert.equal(box(result, "C").height, 64, "every card keeps its own measured height");
    assert.equal(box(result, "D").height, 72, "an in-between card keeps its measured height");

    assert.equal(box(result, "A").y, box(result, "B").y, "roots share the first row");
    const secondRow = Math.min(box(result, "C").y, box(result, "D").y);
    assert.equal(box(result, "C").y, secondRow);
    assert.equal(box(result, "D").y, secondRow);
    assert.ok(secondRow >= box(result, "B").y + 132, "the next row starts below the tallest card");
    assert.ok(secondRow - (box(result, "B").y + 132) < 80, "the tallest card keeps a normal gap");

    for (const edge of result.edges) {
      const line = walk(edge).points;
      const from = box(result, edge.from);
      const to = box(result, edge.to);
      assert.equal(line[0]![1], from.y + from.height,
        `${edge.from}->${edge.to} starts at its own card bottom`);
      assert.equal(line[line.length - 1]![1], to.y,
        `${edge.from}->${edge.to} ends at its target card top`);
    }
    assert.ok(box(result, "D").y + 72 <= result.height, "the canvas covers the last row");
    assert.deepEqual(falseLinks(result), [], "measured heights keep unrelated cards apart");

    const fixed = layoutLiveTasks(input, "horizontal");
    assert.deepEqual(layoutLiveTasks(input, "horizontal", heights), fixed,
      "horizontal layout ignores measured heights");
  });

  test("default direction is horizontal and keeps the original columns", () => {
    const byDefault = layoutLiveTasks(diamond);
    const explicit = layoutLiveTasks(diamond, "horizontal");
    assert.deepEqual(byDefault, explicit);
    assertBoxes(byDefault);
    assertEdges(byDefault, diamond);

    for (const node of byDefault.nodes) {
      assert.equal(node.width, 260);
      assert.equal(node.height, 104);
    }
    const root = box(byDefault, "R");
    const p1 = box(byDefault, "P1");
    const p2 = box(byDefault, "P2");
    const sink = box(byDefault, "W");
    assert.ok(root.x + root.width <= p1.x, "root stays left");
    assert.equal(p1.x, p2.x, "a layer stays in one column");
    assert.ok(p1.x + p1.width <= sink.x, "sink stays right");
  });
});
