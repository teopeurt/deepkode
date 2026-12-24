// Generic graph-builder tests for web/src/flowkit-canvas/graph.mjs (no host
// extension required — arbitrary FlowKit definitions, custom extensions,
// structural self-loops, SLA annotation, extension expansion validation,
// saved/invalid/deterministic layout, global actions). Run:
// mise exec -- node --test <file>
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFlowGraph,
  LOOP_SOURCE_HANDLE,
  LOOP_TARGET_HANDLE,
} from '../flowkit-canvas/graph.mjs';

const GENERIC = {
  id: 'custom-flow',
  version: 2,
  initialStage: 'start',
  actions: { boost: { to: 'work', kind: 'signal' } },
  stages: {
    start: {
      entry: [{ kind: 'system', ref: 's1' }],
      actions: { go: { to: 'work' }, stop: { to: 'halt' } },
    },
    work: {
      steady: true,
      pendingRole: 'agent',
      entry: [{ kind: 'ai', ref: 'a1' }],
      actions: { revise: { to: 'work' }, finish: { to: 'halt' } },
      sla: { after: '2h', escalate: { action: 'revise' } },
    },
    halt: { final: true },
  },
};

const byId = (nodes, id) => {
  const n = nodes.find((x) => x.id === id);
  assert.ok(n, `node '${id}' should exist`);
  return n;
};

test('generic default: one node per stage, neutral terminals, action/loop edges, no regexes', () => {
  const { nodes, edges, warnings } = buildFlowGraph(GENERIC);
  assert.deepEqual(nodes.map((n) => n.id).sort(), ['halt', 'start', 'work']);
  assert.equal(byId(nodes, 'start').type, 'stage');
  assert.equal(byId(nodes, 'work').type, 'stage');
  assert.equal(byId(nodes, 'halt').type, 'terminal');
  // Terminal classification is extension-provided: generic default is neutral
  assert.equal(byId(nodes, 'halt').data.variant, 'neutral');
  // Structural self-loop: label '<action> · loop', dedicated handles, data flag
  const loop = edges.find((e) => e.kind === 'loop');
  assert.ok(loop, 'loop edge should exist');
  assert.equal(loop.source, 'work');
  assert.equal(loop.target, 'work');
  assert.equal(loop.sourceHandle, LOOP_SOURCE_HANDLE);
  assert.equal(loop.targetHandle, LOOP_TARGET_HANDLE);
  // SLA escalation references 'revise' → the loop wire carries the SLA marker
  assert.equal(loop.label, 'revise · loop · SLA');
  assert.equal(byId(nodes, 'work').data.loop, true);
  // Flow edges from actions; target terminal is neutral so stop stays 'flow'
  assert.equal(edges.find((e) => e.id === 'e-start-go').label, 'go');
  assert.equal(edges.find((e) => e.id === 'e-start-stop').kind, 'flow');
  assert.equal(edges.find((e) => e.id === 'e-start-stop').target, 'halt');
  // SLA augmentation lands on the referenced action edge (here: the loop wire)
  assert.match(edges.find((e) => e.id === 'e-work-revise').label, /SLA/);
  // Node metadata: entry refs joined without kind prefix + pendingRole/steady/sla
  const work = byId(nodes, 'work').data;
  assert.equal(work.entry, 'a1');
  assert.equal(work.pendingRole, 'agent');
  assert.equal(work.steady, true);
  assert.equal(work.sla, '2h');
  // failure variant is NOT inferred from stage ids in generic mode
  assert.ok(warnings.length === 0, `unexpected warnings: ${JSON.stringify(warnings)}`);
});

test('extension classifyStage drives terminal variants and failure edges without id regexes', () => {
  const ext = {
    id: 'host-x',
    classifyStage: (sid, stage) => (stage?.final === true ? { variant: sid === 'weird' ? 'failure' : 'success' } : undefined),
  };
  const def = JSON.parse(JSON.stringify(GENERIC));
  delete def.stages.halt;
  def.stages.weird = { final: true };
  def.stages.finish = { final: true };
  def.stages.start.actions.stop.to = 'weird';
  def.stages.work.actions.finish.to = 'finish';
  const { edges, nodes } = buildFlowGraph(def, { extension: ext });
  assert.equal(byId(nodes, 'weird').data.variant, 'failure');
  assert.equal(byId(nodes, 'finish').data.variant, 'success');
  assert.equal(edges.find((e) => e.id === 'e-start-stop').kind, 'failure');
  assert.equal(edges.find((e) => e.id === 'e-work-finish').kind, 'flow');
});

test('extension classifyStage label overrides node title', () => {
  const ext = { id: 'x', classifyStage: () => ({ variant: 'neutral', label: 'All done' }) };
  const { nodes } = buildFlowGraph(GENERIC, { extension: ext });
  assert.equal(byId(nodes, 'halt').data.title, 'All done');
  assert.equal(byId(nodes, 'start').data.title, 'All done');
});

test('extension expandStage replaces the stage and routes actions through entry/exit nodes', () => {
  const ext = {
    id: 'x',
    expandStage: (sid) => (sid !== 'work' ? null : {
      entryNodeId: `${sid}:alpha`,
      exitNodeId: `${sid}:beta`,
      nodes: [
        { id: `${sid}:alpha`, title: 'alpha', data: { index: 0 } },
        { id: `${sid}:beta`, title: 'beta' },
      ],
      edges: [{ id: `${sid}:chain`, source: `${sid}:alpha`, target: `${sid}:beta`, kind: 'phase' }],
    }),
  };
  const def = JSON.parse(JSON.stringify(GENERIC));
  def.initialStage = 'start';
  const { nodes, edges, warnings } = buildFlowGraph(def, { extension: ext });
  assert.deepEqual(nodes.map((n) => n.id).sort(), ['halt', 'start', 'work:alpha', 'work:beta']);
  assert.equal(byId(nodes, 'work:alpha').type, 'phase');
  assert.equal(byId(nodes, 'work:beta').type, 'phase');
  // incoming actions target the expansion entry; outgoing originate at the exit
  assert.equal(edges.find((e) => e.id === 'e-start-go').target, 'work:alpha');
  assert.equal(edges.find((e) => e.id === 'e-work-finish').source, 'work:beta');
  // expanded self-loop: exit → entry, no special handles (different visual nodes)
  const loop = edges.find((e) => e.kind === 'loop');
  assert.equal(loop.source, 'work:beta');
  assert.equal(loop.target, 'work:alpha');
  assert.equal(loop.sourceHandle, undefined);
  assert.equal(loop.targetHandle, undefined);
  // phase chain edges come from the extension
  assert.ok(edges.some((e) => e.id === 'work:chain' && e.kind === 'phase'));
  // layout participates: alpha before beta, start before alpha, beta before halt
  const x = (id) => byId(nodes, id).position.x;
  assert.ok(x('start') < x('work:alpha') && x('work:alpha') < x('work:beta') && x('work:beta') < x('halt'));
  assert.ok(warnings.length === 0, JSON.stringify(warnings));
});

test('expansion node kind maps: phase default, extension explicit', () => {
  const ext = {
    id: 'x',
    expandStage: (sid) => ({
      entryNodeId: `${sid}:a`,
      exitNodeId: `${sid}:a`,
      nodes: [
        { id: `${sid}:a`, title: 'one' },
        { id: `${sid}:b`, title: 'two', kind: 'extension' },
      ],
      edges: [],
    }),
  };
  const def = JSON.parse(JSON.stringify({ id: 'z', version: 1, initialStage: 'solo', stages: { solo: { entry: [{ kind: 'system', ref: 'r' }], actions: {} }, other: { final: true } } }));
  def.stages.solo.actions.loop = { to: 'solo' };
  const { nodes } = buildFlowGraph(def, { extension: ext });
  assert.equal(byId(nodes, 'solo:a').type, 'phase');
  assert.equal(byId(nodes, 'solo:b').type, 'extension');
  // group defaults to the stage id (UI kicker '<group> · phase')
  assert.equal(byId(nodes, 'solo:b').data.group, 'solo');
});

test('invalid expansions emit warnings and fall back to the single stage node', () => {
  const calls = [];
  const ext = {
    id: 'x',
    expandStage: (sid) => {
      calls.push(sid);
      if (sid === 'work') return { entryNodeId: 'start', exitNodeId: 'work', nodes: [{ id: 'start', title: 'collision' }] };
      if (sid === 'start') return { entryNodeId: 'missing', exitNodeId: 'missing', nodes: [{ id: 'ok', title: 'ok' }] };
      return null;
    },
  };
  const { nodes, warnings } = buildFlowGraph(GENERIC, { extension: ext });
  assert.ok(byId(nodes, 'work'), 'collision expansion falls back to the stage node');
  assert.ok(byId(nodes, 'start'), 'bad entryNodeId expansion falls back to the stage node');
  assert.equal(nodes.filter((n) => n.id === 'ok').length, 0, 'invalid expansion contributes no nodes');
  const codes = warnings.map((w) => w.code);
  assert.ok(codes.includes('FLOWKIT_EXPANSION_INVALID'), JSON.stringify(warnings));
  assert.ok(warnings.every((w) => typeof w.stageId === 'string' && w.message.length > 0));
});

test('global actions are returned as metadata descriptors, never as edges', () => {
  const { globalActions, edges } = buildFlowGraph(GENERIC);
  assert.equal(globalActions.length, 1);
  assert.equal(globalActions[0].name, 'boost');
  assert.equal(globalActions[0].to, 'work');
  assert.ok(!edges.some((e) => e.id === 'e-boost'), 'global actions never render as edges');
});

test('saved layout wins, invalid entries fall back to the deterministic layout', () => {
  const saved = { work: { x: 555, y: -40 }, start: { x: Number.NaN, y: 0 }, halt: { x: Infinity, y: 1 } };
  const { nodes } = buildFlowGraph(GENERIC, { layout: saved });
  assert.deepEqual(byId(nodes, 'work').position, { x: 555, y: -40 });
  assert.ok(Number.isFinite(byId(nodes, 'start').position.x), 'invalid entry falls back');
  assert.ok(Number.isFinite(byId(nodes, 'halt').position.x), 'invalid entry falls back');
});

test('deterministic layered layout: relaxation, terminals share the last column, determinism', () => {
  const def = {
    id: 'c',
    version: 1,
    initialStage: 'a',
    stages: {
      a: { entry: [{ kind: 'system', ref: 'r' }], actions: { next: { to: 'b' } } },
      b: { entry: [{ kind: 'system', ref: 'r' }], actions: { next: { to: 'c' }, skip: { to: 'd' } } },
      c: { final: true },
      d: { final: true },
    },
  };
  const { nodes } = buildFlowGraph(def, { layout: {} });
  const x = (id) => byId(nodes, id).position.x;
  assert.ok(x('a') < x('b'), 'a left of b');
  // terminals share the last column and stack vertically
  const terminals = nodes.filter((n) => n.type === 'terminal');
  assert.equal(terminals.length, 2);
  assert.deepEqual([...new Set(terminals.map((n) => n.position.x))].length, 1);
  assert.ok(terminals[0].position.y !== terminals[1].position.y);
  assert.ok(x('b') < terminals[0].position.x, 'terminals sit right of reached columns');
  // determinism: same input, same output
  const again = buildFlowGraph(def, { layout: {} });
  assert.deepEqual(again.nodes.map((n) => [n.id, n.position]), nodes.map((n) => [n.id, n.position]));
});

test('deterministic layout: self-loops ignored; unreachable stages trail; every node gets a finite position', () => {
  const def = {
    id: 'cy',
    version: 1,
    initialStage: 'a',
    stages: {
      a: { entry: [{ kind: 'system', ref: 'r' }], actions: { toB: { to: 'b' }, toC: { to: 'c' } } },
      b: { entry: [{ kind: 'system', ref: 'r' }], actions: { back: { to: 'b' }, next: { to: 'c' } } },
      c: { entry: [{ kind: 'system', ref: 'r' }], actions: {} },
      orphan: { entry: [{ kind: 'system', ref: 'r' }], actions: { noop: { to: 'z' } } },
      z: { entry: [{ kind: 'system', ref: 'r' }], actions: {} },
    },
  };
  const { nodes, warnings } = buildFlowGraph(def, { layout: {} });
  assert.ok(warnings.length === 0);
  for (const n of nodes) {
    assert.ok(Number.isFinite(n.position.x) && Number.isFinite(n.position.y), `${n.id} has a finite position`);
  }
  const x = (id) => byId(nodes, id).position.x;
  // the relaxed flow columns: reachable chain lands left of the unreachable trail
  assert.ok(x('a') <= x('b') && x('b') <= x('c'));
  assert.ok(x('c') < x('orphan'), 'unreachable stages trail the reached columns');
  assert.ok(x('orphan') <= x('z'), 'unreachable trail is sequential');
});

test('SLA never invents an edge and annotateEdge can reword loop labels', () => {
  const ext = {
    id: 'x',
    annotateEdge: (edge, ctx) =>
      edge.kind === 'loop' ? { label: `${ctx.actionName} · bounded loop` } : undefined,
  };
  const { edges } = buildFlowGraph(GENERIC, { extension: ext });
  const loop = edges.find((e) => e.id === 'e-work-revise');
  assert.equal(loop.label, 'revise · bounded loop · SLA');
  // non-loop edges untouched
  assert.equal(edges.find((e) => e.id === 'e-start-go').label, 'go');
});
