// Deepkode Board: pure workflow board column projection (web/src/views/workflowBoard.mjs).
// Run: cd deepkode-flowkit/web && mise exec -- node --test src/__tests__/workflow-board.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardColumns, canRetryWorkflow, workflowPill } from '../views/workflowBoard.mjs';

test('a completed lifecycle ending in failed is retryable, but success and active runs are not', () => {
  assert.equal(canRetryWorkflow('Completed', 'failed'), true);
  assert.equal(canRetryWorkflow('Failed', 'triage'), true);
  assert.equal(canRetryWorkflow('Completed', 'done'), false);
  assert.equal(canRetryWorkflow('Running', 'failed'), false);
});

const definition = (stageIds) => ({ stages: Object.fromEntries(stageIds.map((id) => [id, {}])) });
const card = (id, extra = {}) => ({ id, title: id, executions: {}, ...extra });
const wf = (stage) => ({ run_id: 'wf-' + stage, status: 'Completed', stage });

const ids = (columns) => columns.map((c) => c.id);
const column = (columns, id) => columns.find((c) => c.id === id);

test('columns are ordered from the workflow definition stages', () => {
  const cols = boardColumns(definition(['triage', 'assess', 'execute', 'done']), []);
  assert.deepEqual(ids(cols).slice(0, 4), ['triage', 'assess', 'execute', 'done']);
  assert.equal(column(cols, 'triage').label, 'triage');
  assert.equal(cols[cols.length - 1].label, 'No workflow');
});

test('a workflow card lands in its stage column, preserving insertion order', () => {
  const cols = boardColumns(definition(['triage', 'assess']), [
    card('c1', { workflow: wf('triage') }),
    card('c2', { workflow: wf('assess') }),
    card('c3', { workflow: wf('triage') }),
  ]);
  assert.deepEqual(column(cols, 'triage').cards.map((c) => c.id), ['c1', 'c3']);
  assert.deepEqual(column(cols, 'assess').cards.map((c) => c.id), ['c2']);
});

test('unknown or empty stage goes to Other stages, sorted by stage', () => {
  const cols = boardColumns(definition(['triage']), [
    card('z', { workflow: wf('zeta') }),
    card('a', { workflow: wf('alpha') }),
    card('e', { workflow: wf('') }),
  ]);
  const other = column(cols, 'other');
  assert.ok(other, 'Other stages column should exist');
  assert.equal(other.label, 'Other stages');
  assert.deepEqual(other.cards.map((c) => c.id), ['e', 'a', 'z']);
  assert.equal(column(cols, 'triage').cards.length, 0);
});

test('non-workflow cards go to the trailing No workflow column', () => {
  const cols = boardColumns(definition(['triage']), [
    card('n1', { workflow: null }),
    card('n2'),
    card('n3', { workflow: undefined }),
    card('w', { workflow: wf('triage') }),
  ]);
  const last = cols[cols.length - 1];
  assert.equal(last.label, 'No workflow');
  assert.deepEqual(last.cards.map((c) => c.id), ['n1', 'n2', 'n3']);
});

test('no card is dropped across empty or missing definitions', () => {
  const cards = [
    card('t', { workflow: wf('triage') }),
    card('u', { workflow: wf('unknown') }),
    card('e', { workflow: wf('') }),
    card('n', { workflow: null }),
  ];
  for (const def of [null, undefined, {}, { stages: {} }, { stages: [] }]) {
    const cols = boardColumns(def, cards);
    const seen = cols.flatMap((c) => c.cards.map((c2) => c2.id));
    assert.equal(seen.length, cards.length, `definition ${JSON.stringify(def)} dropped a card`);
    assert.deepEqual(seen.slice().sort(), ['e', 'n', 't', 'u']);
  }
});

test('missing definition falls back to a single No workflow column without workflow cards', () => {
  for (const def of [null, undefined, {}, { stages: {} }]) {
    const cols = boardColumns(def, [card('a'), card('b', { workflow: null })]);
    assert.equal(cols.length, 1);
    assert.equal(cols[0].label, 'No workflow');
    assert.deepEqual(cols[0].cards.map((c) => c.id), ['a', 'b']);
  }
});

test('stage order is preserved regardless of card insertion order', () => {
  const cols = boardColumns(definition(['triage', 'assess', 'execute']), [
    card('c3', { workflow: wf('execute') }),
    card('c2', { workflow: wf('assess') }),
    card('c1', { workflow: wf('triage') }),
  ]);
  assert.deepEqual(ids(cols), ['triage', 'assess', 'execute', 'no-workflow']);
});

test('cards may be passed as a dictionary keyed by id', () => {
  const cols = boardColumns(definition(['triage']), {
    b: card('b', { workflow: wf('triage') }),
    a: card('a', { workflow: wf('triage') }),
  });
  assert.deepEqual(column(cols, 'triage').cards.map((c) => c.id), ['b', 'a']);
});

test('workflow cards show the run status pill, not the card task status', () => {
  assert.deepEqual(workflowPill('Completed'), { status: 'Done', label: 'Completed' });
  assert.deepEqual(workflowPill('Failed'), { status: 'Failed', label: 'Failed' });
  assert.deepEqual(workflowPill('Running'), { status: 'Running', label: 'Running' });
  assert.deepEqual(workflowPill('Waiting'), { status: 'Waiting', label: 'Waiting' });
  assert.deepEqual(workflowPill('Cancelled'), { status: 'Cancelled', label: 'Cancelled' });
});

test('workflowPill tolerates case, whitespace and unknown states', () => {
  assert.deepEqual(workflowPill(' completed '), { status: 'Done', label: 'Completed' });
  assert.deepEqual(workflowPill('FAILED'), { status: 'Failed', label: 'Failed' });
  assert.deepEqual(workflowPill('pending'), { status: 'Waiting', label: 'Waiting' });
  assert.deepEqual(workflowPill('paused'), { status: 'Waiting', label: 'Waiting' });
  assert.deepEqual(workflowPill(''), { status: 'Waiting', label: 'Waiting' });
  assert.deepEqual(workflowPill(null), { status: 'Waiting', label: 'Waiting' });
  assert.deepEqual(workflowPill('SomethingElse'), { status: 'Waiting', label: 'SomethingElse' });
});
