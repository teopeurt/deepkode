// RED/GREEN tests for web/src/views/workflowDetail.mjs (workflow-aware drawer data).
// Run: cd web && mise exec -- node --test src/__tests__/workflow-detail.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeWorkflowDetail,
  workflowBriefModel,
  workflowArtifactState,
  workflowMappedSessions,
  workflowDetailMatches,
  hasValidSessionTarget,
} from '../views/workflowDetail.mjs';

test('normalizes and orders transitions, activities, artifacts and truncated', () => {
  const detail = normalizeWorkflowDetail({
    brief: { title: ' Ship it ', description: 'Do the thing' },
    transitions: [
      { sequence: 3, from: 'execute', to: 'review', action: 'proceed' },
      { sequence: 1, from: 'triage', to: 'assess', action: 'proceed' },
      { sequence: 2, from: 'assess', to: 'execute', action: 'plan' },
    ],
    activities: [
      { label: 'Triage', status: 'completed' },
      { label: 'Branch t1', task_id: 't1', session_id: 'task-1', status: 'completed' },
    ],
    artifacts: [
      { path: 'hello.txt', kind: 'created' },
      { path: 'README.md', kind: 'modified' },
    ],
    truncated: true,
  });
  assert.deepEqual(detail.transitions.map((t) => t.sequence), [1, 2, 3]);
  assert.equal(detail.transitions[0].to, 'assess');
  assert.equal(detail.activities[1].session_id, 'task-1');
  assert.deepEqual(detail.artifacts, [
    { path: 'hello.txt', kind: 'created' },
    { path: 'README.md', kind: 'modified' },
  ]);
  assert.equal(detail.truncated, true);
});

test('malformed detail is dropped without inventing evidence', () => {
  assert.equal(normalizeWorkflowDetail(undefined), null);
  assert.equal(normalizeWorkflowDetail(null), null);
  const detail = normalizeWorkflowDetail({
    brief: null,
    transitions: [null, { sequence: 'bad', from: 'a', to: 'b', action: '' }, { from: '', to: '', action: '' }],
    activities: [null, { label: 'ok', session_id: '   ', task_id: '', status: 'done' }],
    artifacts: [
      { path: '', kind: 'created' },
      { path: 'unknown.txt', kind: 'deleted' },
      { path: 'good.txt', kind: 'modified' },
    ],
    truncated: 'yes',
  });
  assert.deepEqual(detail.brief, { title: '', description: '' });
  assert.deepEqual(detail.transitions, [{ sequence: 1, from: 'a', to: 'b', action: '' }]);
  assert.deepEqual(detail.activities, [{ label: 'ok', status: 'done' }]);
  assert.deepEqual(detail.artifacts, [{ path: 'good.txt', kind: 'modified' }]);
  assert.equal(detail.truncated, false);
});

test('brief prefers the selected run, then falls back to the card without claiming it is run-pinned', () => {
  const runDetail = normalizeWorkflowDetail({
    brief: { title: 'Run title', description: 'Run description' },
    transitions: [],
    activities: [],
    artifacts: [],
    truncated: false,
  });
  assert.deepEqual(workflowBriefModel(runDetail, { title: 'Card title', description: 'Card desc' }), {
    source: 'run',
    title: 'Run title',
    description: 'Run description',
  });
  assert.deepEqual(workflowBriefModel(null, { title: 'Card title', description: 'Card desc' }), {
    source: 'card',
    title: 'Card title',
    description: 'Card desc',
  });
  const emptyRun = normalizeWorkflowDetail({
    brief: { title: '', description: '   ' },
    transitions: [],
    activities: [],
    artifacts: [],
    truncated: false,
  });
  assert.equal(workflowBriefModel(emptyRun, { title: '', description: '' }).source, 'none');
});

test('artifact state distinguishes recorded paths from no evidence and unavailable detail', () => {
  const recorded = normalizeWorkflowDetail({ artifacts: [{ path: 'a.txt', kind: 'created' }] });
  const none = normalizeWorkflowDetail({ artifacts: [] });
  const reported = normalizeWorkflowDetail({
    artifacts: [],
    diagnostics: {
      artifacts_status: 'reported',
      reported_artifacts: [{ path: 'reported.txt', kind: 'created', provenance: 'model-reported' }],
    },
  });
  const unavailable = normalizeWorkflowDetail({
    artifacts: [],
    diagnostics: { artifacts_status: 'unavailable', malformed_activity_rows: 1, session_evidence_errors: 2 },
  });
  assert.equal(workflowArtifactState({ detail: recorded, loading: false, error: '' }), 'recorded');
  assert.equal(workflowArtifactState({ detail: none, loading: false, error: '' }), 'none');
  assert.equal(workflowArtifactState({ detail: reported, loading: false, error: '' }), 'reported');
  assert.deepEqual(reported.diagnostics.reported_artifacts, [{ path: 'reported.txt', kind: 'created', provenance: 'model-reported' }]);
  assert.equal(workflowArtifactState({ detail: unavailable, loading: false, error: '' }), 'unavailable');
  assert.equal(unavailable.diagnostics.malformed_activity_rows, 1);
  assert.equal(unavailable.diagnostics.session_evidence_errors, 2);
  assert.equal(workflowArtifactState({ detail: null, loading: true, error: '' }), 'loading');
  assert.equal(workflowArtifactState({ detail: null, loading: false, error: 'boom' }), 'error');
  assert.equal(workflowArtifactState({ detail: null, loading: false, error: '' }), 'unavailable');
});

test('diagnostics are normalized defensively without inventing reported artifacts', () => {
  const detail = normalizeWorkflowDetail({
    diagnostics: {
      artifacts_status: 'made-up',
      reported_artifacts: [null, { path: '', kind: 'created' }, { path: 'x.txt', kind: 'deleted' }, { path: 'ok.txt', kind: 'modified' }],
      malformed_activity_rows: '3',
      session_evidence_errors: -2,
    },
  });
  assert.equal(detail.diagnostics.artifacts_status, undefined);
  assert.deepEqual(detail.diagnostics.reported_artifacts, [{ path: 'ok.txt', kind: 'modified' }]);
  assert.equal(detail.diagnostics.malformed_activity_rows, 3);
  assert.equal(detail.diagnostics.session_evidence_errors, 0);
});

test('mapped sessions expose only real non-empty session ids', () => {
  const mapped = workflowMappedSessions([
    { label: 'Triage', session_id: ' task-triage ', status: 'Completed' },
    { label: 'No session', session_id: '', status: 'Failed' },
    { label: 'Whitespace', session_id: '   ', status: 'Failed' },
    { label: 'Null session', session_id: null, status: 'Skipped' },
    { label: 'Branch t1', task_id: 't1', session_id: 'task-branch', status: 'Completed' },
  ]);
  assert.deepEqual(mapped, [
    { label: 'Triage', task_id: undefined, session_id: 'task-triage', status: 'Completed' },
    { label: 'Branch t1', task_id: 't1', session_id: 'task-branch', status: 'Completed' },
  ]);
});

test('incoming workflow detail must match the open run and card identity', () => {
  const detail = { run_id: 'wf-2', card_id: 'c-1', project_id: 'p-1', status: 'Completed', stage: 'done' };
  assert.equal(workflowDetailMatches(detail, { runId: 'wf-2', cardId: 'c-1', projectId: 'p-1' }), true);
  assert.equal(workflowDetailMatches(detail, { runId: 'wf-1', cardId: 'c-1', projectId: 'p-1' }), false);
  assert.equal(workflowDetailMatches(detail, { runId: 'wf-2', cardId: 'c-2', projectId: 'p-1' }), false);
  assert.equal(workflowDetailMatches(detail, { runId: 'wf-2', cardId: 'c-1', projectId: 'p-2' }), false);
  assert.equal(workflowDetailMatches(null, { runId: 'wf-2' }), false);
});

test('session target is valid only for a non-empty id on this card', () => {
  const card = { executions: { 'task-real': { id: 'task-real' } } };
  assert.equal(hasValidSessionTarget(card, 'task-real'), true);
  assert.equal(hasValidSessionTarget(card, ''), false);
  assert.equal(hasValidSessionTarget(card, '   '), false);
  assert.equal(hasValidSessionTarget(card, 'task-other'), false);
  assert.equal(hasValidSessionTarget({ executions: {} }, 'task-real'), false);
});
