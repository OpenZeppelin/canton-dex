import { describe, expect, it } from 'vitest';
import { layerIds } from './content';
import { buildGraph } from './graph';

const views = ['system', ...layerIds];
const render = (view = 'system') => buildGraph(view);

describe('architecture structure', () => {
  it('has connected boxes and valid ports in every view', () => {
    for (const view of views) {
      const graph = render(view);
      const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
      expect(nodes.size, `${view}: duplicate box IDs`).toBe(graph.nodes.length);
      expect(new Set(graph.edges.map((e) => e.id)).size, `${view}: duplicate wire IDs`).toBe(graph.edges.length);
      expect(graph.edges.length, `${view}: missing arrows`).toBeGreaterThan(0);
      for (const edge of graph.edges) {
        for (const [id, handle] of [[edge.source, edge.sourceHandle], [edge.target, edge.targetHandle]]) {
          const node = nodes.get(id!);
          expect(node, `${view}: ${edge.id} has missing endpoint ${id}`).toBeDefined();
          if (handle?.startsWith('choice-')) {
            const choice = handle.replace(/^choice-/, '').replace(/-(in|out)$/, '');
            expect(node!.data.choices?.some((c) => c.id === choice), `${view}: wrong choice owner ${choice}`).toBe(true);
          }
        }
      }
    }
  });
});

describe('system overview layout', () => {
  it('places every system box without overlaps', () => {
    const boxes = render().nodes.filter((n) => n.data.kind !== 'boundary' && n.zIndex !== -1);
    for (const [index, a] of boxes.entries()) {
      for (const b of boxes.slice(index + 1)) {
        const apart = a.position.x + a.width! <= b.position.x || b.position.x + b.width! <= a.position.x
          || a.position.y + a.height! <= b.position.y || b.position.y + b.height! <= a.position.y;
        expect(apart, `${a.id} overlaps ${b.id}`).toBe(true);
      }
    }
  });
});
