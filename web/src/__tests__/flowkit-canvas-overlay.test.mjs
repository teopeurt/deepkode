// Overlay/highlight tests for web/src/flowkit-canvas/overlay.mjs (normalized
// FlowRunOverlay only — no status-string regexes, no host names). Run:
// mise exec -- node --test <file>
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRunOverlay } from '../flowkit-canvas/overlay.mjs';
import { buildFlowGraph } from '../flowkit-canvas/graph.mjs';

const GRAPH = buildFlowGraph(
  {
    id: 'g',
    version: 1,
    initialStage: 'a',
    stages: {
      a: { entry: [{ kind: 'system', ref: 'r' }], actions: { go: { to: 'b' }, abort: { to: 'bad' } } },
      b: { entry: [{ kind: 'system', ref: 'r' }], actions: { done: { to: 'good' } } },
      good: { final: true },
      bad: { final: true },
    },
  },
  { extension: { id: 'x', classifyStage: (sid) => ({ variant: sid === 'bad' ? 'failure' : 'success' }) } },
);

const node = (result, id) => result.nodes.find((n) => n.id === id);
const edge = (result, id) => result.edges.find((e) => e.id === id);

test('running overlay highlights the active stage nodes and their edges only', () => {
  const result = applyRunOverlay(GRAPH.nodes, GRAPH.edges, { status: 'running', activeStageIds: ['b'] });
  assert.equal(node(result, 'b').data.highlight, 'active');
  assert.equal(node(result, 'a').data.highlight, null);
  assert.equal(node(result, 'good').data.highlight, null);
  assert.equal(edge(result, 'e-a-go').data.highlight, 'active');
  assert.equal(edge(result, 'e-a-abort').data.highlight, null, 'edges away from the active node stay dark');
  assert.equal(edge(result, 'e-b-done').data.highlight, 'active');
});

test('succeeded status activates success terminals; failed/cancelled activate failure terminals', () => {
  const ok = applyRunOverlay(GRAPH.nodes, GRAPH.edges, { status: 'succeeded', activeStageIds: ['good'] });
  assert.equal(node(ok, 'good').data.highlight, 'active');
  assert.equal(node(ok, 'bad').data.highlight, null);

  const bad = applyRunOverlay(GRAPH.nodes, GRAPH.edges, { status: 'failed', activeStageIds: ['a'] });
  assert.equal(node(bad, 'bad').data.highlight, 'active');
  assert.equal(node(bad, 'good').data.highlight, null);
  assert.equal(node(bad, 'a').data.highlight, 'active', 'the failing stage stays highlighted too');

  const cancelled = applyRunOverlay(GRAPH.nodes, GRAPH.edges, { status: 'cancelled' });
  assert.equal(node(cancelled, 'bad').data.highlight, 'active');
  assert.equal(node(cancelled, 'a').data.highlight, null);
});

test('activeNodeIds are honored directly; unknown statuses are inert; empty overlay clears', () => {
  const direct = applyRunOverlay(GRAPH.nodes, GRAPH.edges, { status: 'whatever', activeNodeIds: ['a'] });
  assert.equal(node(direct, 'a').data.highlight, 'active');
  assert.equal(node(direct, 'b').data.highlight, null);

  const inert = applyRunOverlay(GRAPH.nodes, GRAPH.edges, { status: 'queued' });
  assert.ok(inert.nodes.every((n) => n.data.highlight === null));

  const cleared = applyRunOverlay(GRAPH.nodes, GRAPH.edges, null);
  assert.ok(cleared.nodes.every((n) => n.data.highlight === null));
  assert.ok(cleared.edges.every((e) => e.data.highlight === null));
});

test('overlay clones nodes/edges (input not mutated) and keeps other data fields', () => {
  const nodes = GRAPH.nodes.map((n) => ({ ...n, data: { ...n.data } }));
  const edges = GRAPH.edges.map((e) => ({ ...e, data: { ...e.data } }));
  const originalTitle = GRAPH.nodes.find((n) => n.id === 'a').data.title;
  const result = applyRunOverlay(nodes, edges, { status: 'running', activeStageIds: ['a'] });
  assert.notEqual(result.nodes, nodes);
  assert.equal(node(result, 'a').data.title, originalTitle);
  assert.equal(node(result, 'a').data.stageId, 'a');
  assert.equal(edge(result, 'e-a-go').label, 'go');
  assert.equal(edge(result, 'e-a-go').data.fromStageId, 'a');
});
