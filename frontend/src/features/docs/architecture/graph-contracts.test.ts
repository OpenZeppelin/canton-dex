// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CAPTION, TITLE_HEIGHT, choiceRowCenter } from './graph-base';
import { contractsGraph } from './graph-contracts';
import { labelWidth, type Point } from './routing';

const graph = contractsGraph();
type Built = typeof graph;
type Box = Built['nodes'][number];
type Rect = { x1: number; y1: number; x2: number; y2: number };

const byId = new Map(graph.nodes.map((n) => [n.id, n]));
const rectOf = (node: Box): Rect => ({ x1: node.position.x, y1: node.position.y, x2: node.position.x + node.width!, y2: node.position.y + node.height! });
const overlaps = (a: Rect, b: Rect) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
const through = (a: Point, b: Point, r: Rect) => Math.min(a.x, b.x) < r.x2 - 1 && Math.max(a.x, b.x) > r.x1 + 1
  && Math.min(a.y, b.y) < r.y2 - 1 && Math.max(a.y, b.y) > r.y1 + 1;
const segments = (points: Point[]) => points.slice(1).map((b, i) => [points[i]!, b] as const);
const ends = (points: Point[]) => [points[0]!, points[points.length - 1]!];
const same = (p: Point, q: Point) => Math.abs(p.x - q.x) < 1 && Math.abs(p.y - q.y) < 1;
const cards = graph.nodes.filter((n) => n.data.kind !== 'boundary');
const boundaries = graph.nodes.filter((n) => n.data.kind === 'boundary');
const wires = graph.edges.map((e) => ({ id: e.id, text: String(e.label ?? ''), points: e.data!.route!.points, at: e.data!.route!.label }));
const labelRect = (at: Point, text: string): Rect => ({ x1: at.x - labelWidth(text) / 2, x2: at.x + labelWidth(text) / 2, y1: at.y - 9.5, y2: at.y + 9.5 });

/** Where a handle meets its box: a choice row's exact centre, or anywhere on the named side. */
function endOk(point: Point, node: Box, handle: string): boolean {
  const r = rectOf(node);
  const row = /^choice-(.+)-(in|out)$/.exec(handle);
  if (row) {
    const index = node.data.choices!.findIndex((c) => c.id === row[1]);
    return index >= 0 && point.x === (row[2] === 'in' ? r.x1 : r.x2) && point.y === r.y1 + choiceRowCenter(index);
  }
  const side = { in: 'left', 'left-out': 'left', out: 'right', 'right-in': 'right', 'top-in': 'top', 'top-out': 'top', 'bottom-in': 'bottom', 'bottom-out': 'bottom' }[handle];
  if (side === 'left' || side === 'right') {
    const x = side === 'left' ? r.x1 : r.x2;
    // A template-level wire on a side stays in the heading, clear of every choice row.
    const top = node.data.choices?.length ? r.y1 + TITLE_HEIGHT : r.y2;
    return point.x === x && point.y > r.y1 && point.y < top;
  }
  const y = side === 'top' ? r.y1 : r.y2;
  return point.y === y && point.x > r.x1 && point.x < r.x2;
}

describe('contracts authored wires', () => {
  it('run orthogonally from the handle they name, on a choice row only when the relation is about that choice', () => {
    for (const edge of graph.edges) {
      const { points } = edge.data!.route!;
      for (const [a, b] of segments(points)) expect((a.x === b.x) !== (a.y === b.y), edge.id).toBe(true);
      expect(endOk(points[0]!, byId.get(edge.source)!, edge.sourceHandle!), `${edge.id} leaves ${edge.sourceHandle}`).toBe(true);
      expect(endOk(points.at(-1)!, byId.get(edge.target)!, edge.targetHandle!), `${edge.id} enters ${edge.targetHandle}`).toBe(true);
      expect(edge.data?.hops, edge.id).toBeUndefined();
    }
  });

  it('never cross a card, its choice rows, or a group caption', () => {
    const captions = boundaries.map((n) => ({
      id: n.id, x1: n.position.x + 16, y1: n.position.y + 10, x2: n.position.x + 16 + n.data.label.length * CAPTION.charWidth, y2: n.position.y + CAPTION.bottom,
    }));
    for (const wire of wires) {
      for (const [a, b] of segments(wire.points)) {
        for (const card of cards) expect(through(a, b, rectOf(card)), `${wire.id} crosses ${card.id}`).toBe(false);
        for (const caption of captions) expect(through(a, b, caption), `${wire.id} crosses the ${caption.id} caption`).toBe(false);
      }
    }
  });

  it('keep unrelated wires on separate lines, with no end or bend touching another wire', () => {
    const found: string[] = [];
    for (const [index, a] of wires.entries()) {
      for (const b of wires.slice(index + 1)) {
        // Two relations from one choice leave it together; that shared port is their real junction.
        if (ends(a.points).some((p) => ends(b.points).some((q) => same(p, q)))) continue;
        for (const [a1, a2] of segments(a.points)) {
          for (const [b1, b2] of segments(b.points)) {
            const horizontal = a1.y === a2.y && b1.y === b2.y && a1.y === b1.y;
            const vertical = a1.x === a2.x && b1.x === b2.x && a1.x === b1.x;
            if (!horizontal && !vertical) continue;
            const axis = horizontal ? 'x' : 'y';
            const shared = Math.min(Math.max(a1[axis], a2[axis]), Math.max(b1[axis], b2[axis]))
              - Math.max(Math.min(a1[axis], a2[axis]), Math.min(b1[axis], b2[axis]));
            if (shared > -16) found.push(`${a.id}~${b.id} share or crowd a lane`);
          }
        }
        for (const [one, other] of [[a, b], [b, a]] as const) {
          for (const p of one.points) {
            for (const [s1, s2] of segments(other.points)) {
              const near = p.x >= Math.min(s1.x, s2.x) - 15 && p.x <= Math.max(s1.x, s2.x) + 15
                && p.y >= Math.min(s1.y, s2.y) - 15 && p.y <= Math.max(s1.y, s2.y) + 15;
              const parallelGap = s1.x === s2.x ? Math.abs(p.x - s1.x) : Math.abs(p.y - s1.y);
              if (near && parallelGap < 15) found.push(`${one.id} touches ${other.id}`);
            }
          }
        }
      }
    }
    expect(found).toEqual([]);
  });

  it('cross nowhere', () => {
    const crossings: string[] = [];
    for (const [index, a] of wires.entries()) {
      for (const b of wires.slice(index + 1)) {
        for (const [over, under] of [[a, b], [b, a]] as const) {
          for (const [h1, h2] of segments(over.points).filter(([p, q]) => p.y === q.y)) {
            for (const [v1, v2] of segments(under.points).filter(([p, q]) => p.x === q.x)) {
              const x = v1.x; const y = h1.y;
              if (x > Math.min(h1.x, h2.x) && x < Math.max(h1.x, h2.x) && y > Math.min(v1.y, v2.y) && y < Math.max(v1.y, v2.y)) {
                crossings.push(`${a.id} x ${b.id} at ${x},${y}`);
              }
            }
          }
        }
      }
    }
    expect(crossings).toEqual([]);
  });

  it('place every label on its own wire, clear of cards, captions, other labels and other wires', () => {
    const captions = boundaries.map((n) => ({
      x1: n.position.x + 16, y1: n.position.y + 10, x2: n.position.x + 16 + n.data.label.length * CAPTION.charWidth, y2: n.position.y + CAPTION.bottom,
    }));
    const labels = wires.filter((w) => w.text).map((w) => ({ ...w, rect: labelRect(w.at, w.text) }));
    for (const [index, label] of labels.entries()) {
      const onOwn = segments(label.points).some(([p, q]) => label.at.x >= Math.min(p.x, q.x) && label.at.x <= Math.max(p.x, q.x)
        && label.at.y >= Math.min(p.y, q.y) && label.at.y <= Math.max(p.y, q.y));
      expect(onOwn, `${label.id} label sits on its wire`).toBe(true);
      for (const other of labels.slice(index + 1)) expect(overlaps(label.rect, other.rect), `${label.id} and ${other.id}`).toBe(false);
      for (const card of cards) expect(overlaps(label.rect, rectOf(card)), `${label.id} covers ${card.id}`).toBe(false);
      for (const caption of captions) expect(overlaps(label.rect, caption), `${label.id} covers a caption`).toBe(false);
      for (const wire of wires.filter((w) => w.id !== label.id)) {
        for (const [p, q] of segments(wire.points)) {
          const hit = Math.min(p.x, q.x) <= label.rect.x2 && label.rect.x1 <= Math.max(p.x, q.x)
            && Math.min(p.y, q.y) <= label.rect.y2 && label.rect.y1 <= Math.max(p.y, q.y);
          expect(hit, `${label.id} label crosses ${wire.id}`).toBe(false);
        }
      }
    }
  });
});
