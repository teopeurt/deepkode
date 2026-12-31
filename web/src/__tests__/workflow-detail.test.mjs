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
  outcomeLabel,
  outcomeReasonRepeatsSummary,
  outcomeTone,
  workflowDefaultsToResult,
  workflowReplyActions,
  workflowReplyPrompt,
  normalizeProposal,
  normalizeVerification,
  workflowApprovalModel,
} from '../views/workflowDetail.mjs';

test('outcomeReasonRepeatsSummary hides a reason that only restates the final summary', () => {
  const summary = 'workspace.js resolves the working directory via path.resolve(projectPath) with no explicit base directory (line 10), so relative paths follow process.cwd().';
  assert.equal(outcomeReasonRepeatsSummary(`${summary.slice(0, 100)}…`, summary), true);
  assert.equal(outcomeReasonRepeatsSummary(summary, summary), true);
  assert.equal(outcomeReasonRepeatsSummary('Waiting for owner input.', summary), false);
  assert.equal(outcomeReasonRepeatsSummary('Too short', summary), false);
  assert.equal(outcomeReasonRepeatsSummary(summary, ''), false);
  assert.equal(outcomeReasonRepeatsSummary(null, summary), false);
});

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

test('normalizes outcome, result, revision, waitId and waitActions', () => {
  const detail = normalizeWorkflowDetail({
    outcome: { state: 'unsuccessful', reason: ' Assessment rejected the requirement ', source: ' assessment ', verified: 'recorded' },
    result: {
      summary: ' Could not complete ',
      steps: [
        { stage: 'triage', activity: 'triage', sessionId: ' task-triage ', text: 'Out of scope.' },
        { stage: 'assess', activity: 'assess', session_id: 'task-assess', text: 'Blocked by <b>policy</b>' },
        { stage: '', activity: '', sessionId: '', text: '' },
        null,
      ],
      evidence: [' scan.txt ', '', 42],
      truncated: true,
    },
    revision: '7',
    waitId: 'wait-abc',
    waitActions: ['approve', ' revise ', '', 7],
  });
  assert.deepEqual(detail.outcome, {
    state: 'unsuccessful',
    reason: 'Assessment rejected the requirement',
    source: 'assessment',
    verified: 'recorded',
  });
  assert.deepEqual(detail.result, {
    summary: 'Could not complete',
    steps: [
      { stage: 'triage', activity: 'triage', sessionId: 'task-triage', text: 'Out of scope.' },
      { stage: 'assess', activity: 'assess', sessionId: 'task-assess', text: 'Blocked by <b>policy</b>' },
    ],
    evidence: ['scan.txt'],
    truncated: true,
    proposal: null,
    verification: null,
  });
  assert.equal(detail.revision, '7');
  assert.equal(detail.waitId, 'wait-abc');
  assert.deepEqual(detail.waitActions, ['approve', 'revise']);
});

test('accepts snake_case wait fields and outer response fields without inventing data', () => {
  const snake = normalizeWorkflowDetail({
    wait_id: 'wait-snake',
    wait_actions: ['retry', 'cancel'],
    revision: '0',
    outcome: { state: 'needs_input', reason: '', source: 'wait', verified: 'none' },
    result: { summary: null, steps: [], evidence: [], truncated: false },
  });
  assert.equal(snake.waitId, 'wait-snake');
  assert.deepEqual(snake.waitActions, ['retry', 'cancel']);
  assert.equal(snake.revision, '0');
  assert.equal(snake.outcome.state, 'needs_input');

  const outer = normalizeWorkflowDetail(
    { brief: { title: 'Run', description: '' }, transitions: [], activities: [], artifacts: [] },
    {
      outcome: { state: 'succeeded', reason: 'Completed', source: 'engine', verified: 'unavailable' },
      result: { summary: 'Done', steps: [], evidence: ['out.txt'], truncated: false },
      revision: '12',
      waitId: 'wait-outer',
      waitActions: ['continue'],
    },
  );
  assert.equal(outer.outcome.state, 'succeeded');
  assert.equal(outer.result.summary, 'Done');
  assert.equal(outer.revision, '12');
  assert.equal(outer.waitId, 'wait-outer');
  assert.deepEqual(outer.waitActions, ['continue']);

  const wrapped = normalizeWorkflowDetail({
    detail: { brief: { title: 'Wrapped', description: '' } },
    outcome: { state: 'cancelled', reason: 'Stopped', source: 'owner', verified: 'none' },
    result: { summary: 'Stopped early', steps: [], evidence: [], truncated: false },
    revision: '3',
  });
  assert.equal(wrapped.brief.title, 'Wrapped');
  assert.equal(wrapped.outcome.state, 'cancelled');
  assert.equal(wrapped.result.summary, 'Stopped early');
  assert.equal(wrapped.revision, '3');
});

test('malformed outcome/result/revision and waitActions without waitId are dropped', () => {
  const detail = normalizeWorkflowDetail({
    outcome: { state: 'made_up', reason: 'x' },
    result: { summary: '', steps: [null], evidence: [null], truncated: 'yes' },
    revision: '01',
    waitActions: ['approve'],
    brief: null,
    transitions: [],
    activities: [],
    artifacts: [],
    truncated: false,
  });
  assert.equal(detail.outcome, null);
  assert.deepEqual(detail.result, { summary: null, steps: [], evidence: [], truncated: false, proposal: null, verification: null });
  assert.equal(detail.revision, null);
  assert.equal(detail.waitId, null);
  assert.deepEqual(detail.waitActions, []);
  const invalid = normalizeWorkflowDetail({ outcome: { state: 'succeeded', verified: 'maybe' } });
  assert.equal(invalid.outcome.verified, 'unavailable');
});

test('outcome labels and tones cover every goal outcome state', () => {
  assert.equal(outcomeLabel('in_progress'), 'In progress');
  assert.equal(outcomeLabel('needs_input'), 'Needs input');
  assert.equal(outcomeLabel('succeeded'), 'Succeeded');
  assert.equal(outcomeLabel('unsuccessful'), 'Unsuccessful');
  assert.equal(outcomeLabel('cancelled'), 'Cancelled');
  assert.equal(outcomeLabel('execution_error'), 'Execution error');
  assert.equal(outcomeLabel('unknown'), 'Unknown');
  assert.equal(outcomeLabel({ state: 'succeeded' }), 'Succeeded');
  assert.equal(outcomeTone('in_progress'), 'info');
  assert.equal(outcomeTone('needs_input'), 'warn');
  assert.equal(outcomeTone('succeeded'), 'ok');
  assert.equal(outcomeTone('unsuccessful'), 'warn');
  assert.equal(outcomeTone('cancelled'), 'muted');
  assert.equal(outcomeTone('execution_error'), 'bad');
  assert.equal(outcomeTone('unknown'), 'muted');
  assert.equal(outcomeTone(null), 'muted');
});

test('result is the default view for every settled outcome, not in_progress', () => {
  assert.equal(workflowDefaultsToResult({ outcome: { state: 'succeeded' } }), true);
  assert.equal(workflowDefaultsToResult({ outcome: { state: 'needs_input' } }), true);
  assert.equal(workflowDefaultsToResult({ outcome: { state: 'unsuccessful' } }), true);
  assert.equal(workflowDefaultsToResult({ outcome: { state: 'cancelled' } }), true);
  assert.equal(workflowDefaultsToResult({ outcome: { state: 'execution_error' } }), true);
  assert.equal(workflowDefaultsToResult({ outcome: { state: 'in_progress' } }), false);
  assert.equal(workflowDefaultsToResult({ outcome: null }), false);
  assert.equal(workflowDefaultsToResult(null), false);
});

test('reply actions are exposed only for a needs_input wait with a waitId', () => {
  const ready = normalizeWorkflowDetail({
    outcome: { state: 'needs_input', reason: 'Owner must choose', source: 'kernel', verified: 'none' },
    revision: '4',
    waitId: 'wait-abc',
    waitActions: ['approve', 'revise'],
  });
  assert.deepEqual(workflowReplyActions(ready), ['approve', 'revise']);
  assert.deepEqual(workflowReplyActions({ ...ready, outcome: { ...ready.outcome, state: 'succeeded' } }), []);
  assert.deepEqual(workflowReplyActions({ ...ready, waitId: null }), []);
  assert.deepEqual(workflowReplyActions({ ...ready, waitActions: [] }), []);
  assert.deepEqual(workflowReplyActions(null), []);
});

test('reply prompt is the stored needs_input question (outcome reason) and is empty otherwise', () => {
  assert.equal(workflowReplyPrompt({
    outcome: { state: 'needs_input', reason: '  Which invoice total is authoritative?  ', source: 'investigate' },
  }), 'Which invoice total is authoritative?');
  assert.equal(workflowReplyPrompt({ outcome: { state: 'needs_input', reason: '' } }), '');
  assert.equal(workflowReplyPrompt({ outcome: { state: 'succeeded', reason: 'Done' } }), '');
  assert.equal(workflowReplyPrompt({ outcome: { state: 'unsuccessful', reason: 'Budget exhausted' } }), '');
  assert.equal(workflowReplyPrompt(null), '');
});

test('normalizeProposal bounds summary, files, paths, bytes and validates digests', () => {
  const digest = 'AB'.repeat(32);
  const scopeDigest = 'cd'.repeat(32);
  const filenames = Array.from({ length: 10 }, (_, index) => ({ path: `src/file-${index}.js`, kind: 'write' }));
  const proposal = normalizeProposal({
    status: ' awaiting_approval ',
    summary: ` ${'s'.repeat(2500)} `,
    digest: ` ${digest} `,
    scopeDigest,
    files: [
      ...filenames,
      { path: '', kind: 'write' },
      { path: 'bad.txt', kind: 'rename' },
      { path: `${'p'.repeat(400)}`, kind: 'delete' },
    ],
    totalBytes: 999999999,
    verifyCommand: '  node --test  ',
    approvalExpiresAt: ' 2030-01-01T00:00:00.000Z ',
  });
  assert.equal(proposal.status, 'awaiting_approval');
  assert.equal(proposal.summary.length, 2000);
  assert.equal(proposal.digest, digest.toLowerCase());
  assert.equal(proposal.scopeDigest, 'cd'.repeat(32));
  assert.equal(proposal.files.length, 8);
  assert.deepEqual(proposal.files[0], { path: 'src/file-0.js', kind: 'write' });
  assert.equal(proposal.totalBytes, 131072);
  assert.equal(proposal.verifyCommand, 'node --test');
  assert.equal(proposal.approvalExpiresAt, '2030-01-01T00:00:00.000Z');

  const noDigest = normalizeProposal({ status: 'proposed', summary: 'x', digest: 'not-hex', scopeDigest: 'short' });
  assert.equal(noDigest.digest, null);
  assert.equal(noDigest.scopeDigest, '');
  assert.equal(noDigest.files.length, 0);
  assert.equal('approvalExpiresAt' in noDigest, false);

  assert.equal(normalizeProposal(null), null);
  assert.equal(normalizeProposal({}), null);
  assert.equal(normalizeProposal({ summary: 'no status' }), null);
});

test('normalizeVerification bounds tail and repair count and rejects malformed shapes', () => {
  const verification = normalizeVerification({
    passed: false,
    exitCode: 1,
    repairCount: -3,
    tail: ` ${'t'.repeat(5000)} `,
  });
  assert.equal(verification.passed, false);
  assert.equal(verification.exitCode, 1);
  assert.equal(verification.repairCount, 0);
  assert.equal(verification.tail.length, 4000);

  const passed = normalizeVerification({ passed: true, exitCode: 0, repairCount: 2, tail: 'ok' });
  assert.deepEqual(passed, { passed: true, exitCode: 0, repairCount: 2, tail: 'ok' });

  assert.equal(normalizeVerification(null), null);
  assert.equal(normalizeVerification({}), null);
  assert.equal(normalizeVerification({ passed: 'yes', exitCode: 0 }), null);
});

test('workflowApprovalModel is active only for a needs_input awaiting_approval wait', () => {
  const digest = 'a'.repeat(64);
  const base = normalizeWorkflowDetail({
    stage: 'awaiting_approval',
    outcome: { state: 'needs_input', reason: 'Approval required for the proposed change.', source: 'implement', verified: 'none' },
    revision: '5',
    waitId: 'wait-approval',
    waitActions: ['approve', 'reject', 'clarify'],
    result: {
      summary: 'Ready for review',
      steps: [],
      evidence: [],
      truncated: false,
      proposal: {
        status: 'awaiting_approval',
        summary: '## Change\nAdds a file',
        digest,
        scopeDigest: 'b'.repeat(64),
        files: [{ path: 'README.md', kind: 'write' }],
        totalBytes: 128,
        verifyCommand: 'node --test',
      },
      verification: { passed: true, exitCode: 0, repairCount: 1, tail: 'ok 1 - passes' },
    },
  });
  const model = workflowApprovalModel(base);
  assert.equal(model.active, true);
  assert.equal(model.canApprove, true);
  assert.deepEqual(model.actions, ['approve', 'reject']);
  assert.equal(model.proposal.digest, digest);
  assert.deepEqual(model.verification, { passed: true, exitCode: 0, repairCount: 1, tail: 'ok 1 - passes' });

  const notAwaiting = workflowApprovalModel({ ...base, stage: 'awaiting_owner' });
  assert.equal(notAwaiting.active, false);
  assert.equal(notAwaiting.canApprove, false);
  const notNeedsInput = workflowApprovalModel({ ...base, outcome: { ...base.outcome, state: 'succeeded' } });
  assert.equal(notNeedsInput.active, false);
  assert.equal(notNeedsInput.canApprove, false);

  const missingDigest = workflowApprovalModel({
    ...base,
    result: { ...base.result, proposal: { ...base.result.proposal, digest: null } },
  });
  assert.equal(missingDigest.active, true);
  assert.equal(missingDigest.canApprove, false);
  assert.deepEqual(missingDigest.actions, ['approve', 'reject']);

  const rejectOnly = workflowApprovalModel({ ...base, waitActions: ['reject'] });
  assert.equal(rejectOnly.active, true);
  assert.deepEqual(rejectOnly.actions, ['reject']);
  assert.equal(rejectOnly.canApprove, false);

  const empty = workflowApprovalModel(null);
  assert.deepEqual(empty, { active: false, proposal: null, verification: null, actions: [], canApprove: false });
});

test('workflowReplyPrompt returns the proposal summary or approval prompt for awaiting_approval', () => {
  assert.equal(workflowReplyPrompt({
    stage: 'awaiting_approval',
    outcome: { state: 'needs_input', reason: 'Approval required for the proposed change.' },
    result: { proposal: { status: 'awaiting_approval', summary: '  ## Proposed change\n- Add README  ' } },
  }), '## Proposed change\n- Add README');
  assert.equal(workflowReplyPrompt({
    stage: 'awaiting_approval',
    outcome: { state: 'needs_input', reason: '  Owner decision needed  ' },
    result: { proposal: { status: 'awaiting_approval', summary: '' } },
  }), 'Owner decision needed');
  assert.equal(workflowReplyPrompt({
    stage: 'awaiting_approval',
    outcome: { state: 'needs_input', reason: '' },
    result: {},
  }), 'Approval required for the proposed change.');
});
