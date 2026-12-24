// Deepkode parity tests: the generic FlowKit canvas modules
// (web/src/flowkit-canvas/) + the Deepkode host extension
// (web/src/views/deepkodeFlowExtension.mjs) must reproduce the semantic graph
// and behaviors of the retired web/src/views/workflowGraph.mjs: the 7-node
// flow (triage → assess → plan → branches → synthesize → done/failed), the
// bounded assess self-loop, failure/SLA edges, saved/default layout,
// stage-id adaptation, run highlighting and failure-reason extraction.
// Run: cd deepkode-flowkit/web && mise exec -- node --test src/__tests__/workflow-graph.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildFlowGraph, LOOP_SOURCE_HANDLE, LOOP_TARGET_HANDLE } from '../flowkit-canvas/graph.mjs';
import { applyRunOverlay } from '../flowkit-canvas/overlay.mjs';
import {
  deepkodeFlowExtension,
  failureReasonOf,
  overlayFromRun,
} from '../views/deepkodeFlowExtension.mjs';

const DEFAULT_DEFINITION = JSON.parse(
  readFileSync(new URL('../../../dsh/rc3/workflows/deepkode-engineering.flow.json', import.meta.url), 'utf8'),
);

const build = (definition = DEFAULT_DEFINITION, layout) =>
  buildFlowGraph(definition, { layout, extension: deepkodeFlowExtension });

const byId = (nodes, id) => {
  const n = nodes.find((x) => x.id === id);
  assert.ok(n, `node '${id}' should exist`);
  return n;
};

test('buildFlowGraph + deepkode extension renders the semantic flow nodes for the default definition', () => {
  const { nodes, edges, warnings } = build();
  const ids = nodes.map((n) => n.id);
  assert.deepEqual(
    ids.sort(),
    ['assess', 'done', 'execute:branches', 'execute:plan', 'execute:synthesize', 'failed', 'triage'],
  );
  assert.equal(byId(nodes, 'triage').type, 'stage');
  assert.equal(byId(nodes, 'execute:plan').type, 'phase');
  assert.equal(byId(nodes, 'execute:synthesize').type, 'phase');
  assert.equal(byId(nodes, 'execute:branches').type, 'phase');
  // Orchestrate phases carry the execute group label
  assert.equal(byId(nodes, 'execute:branches').data.group, 'execute');
  assert.equal(byId(nodes, 'done').type, 'terminal');
  assert.equal(byId(nodes, 'done').data.variant, 'success');
  assert.equal(byId(nodes, 'failed').type, 'terminal');
  assert.equal(byId(nodes, 'failed').data.variant, 'failure');
  assert.ok(edges.length >= 6);
  assert.ok(warnings.length === 0, JSON.stringify(warnings));
});

test('the assess self-loop edge is bounded, labelled, and wired to two right-side handles', () => {
  const { nodes, edges } = build();
  const loop = edges.find((e) => e.kind === 'loop');
  assert.ok(loop, 'loop edge should exist');
  assert.equal(loop.source, 'assess');
  assert.equal(loop.target, 'assess');
  assert.equal(loop.sourceHandle, LOOP_SOURCE_HANDLE);
  assert.equal(loop.targetHandle, LOOP_TARGET_HANDLE);
  assert.match(loop.label, /revise/);
  assert.match(loop.label, /bounded/);
  // The assess node requests the two extra right-side handles
  assert.equal(byId(nodes, 'assess').data.loop, true);
  // The assess node entry line carries its handler refs
  assert.match(byId(nodes, 'assess').data.entry, /assess_code/);
  assert.match(byId(nodes, 'assess').data.entry, /routeAssess/);
});

test('flow and failure edges derive from stage actions; the SLA escalation augments its action edge', () => {
  const { edges } = build();
  const edge = (source, target) => edges.find((e) => e.source === source && e.target === target);

  // triage → assess (proceed), assess → execute:plan (proceed → phase entry)
  assert.equal(edge('triage', 'assess').kind, 'flow');
  assert.equal(edge('triage', 'assess').label, 'proceed');
  assert.equal(edge('assess', 'execute:plan').kind, 'flow');

  // phase chain: plan → branches → synthesize
  assert.ok(edges.some((e) => e.kind === 'phase' && e.source === 'execute:plan' && e.target === 'execute:branches'));
  assert.ok(edges.some((e) => e.kind === 'phase' && e.source === 'execute:branches' && e.target === 'execute:synthesize'));

  // synthesize (execute exit) → done labelled complete
  const complete = edge('execute:synthesize', 'done');
  assert.ok(complete);
  assert.equal(complete.label, 'complete');
  assert.equal(complete.kind, 'flow');

  // failure edges into the failed terminal
  const reject = edge('triage', 'failed');
  const block = edge('assess', 'failed');
  const fail = edge('execute:synthesize', 'failed');
  assert.equal(reject.kind, 'failure');
  assert.equal(reject.label, 'reject');
  assert.equal(block.kind, 'failure');
  assert.equal(block.label, 'block');
  assert.equal(fail.kind, 'failure');
  // execute.sla.escalate.action === 'fail' → SLA marker on the same edge
  assert.match(fail.label, /fail/);
  assert.match(fail.label, /SLA/);
});

test('default layout is left-to-right; saved layout positions win; invalid layout entries are ignored', () => {
  const { nodes, edges } = build(DEFAULT_DEFINITION, {});
  const x = (id) => byId(nodes, id).position.x;
  assert.ok(x('triage') < x('assess'), 'triage left of assess');
  assert.ok(x('assess') < x('execute:plan'), 'assess left of plan');
  assert.ok(x('execute:plan') < x('execute:branches'), 'plan left of branches');
  assert.ok(x('execute:branches') < x('execute:synthesize'), 'branches left of synthesize');
  assert.ok(x('execute:synthesize') < x('done'), 'synthesize left of done');
  // done/failed share the last column; failed sits below done
  const done = byId(nodes, 'done');
  const failed = byId(nodes, 'failed');
  assert.equal(done.position.x, failed.position.x);
  assert.ok(failed.position.y !== done.position.y);
  // the loop edge is anchorable in both layouts
  assert.ok(edges.some((e) => e.kind === 'loop'));

  // saved layout positions win over defaults; non-finite entries fall back
  const saved = {
    assess: { x: 555, y: -40 },
    triage: { x: Number.NaN, y: 0 },
    done: { x: Infinity, y: 1 },
  };
  const laid = build(DEFAULT_DEFINITION, saved).nodes;
  assert.deepEqual(byId(laid, 'assess').position, { x: 555, y: -40 });
  assert.ok(byId(laid, 'triage').position.x !== Number.NaN, 'invalid triage entry falls back to default');
  assert.ok(byId(laid, 'done').position.x !== Infinity, 'invalid done entry falls back to default');
});

test('the builder + extension adapt when stage ids/targets change (renamed orchestrate stage)', () => {
  const def = JSON.parse(JSON.stringify(DEFAULT_DEFINITION));
  def.initialStage = 'screen';
  delete def.stages.triage;
  def.stages.screen = { ...DEFAULT_DEFINITION.stages.triage, actions: { pass: { to: 'assess' }, reject: { to: 'failed' } } };
  def.stages.build = { ...DEFAULT_DEFINITION.stages.execute, entry: [{ kind: 'orchestrate', ref: 'engineering', gate: 'auto', decide: 'allTasksCompleted' }] };
  def.stages.assess.actions.proceed.to = 'build';
  def.stages.assess.actions.block.to = 'failed';

  const { nodes, edges } = build(def);
  assert.ok(byId(nodes, 'screen'));
  assert.ok(byId(nodes, 'build:plan'));
  assert.ok(byId(nodes, 'build:branches'));
  assert.ok(byId(nodes, 'build:synthesize'));
  assert.ok(byId(nodes, 'build:synthesize').data.group === 'build');
  assert.ok(edges.some((e) => e.source === 'screen' && e.target === 'assess' && e.label === 'pass'));
  assert.ok(edges.some((e) => e.source === 'assess' && e.target === 'build:plan'));
  assert.ok(edges.some((e) => e.source === 'screen' && e.target === 'failed' && e.kind === 'failure'));
  // the SLA escalation followed the renamed orchestrate stage
  assert.ok(edges.some((e) => e.source === 'build:synthesize' && e.kind === 'failure' && /SLA/.test(e.label)));
});

test('applyRunOverlay + overlayFromRun mark the active stage nodes/edges and terminal outcomes', () => {
  const { nodes, edges } = build();
  const highlight = (stage, status) =>
    applyRunOverlay(nodes, edges, overlayFromRun({ status, stage }, DEFAULT_DEFINITION));

  // Active assess stage: assess highlighted, its edges highlighted, others untouched
  const assessing = highlight('assess', 'Running');
  assert.equal(byId(assessing.nodes, 'assess').data.highlight, 'active');
  assert.equal(byId(assessing.nodes, 'triage').data.highlight, null);
  const assessEdges = assessing.edges.filter((e) => e.source === 'assess' || e.target === 'assess');
  assert.ok(assessEdges.length > 0);
  assert.ok(assessEdges.every((e) => e.data.highlight === 'active'));
  assert.equal(assessing.edges.find((e) => e.id === 'e-triage-proceed').data.highlight, 'active');
  assert.equal(assessing.edges.find((e) => e.id === 'e-execute-complete').data.highlight, null);

  // Completed run: done terminal highlighted
  const completed = highlight('done', 'Completed');
  assert.equal(byId(completed.nodes, 'done').data.highlight, 'active');
  assert.equal(byId(completed.nodes, 'failed').data.highlight, null);

  // Failed run: the failed terminal AND the failing stage's nodes stay highlighted
  const failedRun = highlight('execute', 'Failed');
  assert.equal(byId(failedRun.nodes, 'failed').data.highlight, 'active');
  assert.equal(byId(failedRun.nodes, 'execute:synthesize').data.highlight, 'active');

  // no stage/run → nothing highlighted
  const noRun = applyRunOverlay(nodes, edges, overlayFromRun(null));
  assert.ok(noRun.nodes.every((n) => n.data.highlight === null));
  const noStage = highlight(null, 'Running');
  assert.ok(noStage.nodes.every((n) => n.data.highlight === null));
});

test('overlayFromRun normalizes Deepkode run statuses without scanning stage names', () => {
  assert.equal(overlayFromRun({ status: 'Running', stage: 'assess' }).status, 'running');
  assert.deepEqual(overlayFromRun({ status: 'Running', stage: 'assess' }).activeStageIds, ['assess']);
  assert.equal(overlayFromRun({ status: 'Completed', stage: 'done' }).status, 'succeeded');
  assert.equal(overlayFromRun({ status: 'Failed', stage: 'execute' }).status, 'failed');
  assert.equal(overlayFromRun({ status: 'Cancelled', stage: 'triage' }).status, 'cancelled');
  // unknown/garbage statuses are inert (no regex on stage names in the generic overlay)
  assert.equal(overlayFromRun({ status: 'NewStatusTomorrow', stage: 'triage' }).status, 'running');
  assert.equal(overlayFromRun(null), null);
});

test('failureReasonOf prefers the kernel_failed history data message and falls back to run.error', () => {
  const historyRun = {
    status: 'Failed',
    history: [
      { type: 'kernel.system_step', data: { message: 'triage ok' } },
      { type: 'kernel_failed', data: { message: 'kernel failed: assess_code provider 500' } },
    ],
  };
  assert.equal(failureReasonOf(historyRun), 'kernel failed: assess_code provider 500');

  // kind-style entries and events arrays are scanned too
  assert.equal(
    failureReasonOf({ events: [{ kind: 'kernel_failed', data: { error: 'budget exhausted' } }] }),
    'budget exhausted',
  );
  // string data
  assert.equal(failureReasonOf({ history: [{ name: 'kernel_failed', data: 'no work available' }] }), 'no work available');
  // fallback: top-level error
  assert.equal(failureReasonOf({ status: 'Failed', error: 'orphaned: FlowKit executor lost run wf-1' }), 'orphaned: FlowKit executor lost run wf-1');
  // non-failing / non-object runs
  assert.equal(failureReasonOf({ status: 'Running' }), null);
  assert.equal(failureReasonOf(null), null);
});
