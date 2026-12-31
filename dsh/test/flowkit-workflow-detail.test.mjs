// Workflow run detail evidence tests: pinned brief, chronological transitions,
// mapped activities/sessions, recorded artifacts with provenance, legacy mixed
// evidence handling, malformed/cross-run data, and caps.
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/flowkit-workflow-detail.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../deepkode-storage.js';
import { createFlowkitService } from '../rc3/deepkode-flowkit.js';
import { workflowResult, MAX_RESULT_STEPS, MAX_RESULT_TEXT } from '../rc3/flowkit-result.mjs';
import { TRANSITION_LIMIT_TEXT } from '../rc3/flowkit-outcome.mjs';

function makeBoard() {
  return {
    ensureCards: [],
    projection: {
      projects: {
        'p-1': { id: 'p-1', name: 'P1', path: join(tmpdir(), 'fk-detail-proj'), cards: {}, chats: {} },
      },
    },
    ensureCard() {},
  };
}

function makeService({ readSessionEvents = null, storage: existing, activityToken = null } = {}) {
  const dir = existing ? null : mkdtempSync(join(tmpdir(), 'flowkit-workflow-detail-'));
  const storage = existing ?? new Storage(join(dir, 'test.db'));
  if (!existing) storage.upsertProject('p-1', 'P1', join(tmpdir(), 'fk-detail-proj'), '{}');
  const board = makeBoard();
  const tasks = {};
  const service = createFlowkitService({
    board,
    storage,
    tasks,
    config: { socket: null, activityToken, activitySocket: join(tmpdir(), 'unused.sock'), namespace: 'deepkode' },
    readSessionEvents,
    pollDelayMs: 1,
  });
  return {
    service,
    storage,
    board,
    dir,
    cleanup: async () => {
      await service.stop();
      if (!existing) {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function addRun(storage, {
  runId, cardId = 'c-1', projectId = 'p-1', status = 'Completed', stage = 'done',
  title = '', description = '', context, contextJson, run, runJson,
}) {
  storage.createWorkflowRun({
    run_id: runId,
    namespace: 'deepkode',
    card_id: cardId,
    project_id: projectId,
    status,
    stage,
    run_json: runJson ?? JSON.stringify(run ?? {}),
    context_json: contextJson ?? JSON.stringify(context ?? { title, description }),
  });
}

function addActivity(storage, runId, operationKey, state, at) {
  storage.upsertWorkflowActivityState({
    run_id: runId,
    operation_key: operationKey,
    state_json: typeof state === 'string' ? state : JSON.stringify(state),
  });
  if (typeof at === 'number') {
    storage.db.prepare('UPDATE workflow_activity_state SET updated_at = ? WHERE run_id = ? AND operation_key = ?')
      .run(at, runId, operationKey);
  }
}

const transitionEvents = (pairs) => pairs.map(([sequence, fromStage, nextStage, action]) => ({
  t: 'transition',
  sequence,
  transition: { fromStage, nextStage, action },
}));

const writeToolEvents = (callId, path, operation = 'Created', { isError = false } = {}) => [
  {
    type: 'tool/call',
    data: {
      callId,
      name: 'write_workspace_text',
      arguments: JSON.stringify({ path, text: 'RAW SECRET FILE CONTENT' }),
    },
  },
  {
    type: 'tool/result',
    data: {
      toolCallId: callId,
      message: {
        isError,
        content: [{ type: 'text', text: `${operation} ${path}` }],
      },
    },
  },
];

test('getWorkflow detail exposes pinned brief, transitions, activities, recorded artifacts, safe provenance, and never raw data', async () => {
  const requested = [];
  const eventsBySid = new Map([
    ['task-b2', [
      ...writeToolEvents('call-1', 'src/b.txt', 'Updated'),
      ...writeToolEvents('call-2', 'src/errored.txt', 'Created', { isError: true }),
      {
        type: 'tool/call',
        data: { callId: 'call-3', name: 'read_workspace_text', arguments: JSON.stringify({ path: 'README.md' }) },
      },
      {
        type: 'tool/result',
        data: {
          toolCallId: 'call-3',
          message: { isError: false, content: [{ type: 'text', text: 'RAW SECRET SESSION BODY' }] },
        },
      },
    ]],
  ]);
  const fixture = makeService({
    readSessionEvents: async (sid) => {
      requested.push(sid);
      return eventsBySid.get(sid) ?? [];
    },
  });
  try {
    const snapshot = {
      status: 'Completed',
      stage: 'done',
      input: { title: 'Run input title', description: 'Run input requirement' },
      tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'completed' }],
      projections: {
        kernelState: {
          events: [
            { t: 'stage_ready', sequence: 0 },
            ...transitionEvents([
              [2, 'assess', 'execute', 'proceed'],
              [1, 'triage', 'assess', 'proceed'],
              [3, 'execute', 'done', 'complete'],
            ]),
            { t: 'transition', sequence: 4, transition: { action: 'missing-stages' } },
          ],
        },
      },
    };
    addRun(fixture.storage, {
      runId: 'wf-new',
      title: 'Pinned title',
      description: 'Pinned requirement',
      run: snapshot,
    });
    addActivity(fixture.storage, 'wf-new', 'wf-new:kernel.system_step:triage', {
      output: { triage: { route: 'proceed', summary: 'DO NOT EXPOSE PROMPT OR SUMMARY' } },
      session_id: 'task-triage',
    }, 1);
    addActivity(fixture.storage, 'wf-new', 'wf-new:kernel.system_step:assess_code', {
      output: { assess: { verdict: 'proceed', findings: ['PRIVATE FINDINGS'] } },
      session_id: 'task-assess',
    }, 2);
    addActivity(fixture.storage, 'wf-new', 'wf-new:kernel.plan:engineering', {
      output: { tasks: [] },
      session_id: 'task-plan',
    }, 3);
    addActivity(fixture.storage, 'wf-new', 'wf-new:kernel.branch_task:t1', {
      output: {
        taskId: 't1',
        summary: 'SECRET MODEL SUMMARY',
        evidence: ['tests passed', 'created model-ghost.txt'],
      },
      session_id: 'task-b1',
      observed_changes: [
        { path: 'src/a.txt', kind: 'created' },
        { path: 'src/a.txt', kind: 'modified' },
        { path: '/abs/bad.txt', kind: 'created' },
        { path: '../escape.txt', kind: 'created' },
        { path: 'src/badkind.txt', kind: 'deleted' },
      ],
    }, 4);
    addActivity(fixture.storage, 'wf-new', 'wf-new:kernel.branch_task:t2', {
      output: { taskId: 't2', summary: 'SECOND SECRET SUMMARY', evidence: [] },
      session_id: 'task-b2',
    }, 5);
    addActivity(fixture.storage, 'wf-new', 'wf-new:kernel.synthesize:main', {
      output: { output: { summary: 'SECRET SYNTHESIS', evidence: ['created model-ghost.txt'] } },
      session_id: 'task-synth',
    }, 6);

    const result = await fixture.service.getWorkflow('wf-new');
    assert.deepEqual(result.workflow, snapshot, 'existing workflow snapshot field stays compatible');
    assert.deepEqual(result.detail.brief, { title: 'Pinned title', description: 'Pinned requirement' });
    assert.deepEqual(result.detail.transitions, [
      { sequence: 1, from: 'triage', to: 'assess', action: 'proceed' },
      { sequence: 2, from: 'assess', to: 'execute', action: 'proceed' },
      { sequence: 3, from: 'execute', to: 'done', action: 'complete' },
    ]);
    assert.deepEqual(result.detail.activities, [
      { label: 'Triage', status: 'completed', session_id: 'task-triage' },
      { label: 'Assess code', status: 'completed', session_id: 'task-assess' },
      { label: 'Plan', status: 'completed', session_id: 'task-plan' },
      { label: 'Task t1', status: 'completed', task_id: 't1', session_id: 'task-b1' },
      { label: 'Task t2', status: 'completed', task_id: 't2', session_id: 'task-b2' },
      { label: 'Synthesize', status: 'completed', session_id: 'task-synth' },
    ]);
    assert.deepEqual(result.detail.artifacts, [
      { path: 'src/a.txt', kind: 'created' },
      { path: 'src/b.txt', kind: 'modified' },
    ]);
    assert.equal(result.detail.truncated, false);
    assert.deepEqual(result.detail.diagnostics, {
      artifacts_status: 'recorded',
      reported_artifacts: [{ path: 'model-ghost.txt', kind: 'created', provenance: 'model-reported' }],
      malformed_activity_rows: 0,
      session_evidence_errors: 0,
    });
    // Structured observed changes skip legacy session scanning for task-b1.
    assert.deepEqual(requested, ['task-b2']);
    const serialized = JSON.stringify(result.detail);
    for (const secret of [
      'RAW SECRET FILE CONTENT', 'RAW SECRET SESSION BODY',
    ]) {
      assert.ok(!serialized.includes(secret), `detail leaked ${secret}`);
    }
    // Phase 1: stored agent explanations are exposed only through the bounded
    // result steps (labelled by activity and session), never raw session data.
    const { result: resultPayload, ...detailWithoutResult } = result.detail;
    const detailSerialized = JSON.stringify(detailWithoutResult);
    for (const secret of [
      'SECRET MODEL SUMMARY', 'SECOND SECRET SUMMARY', 'DO NOT EXPOSE PROMPT OR SUMMARY', 'PRIVATE FINDINGS',
    ]) {
      assert.ok(!detailSerialized.includes(secret), `detail leaked ${secret} outside result`);
    }
    assert.deepEqual(resultPayload.steps.map((step) => step.activity), [
      'triage', 'assess_code', 'branch_task:t1', 'branch_task:t2', 'synthesize',
    ]);
    assert.equal(resultPayload.summary, 'SECRET SYNTHESIS');
  } finally {
    await fixture.cleanup();
  }
});

test('historic retries stay pinned to each run brief and survive a service restart without cross-run leakage', async () => {
  const requested = [];
  const reader = async (sid) => {
    requested.push(sid);
    if (sid === 'task-old') return writeToolEvents('o1', 'old.txt', 'Created');
    if (sid === 'task-new') return writeToolEvents('n1', 'new.txt', 'Updated');
    return [];
  };
  const fixture = makeService({ readSessionEvents: reader });
  try {
    addRun(fixture.storage, {
      runId: 'wf-old', cardId: 'c-same', status: 'Completed', stage: 'done',
      title: 'Old title', description: 'Old requirement',
      run: { status: 'Completed', stage: 'done', projections: { kernelState: { events: transitionEvents([[1, 'triage', 'failed', 'reject']]) } } },
    });
    addRun(fixture.storage, {
      runId: 'wf-new', cardId: 'c-same', status: 'Completed', stage: 'done',
      title: 'New title', description: 'New requirement',
      run: { status: 'Completed', stage: 'done', projections: { kernelState: { events: transitionEvents([[1, 'triage', 'done', 'complete']]) } } },
    });
    addActivity(fixture.storage, 'wf-old', 'wf-old:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'old', evidence: ['created old.txt'] },
      session_id: 'task-old',
    }, 1);
    addActivity(fixture.storage, 'wf-new', 'wf-new:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'new', evidence: ['modified new.txt'] },
      session_id: 'task-new',
    }, 1);

    const oldDetail = await fixture.service.getWorkflow('wf-old');
    assert.deepEqual(oldDetail.detail.brief, { title: 'Old title', description: 'Old requirement' });
    assert.deepEqual(oldDetail.detail.transitions, [{ sequence: 1, from: 'triage', to: 'failed', action: 'reject' }]);
    assert.deepEqual(oldDetail.detail.artifacts, [{ path: 'old.txt', kind: 'created' }]);
    assert.deepEqual(oldDetail.detail.activities, [{ label: 'Task t1', status: 'completed', task_id: 't1', session_id: 'task-old' }]);

    const newDetail = await fixture.service.getWorkflow('wf-new');
    assert.deepEqual(newDetail.detail.brief, { title: 'New title', description: 'New requirement' });
    assert.deepEqual(newDetail.detail.artifacts, [{ path: 'new.txt', kind: 'modified' }]);
    assert.deepEqual(requested, ['task-old', 'task-new']);

    // Restarted service instance: persisted rows still produce the same detail.
    const restarted = createFlowkitService({
      board: fixture.board,
      storage: fixture.storage,
      tasks: {},
      config: { socket: null, activityToken: null, namespace: 'deepkode' },
      readSessionEvents: reader,
    });
    const afterRestart = await restarted.getWorkflow('wf-new');
    assert.deepEqual(afterRestart.detail.brief, newDetail.detail.brief);
    assert.deepEqual(afterRestart.detail.artifacts, newDetail.detail.artifacts);
    assert.deepEqual(afterRestart.detail.transitions, newDetail.detail.transitions);
    assert.deepEqual(requested, ['task-old', 'task-new', 'task-new']);
  } finally {
    await fixture.cleanup();
  }
});

test('failed/partial run reports failed branch outcome, pending activity state, and recorded partial writes', async () => {
  const fixture = makeService({
    readSessionEvents: async (sid) => {
      if (sid === 'task-pending') return writeToolEvents('p1', 'partial.txt', 'Created');
      return [];
    },
  });
  try {
    addRun(fixture.storage, {
      runId: 'wf-fail', status: 'Failed', stage: 'execute',
      title: 'Partial run', description: 'Fail mid execution',
      run: {
        status: 'Failed',
        stage: 'execute',
        tasks: [{ id: 't1', status: 'failed' }, { id: 't2', status: 'completed' }],
        projections: {
          kernelState: {
            events: transitionEvents([
              [1, 'triage', 'assess', 'proceed'],
              [2, 'assess', 'execute', 'proceed'],
            ]),
          },
        },
      },
    });
    addActivity(fixture.storage, 'wf-fail', 'wf-fail:kernel.branch_task:t1', {
      pending: true,
      session_id: 'task-pending',
    }, 1);
    addActivity(fixture.storage, 'wf-fail', 'wf-fail:kernel.branch_task:t2', {
      output: { taskId: 't2', summary: 'done', evidence: [] },
      session_id: 'task-done',
      observed_changes: [{ path: 'good.txt', kind: 'created' }],
    }, 2);

    const result = await fixture.service.getWorkflow('wf-fail');
    assert.equal(result.status, 'Failed');
    assert.deepEqual(result.detail.activities, [
      { label: 'Task t1', status: 'failed', task_id: 't1', session_id: 'task-pending' },
      { label: 'Task t2', status: 'completed', task_id: 't2', session_id: 'task-done' },
    ]);
    assert.deepEqual(result.detail.artifacts, [
      { path: 'partial.txt', kind: 'created' },
      { path: 'good.txt', kind: 'created' },
    ]);
    assert.equal(result.detail.diagnostics.artifacts_status, 'recorded');
  } finally {
    await fixture.cleanup();
  }
});

test('malformed persisted data never crashes detail and cross-run activity rows are ignored', async () => {
  const fixture = makeService({ readSessionEvents: async () => [] });
  try {
    addRun(fixture.storage, {
      runId: 'wf-bad',
      contextJson: '{not-json',
      run: {
        status: 'Completed',
        stage: 'done',
        projections: {
          kernelState: {
            events: [
              null,
              'bad',
              { t: 'transition', transition: { fromStage: 'a', nextStage: 'b' } },
              { t: 'transition', transition: { action: 'missing-stages' } },
            ],
          },
        },
      },
    });
    addActivity(fixture.storage, 'wf-bad', 'wf-bad:kernel.branch_task:t1', '{broken-secret-content', 1);
    addActivity(fixture.storage, 'wf-bad', 'wf-bad:kernel.branch_task:t2', {
      output: { taskId: 't2', summary: 'x', evidence: [] },
      session_id: 'distill-not-a-task-session',
    }, 2);
    // Tampered row keyed to another run must not surface in this run.
    addActivity(fixture.storage, 'wf-bad', 'wf-other:kernel.system_step:triage', {
      output: { triage: { route: 'proceed' } },
      session_id: 'task-other',
    }, 3);

    const result = await fixture.service.getWorkflow('wf-bad');
    assert.deepEqual(result.detail.brief, { title: '', description: '' });
    assert.deepEqual(result.detail.transitions, [{ sequence: 1, from: 'a', to: 'b', action: '' }]);
    assert.deepEqual(result.detail.activities, [
      { label: 'Task t1', status: 'unknown', task_id: 't1' },
      { label: 'Task t2', status: 'completed', task_id: 't2' },
    ]);
    assert.deepEqual(result.detail.artifacts, []);
    assert.equal(result.detail.truncated, false);
    assert.deepEqual(result.detail.diagnostics, {
      artifacts_status: 'unavailable',
      reported_artifacts: [],
      malformed_activity_rows: 2,
      session_evidence_errors: 0,
    });
    assert.ok(!JSON.stringify(result.detail).includes('broken-secret-content'));
    assert.ok(!JSON.stringify(result.detail).includes('task-other'));
  } finally {
    await fixture.cleanup();
  }
});

test('cross-run isolation: only the requested run activities and run-owned sessions are resolved', async () => {
  const requested = [];
  const fixture = makeService({
    readSessionEvents: async (sid) => {
      requested.push(sid);
      if (sid === 'task-a') return writeToolEvents('a1', 'a.txt', 'Created');
      if (sid === 'task-b') return writeToolEvents('b1', 'session-b.txt', 'Created');
      return [];
    },
  });
  try {
    addRun(fixture.storage, { runId: 'wf-a', title: 'A', description: 'Run A' });
    addRun(fixture.storage, { runId: 'wf-b', title: 'B', description: 'Run B' });
    addActivity(fixture.storage, 'wf-a', 'wf-a:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'a', evidence: [] },
      session_id: 'task-a',
    }, 1);
    addActivity(fixture.storage, 'wf-b', 'wf-b:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'b', evidence: [] },
      session_id: 'task-b',
    }, 1);
    // Local evidence for B's session must not attach to A.
    fixture.storage.setLocalEvidence('task-b', {
      workspace: '/tmp/b', changes: [{ path: 'local-b.txt', kind: 'modified' }], truncated: false,
    });
    // A tampered row under A's run id but B's operation key is ignored.
    addActivity(fixture.storage, 'wf-a', 'wf-b:kernel.branch_task:t9', {
      output: { taskId: 't9', summary: 'leak', evidence: [] },
      session_id: 'task-b',
    }, 2);

    const a = await fixture.service.getWorkflow('wf-a');
    assert.deepEqual(a.detail.artifacts, [{ path: 'a.txt', kind: 'created' }]);
    assert.deepEqual(a.detail.activities, [{ label: 'Task t1', status: 'completed', task_id: 't1', session_id: 'task-a' }]);
    assert.equal(a.detail.diagnostics.malformed_activity_rows, 1);
    assert.deepEqual(requested, ['task-a']);

    const b = await fixture.service.getWorkflow('wf-b');
    assert.deepEqual(b.detail.artifacts, [{ path: 'local-b.txt', kind: 'modified' }]);
    assert.deepEqual(requested, ['task-a']);
    await assert.rejects(() => fixture.service.getWorkflow('wf-missing'), (error) => {
      assert.equal(error.code, 'FLOWKIT_NOT_FOUND');
      return true;
    });
  } finally {
    await fixture.cleanup();
  }
});

test('legacy local_evidence is recorded structured proof and respects its truncated flag', async () => {
  const requested = [];
  const fixture = makeService({
    readSessionEvents: async (sid) => {
      requested.push(sid);
      return [];
    },
  });
  try {
    addRun(fixture.storage, { runId: 'wf-local', title: 'Local', description: 'Legacy local run' });
    addActivity(fixture.storage, 'wf-local', 'wf-local:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'legacy', evidence: ['modified old.txt'] },
      session_id: 'task-local',
    }, 1);
    fixture.storage.setLocalEvidence('task-local', {
      workspace: '/tmp/local',
      changes: [
        { path: 'old.txt', kind: 'modified', diff: 'SECRET RAW DIFF' },
        { path: 'old.txt', kind: 'modified' },
      ],
      truncated: true,
    });

    const result = await fixture.service.getWorkflow('wf-local');
    assert.deepEqual(result.detail.artifacts, [{ path: 'old.txt', kind: 'modified' }]);
    assert.deepEqual(result.detail.diagnostics.reported_artifacts, []);
    assert.equal(result.detail.diagnostics.artifacts_status, 'recorded');
    assert.equal(result.detail.truncated, true);
    assert.deepEqual(requested, []);
    assert.ok(!JSON.stringify(result.detail).includes('SECRET RAW DIFF'));
  } finally {
    await fixture.cleanup();
  }
});

test('legacy mixed evidence is reported-only unless a run-owned session tool result proves the write', async () => {
  const fixture = makeService({
    readSessionEvents: async (sid) => {
      if (sid === 'task-proven') return writeToolEvents('l1', 'notes.txt', 'Created');
      if (sid === 'task-empty') return [];
      if (sid === 'task-missing') throw new Error('session log removed');
      return [];
    },
  });
  try {
    addRun(fixture.storage, { runId: 'wf-reported', title: 'Reported', description: 'Legacy reported only' });
    addRun(fixture.storage, { runId: 'wf-proven', title: 'Proven', description: 'Legacy tool proven' });
    addRun(fixture.storage, { runId: 'wf-none', title: 'None', description: 'Legacy no artifacts' });
    addRun(fixture.storage, { runId: 'wf-unavailable', title: 'Unavailable', description: 'Legacy unreadable' });

    addActivity(fixture.storage, 'wf-reported', 'wf-reported:kernel.branch_task:t1', {
      output: {
        taskId: 't1',
        summary: 'ghost',
        evidence: ['tests passed', 'created ghost.txt', 'Created and re-read ghost.txt, confirming tests'],
      },
      session_id: 'task-empty',
    }, 1);
    addActivity(fixture.storage, 'wf-proven', 'wf-proven:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'notes', evidence: ['created notes.txt'] },
      session_id: 'task-proven',
    }, 1);
    addActivity(fixture.storage, 'wf-none', 'wf-none:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'nothing', evidence: [] },
      session_id: 'task-empty',
    }, 1);
    addActivity(fixture.storage, 'wf-unavailable', 'wf-unavailable:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'gone', evidence: [] },
      session_id: 'task-missing',
    }, 1);

    const reported = await fixture.service.getWorkflow('wf-reported');
    assert.deepEqual(reported.detail.artifacts, []);
    assert.deepEqual(reported.detail.diagnostics, {
      artifacts_status: 'reported',
      reported_artifacts: [{ path: 'ghost.txt', kind: 'created', provenance: 'model-reported' }],
      malformed_activity_rows: 0,
      session_evidence_errors: 0,
    });

    const proven = await fixture.service.getWorkflow('wf-proven');
    assert.deepEqual(proven.detail.artifacts, [{ path: 'notes.txt', kind: 'created' }]);
    assert.equal(proven.detail.diagnostics.artifacts_status, 'recorded');
    assert.deepEqual(proven.detail.diagnostics.reported_artifacts, []);

    const none = await fixture.service.getWorkflow('wf-none');
    assert.deepEqual(none.detail.artifacts, []);
    assert.equal(none.detail.diagnostics.artifacts_status, 'none');
    assert.equal(none.detail.diagnostics.session_evidence_errors, 0);

    const unavailable = await fixture.service.getWorkflow('wf-unavailable');
    assert.deepEqual(unavailable.detail.artifacts, []);
    assert.equal(unavailable.detail.diagnostics.artifacts_status, 'unavailable');
    assert.equal(unavailable.detail.diagnostics.session_evidence_errors, 1);
  } finally {
    await fixture.cleanup();
  }
});

test('caps bound transitions, activities, and artifacts and set truncated', async () => {
  const fixture = makeService({ readSessionEvents: async () => [] });
  try {
    const manyTransitions = Array.from({ length: 205 }, (_, i) => [
      i + 1, `s${i}`, `s${i + 1}`, 'go',
    ]);
    addRun(fixture.storage, {
      runId: 'wf-cap-trans',
      title: 'Transitions', description: 'Cap transitions',
      run: { projections: { kernelState: { events: transitionEvents(manyTransitions) } } },
    });
    const trans = await fixture.service.getWorkflow('wf-cap-trans');
    assert.equal(trans.detail.transitions.length, 200);
    assert.equal(trans.detail.transitions[0].sequence, 1);
    assert.equal(trans.detail.transitions[199].sequence, 200);
    assert.equal(trans.detail.truncated, true);

    addRun(fixture.storage, { runId: 'wf-cap-acts', title: 'Acts', description: 'Cap activities' });
    for (let i = 0; i < 105; i += 1) {
      addActivity(fixture.storage, 'wf-cap-acts', `wf-cap-acts:kernel.system_step:step${String(i).padStart(3, '0')}`, {
        output: { ok: true }, session_id: `task-step-${i}`,
      }, i);
    }
    const acts = await fixture.service.getWorkflow('wf-cap-acts');
    assert.equal(acts.detail.activities.length, 100);
    assert.equal(acts.detail.truncated, true);

    addRun(fixture.storage, { runId: 'wf-cap-art', title: 'Art', description: 'Cap artifacts' });
    addActivity(fixture.storage, 'wf-cap-art', 'wf-cap-art:kernel.branch_task:t1', {
      output: { taskId: 't1', summary: 'many', evidence: [] },
      session_id: 'task-many',
      observed_changes: Array.from({ length: 120 }, (_, i) => ({ path: `file-${i}.txt`, kind: 'created' })),
    }, 1);
    const art = await fixture.service.getWorkflow('wf-cap-art');
    assert.equal(art.detail.artifacts.length, 100);
    assert.equal(art.detail.artifacts[0].path, 'file-0.txt');
    assert.equal(art.detail.artifacts[99].path, 'file-99.txt');
    assert.equal(art.detail.truncated, true);
  } finally {
    await fixture.cleanup();
  }
});

const row = (operationKey, state) => ({ operation_key: operationKey, state_json: JSON.stringify(state) });

const stepShape = (stage, activity, sessionId, text) => ({ stage, activity, sessionId, text });

test('GET detail exposes goal outcome and bounded result steps for historical shapes', async () => {
  const fixture = makeService({ readSessionEvents: async () => [] });
  const cases = [
    {
      runId: 'wf-reject',
      status: 'Completed',
      stage: 'failed',
      run: {
        status: 'Completed',
        stage: 'failed',
        projections: { kernelState: { events: transitionEvents([[1, 'triage', 'failed', 'reject']]) } },
      },
      rows: [
        ['kernel.system_step:triage', { output: { triage: { route: 'reject', summary: 'Directory scan is not implementable.' } }, session_id: 'task-triage' }],
      ],
      outcome: { state: 'unsuccessful', reason: 'Directory scan is not implementable.', source: 'triage', verified: 'none' },
      steps: [stepShape('triage', 'triage', 'task-triage', 'Directory scan is not implementable.')],
      summary: '',
      evidence: [],
    },
    {
      runId: 'wf-block',
      status: 'Completed',
      stage: 'failed',
      run: {
        status: 'Completed',
        stage: 'failed',
        projections: {
          kernelState: {
            events: transitionEvents([
              [1, 'triage', 'assess', 'proceed'],
              [2, 'assess', 'failed', 'block'],
            ]),
          },
        },
      },
      rows: [
        ['kernel.system_step:triage', { output: { triage: { route: 'proceed', summary: 'Proceed.' } }, session_id: 'task-triage' }],
        ['kernel.system_step:assess_code', { output: { assess: { verdict: 'block', round: 1, findings: ['Missing acceptance criteria'] } }, session_id: 'task-assess' }],
      ],
      outcome: { state: 'unsuccessful', reason: 'Assessment verdict \'block\': Missing acceptance criteria', source: 'assess', verified: 'none' },
      steps: [
        stepShape('triage', 'triage', 'task-triage', 'Proceed.'),
        stepShape('assess', 'assess_code', 'task-assess', 'Assessment verdict: block. Findings: Missing acceptance criteria'),
      ],
      summary: '',
      evidence: [],
    },
    {
      runId: 'wf-branch',
      status: 'Completed',
      stage: 'failed',
      run: {
        status: 'Completed',
        stage: 'failed',
        tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'failed' }],
        projections: {
          kernelState: {
            events: transitionEvents([
              [1, 'triage', 'assess', 'proceed'],
              [2, 'assess', 'execute', 'proceed'],
              [3, 'execute', 'failed', 'fail'],
            ]),
          },
        },
      },
      rows: [
        ['kernel.plan:engineering', { output: { tasks: [{ id: 't1', agent: 'coder', input: { goal: 'write code' } }, { id: 't2', agent: 'tester', input: { goal: 'run tests' } }] }, session_id: 'task-plan' }],
        ['kernel.branch_task:t1', { output: { taskId: 't1', summary: 'Wrote the code.', evidence: ['created src/a.js'] }, session_id: 'task-t1', observed_changes: [{ path: 'src/a.js', kind: 'created' }] }],
        ['kernel.branch_task:t2', { output: { taskId: 't2', summary: 'Tests failed on empty input.', evidence: ['tests failed'] }, session_id: 'task-t2' }],
      ],
      outcome: { state: 'unsuccessful', reason: 'Tests failed on empty input.', source: 'branch', verified: 'recorded' },
      steps: [
        stepShape('execute', 'plan', 'task-plan', 't1 (coder): write code; t2 (tester): run tests'),
        stepShape('execute', 'branch_task:t1', 'task-t1', 'Wrote the code.'),
        stepShape('execute', 'branch_task:t2', 'task-t2', 'Tests failed on empty input.'),
      ],
      summary: '',
      evidence: ['created src/a.js', 'tests failed'],
    },
    {
      runId: 'wf-budget',
      status: 'Completed',
      stage: 'failed',
      run: {
        status: 'Completed',
        stage: 'failed',
        error: TRANSITION_LIMIT_TEXT,
        projections: { kernelState: { events: transitionEvents([[1, 'assess', 'failed', 'fail']]) } },
      },
      rows: [
        ['kernel.system_step:assess_code', { output: { assess: { verdict: 'revise', round: 3, findings: 'Re-check assumptions.' } }, session_id: 'task-assess' }],
      ],
      outcome: { state: 'unsuccessful', reason: TRANSITION_LIMIT_TEXT, source: 'transition_limit', verified: 'none' },
      steps: [stepShape('assess', 'assess_code', 'task-assess', 'Assessment verdict: revise. Findings: Re-check assumptions.')],
      summary: '',
      evidence: [],
    },
    {
      runId: 'wf-waiting',
      status: 'Waiting',
      stage: 'awaiting_human',
      run: {
        status: 'Waiting',
        stage: 'awaiting_human',
        projections: { kernelState: { phase: 'human', state: { pendingRole: 'owner' } } },
      },
      rows: [],
      outcome: { state: 'needs_input', reason: 'Waiting for owner input.', source: 'human_wait', verified: 'none' },
      steps: [],
      summary: '',
      evidence: [],
    },
    {
      runId: 'wf-cancelled',
      status: 'Cancelled',
      stage: 'execute',
      run: { status: 'Cancelled', stage: 'execute' },
      rows: [],
      outcome: { state: 'cancelled', reason: 'Workflow run was cancelled.', source: 'engine', verified: 'none' },
      steps: [],
      summary: '',
      evidence: [],
    },
    {
      runId: 'wf-kernel',
      status: 'Failed',
      stage: 'execute',
      run: { status: 'Failed', stage: 'execute', error: 'workflow stalled: no executable work within the retry window' },
      rows: [],
      outcome: { state: 'execution_error', reason: 'workflow stalled: no executable work within the retry window', source: 'stall', verified: 'none' },
      steps: [],
      summary: '',
      evidence: [],
    },
    {
      runId: 'wf-success',
      status: 'Completed',
      stage: 'done',
      run: {
        status: 'Completed',
        stage: 'done',
        projections: {
          kernelState: {
            events: transitionEvents([
              [1, 'triage', 'assess', 'proceed'],
              [2, 'assess', 'execute', 'proceed'],
              [3, 'execute', 'done', 'complete'],
            ]),
          },
        },
      },
      rows: [
        ['kernel.system_step:triage', { output: { triage: { route: 'proceed', summary: 'Proceed.' } }, session_id: 'task-triage' }],
        ['kernel.system_step:assess_code', { output: { assess: { verdict: 'proceed', round: 1, findings: [] } }, session_id: 'task-assess' }],
        ['kernel.plan:engineering', { output: { tasks: [{ id: 't1', agent: 'coder', input: {} }] }, session_id: 'task-plan' }],
        ['kernel.branch_task:t1', { output: { taskId: 't1', summary: 'Implemented the change.', evidence: [] }, session_id: 'task-t1' }],
        ['kernel.synthesize:main', { output: { output: { summary: 'Implemented and verified.', evidence: [] } }, session_id: 'task-synth' }],
      ],
      outcome: { state: 'succeeded', reason: 'Implemented and verified.', source: 'synthesize', verified: 'none' },
      steps: [
        stepShape('triage', 'triage', 'task-triage', 'Proceed.'),
        stepShape('assess', 'assess_code', 'task-assess', 'Assessment verdict: proceed'),
        stepShape('execute', 'plan', 'task-plan', 't1 (coder)'),
        stepShape('execute', 'branch_task:t1', 'task-t1', 'Implemented the change.'),
        stepShape('execute', 'synthesize', 'task-synth', 'Implemented and verified.'),
      ],
      summary: 'Implemented and verified.',
      evidence: [],
    },
  ];
  try {
    for (const entry of cases) {
      addRun(fixture.storage, {
        runId: entry.runId, status: entry.status, stage: entry.stage,
        title: entry.runId, description: `Case ${entry.runId}`, run: entry.run,
      });
      entry.rows.forEach(([operationKey, state], index) => {
        addActivity(fixture.storage, entry.runId, `${entry.runId}:${operationKey}`, state, index + 1);
      });
      const view = await fixture.service.getWorkflow(entry.runId);
      assert.deepEqual(view.outcome, entry.outcome, `${entry.runId}: top-level outcome`);
      assert.deepEqual(view.detail.outcome, entry.outcome, `${entry.runId}: detail outcome`);
      assert.deepEqual(view.result, view.detail.result, `${entry.runId}: result mirrored in detail`);
      assert.equal(view.result.summary, entry.summary, `${entry.runId}: summary`);
      assert.deepEqual(view.result.steps, entry.steps, `${entry.runId}: steps`);
      assert.deepEqual(view.result.evidence, entry.evidence, `${entry.runId}: evidence`);
      assert.equal(view.result.truncated, false, `${entry.runId}: truncated`);
      assert.equal(view.detail.diagnostics.artifacts_status, view.outcome.verified, `${entry.runId}: verified mirrors diagnostics`);
      assert.ok(view.result.steps.length <= MAX_RESULT_STEPS);
      for (const step of view.result.steps) assert.ok(step.text.length <= MAX_RESULT_TEXT);
    }
  } finally {
    await fixture.cleanup();
  }
});

test('workflowResult maps investigate_step rows, final answer summary and bounded evidence', () => {
  const rows = [
    row('wf-inv:kernel.system_step:investigate_step:10', {
      step: 10,
      output: {
        investigate: {
          decision: 'finish',
          answer: {
            text: 'The total is 120 in docs/notes.md',
            evidence: [
              { path: 'docs/notes.md', line: 1, quote: 'invoice total is stored here: 120' },
              { path: 'src/a.js' },
            ],
          },
        },
      },
      session_id: 'task-10',
    }),
    row('wf-inv:kernel.system_step:investigate_step:2', {
      step: 2,
      output: { investigate: { decision: 'ask', question: 'Which total?' } },
      session_id: 'task-2',
    }),
    row('wf-inv:kernel.system_step:investigate_step:1', {
      step: 1,
      output: { investigate: { decision: 'tool', observation: 'read_workspace_text({"path":"a.txt"}) -> hello world' } },
      session_id: 'task-1',
    }),
  ];
  const result = workflowResult({ run: {}, activityRows: rows });
  assert.deepEqual(result.steps, [
    { stage: 'investigate', activity: 'investigate_step', sessionId: 'task-1', text: 'read_workspace_text({"path":"a.txt"}): hello world' },
    { stage: 'investigate', activity: 'investigate_step', sessionId: 'task-2', text: 'Asked: Which total?' },
    { stage: 'investigate', activity: 'investigate_step', sessionId: 'task-10', text: 'The total is 120 in docs/notes.md' },
  ]);
  assert.equal(result.summary, 'The total is 120 in docs/notes.md');
  assert.deepEqual(result.evidence, [
    'docs/notes.md:1 — invoice total is stored here: 120',
    'src/a.js',
  ]);
  assert.equal(result.truncated, false);

  const noAnswer = workflowResult({
    run: {},
    activityRows: [rows[2]],
  });
  assert.equal(noAnswer.summary, null);
  assert.deepEqual(noAnswer.steps.map((step) => step.activity), ['investigate_step']);
});

test('GET detail exposes investigation needs_input question, owner reply actions, final answer and budget failure', async () => {
  const fixture = makeService({ readSessionEvents: async () => [], activityToken: 'callback-token' });
  const template = {
    id: 'deepkode-investigate',
    initialStage: 'investigate',
    stages: {
      investigate: {
        steady: true,
        actions: {
          continue: { to: 'investigate', kind: 'system' },
          ask: { to: 'awaiting_owner', kind: 'system' },
          finish: { to: 'done', kind: 'system' },
          fail: { to: 'failed', kind: 'system' },
        },
      },
      awaiting_owner: {
        steady: true,
        pendingRole: 'owner',
        actions: {
          clarify: { to: 'investigate', kind: 'human' },
          stop: { to: 'failed', kind: 'human' },
        },
      },
      done: { final: true },
      failed: { final: true },
    },
  };
  const context = { projectId: 'p-1', cardId: 'c-1', organizationId: 'p-1', workflowTemplate: template };
  const question = 'Which invoice total should be authoritative?';
  const answerText = 'The total is 120 in docs/notes.md';
  const budgetText = 'Investigation step budget of 2 steps reached; stopping with an explicit budget finish and no further tool calls.';
  const observationText = 'read_workspace_text({"path":"docs/notes.md"}) -> invoice total is stored here: 120';
  fixture.board.projection.projects['p-1'].cards['c-1'] = {
    id: 'c-1', title: 'Investigation', description: 'Investigate invoice total', kind: 'workflow', executions: {},
  };
  try {
    addRun(fixture.storage, {
      runId: 'wf-inv-wait',
      status: 'Waiting',
      stage: 'awaiting_owner',
      context,
      run: {
        revision: 3,
        status: 'Waiting',
        stage: 'awaiting_owner',
        projections: { kernelState: { phase: 'human', state: { pendingRole: 'owner' } } },
      },
    });
    addActivity(fixture.storage, 'wf-inv-wait', 'wf-inv-wait:kernel.system_step:investigate_step:1', {
      step: 1,
      output: { investigate: { decision: 'tool', observation: observationText } },
      session_id: 'task-1',
    }, 1);
    addActivity(fixture.storage, 'wf-inv-wait', 'wf-inv-wait:kernel.system_step:investigate_step:2', {
      step: 2,
      output: { investigate: { decision: 'ask', question } },
      session_id: 'task-2',
    }, 2);

    const waiting = await fixture.service.getWorkflow('wf-inv-wait');
    assert.deepEqual(waiting.outcome, {
      state: 'needs_input',
      reason: question,
      source: 'investigate',
      verified: 'none',
    });
    assert.ok(waiting.waitId, 'investigation owner wait exposes a wait identity');
    assert.equal(waiting.wait_id, waiting.waitId);
    assert.deepEqual(waiting.waitActions, ['clarify', 'stop']);
    assert.deepEqual(waiting.result.steps.map((step) => step.activity), ['investigate_step', 'investigate_step']);

    addRun(fixture.storage, {
      runId: 'wf-inv-done',
      status: 'Completed',
      stage: 'done',
      context,
      run: {
        status: 'Completed',
        stage: 'done',
        projections: { kernelState: { events: transitionEvents([[1, 'investigate', 'done', 'finish']]) } },
      },
    });
    addActivity(fixture.storage, 'wf-inv-done', 'wf-inv-done:kernel.system_step:investigate_step:1', {
      step: 1,
      output: { investigate: { decision: 'tool', observation: observationText } },
      session_id: 'task-1',
    }, 1);
    addActivity(fixture.storage, 'wf-inv-done', 'wf-inv-done:kernel.system_step:investigate_step:2', {
      step: 2,
      output: {
        investigate: {
          decision: 'finish',
          answer: {
            text: answerText,
            evidence: [{ path: 'docs/notes.md', line: 1, quote: 'invoice total is stored here: 120' }],
          },
        },
      },
      session_id: 'task-2',
    }, 2);
    const done = await fixture.service.getWorkflow('wf-inv-done');
    assert.deepEqual(done.outcome, {
      state: 'succeeded',
      reason: answerText,
      source: 'investigate',
      verified: 'none',
    });
    assert.equal(done.result.summary, answerText);
    assert.deepEqual(done.result.evidence, ['docs/notes.md:1 — invoice total is stored here: 120']);
    assert.deepEqual(done.detail.result.steps, [
      { stage: 'investigate', activity: 'investigate_step', sessionId: 'task-1', text: observationText.replace(' -> ', ': ') },
      { stage: 'investigate', activity: 'investigate_step', sessionId: 'task-2', text: answerText },
    ]);

    addRun(fixture.storage, {
      runId: 'wf-inv-budget',
      status: 'Completed',
      stage: 'failed',
      context,
      run: {
        status: 'Completed',
        stage: 'failed',
        projections: { kernelState: { events: transitionEvents([[1, 'investigate', 'failed', 'fail']]) } },
      },
    });
    addActivity(fixture.storage, 'wf-inv-budget', 'wf-inv-budget:kernel.system_step:investigate_step:1', {
      step: 1,
      output: { investigate: { decision: 'tool', observation: observationText } },
      session_id: 'task-1',
    }, 1);
    addActivity(fixture.storage, 'wf-inv-budget', 'wf-inv-budget:kernel.system_step:investigate_step:2', {
      step: 2,
      output: { investigate: { decision: 'finish', answer: { text: budgetText, evidence: [] }, budgetExhausted: true } },
      session_id: 'task-2',
    }, 2);
    const budget = await fixture.service.getWorkflow('wf-inv-budget');
    assert.deepEqual(budget.outcome, {
      state: 'unsuccessful',
      reason: budgetText,
      source: 'investigate',
      verified: 'none',
    });
    assert.equal(budget.result.summary, budgetText);
    assert.deepEqual(budget.result.evidence, []);
  } finally {
    await fixture.cleanup();
  }
});

test('workflowResult orders by stage then operation key, skips malformed rows, and bounds output', () => {
  const longText = 'x'.repeat(MAX_RESULT_TEXT + 300);
  const rows = [
    row('wf-1:kernel.synthesize:main', { output: { output: { summary: longText, evidence: ['created notes.txt'] } }, session_id: 'task-synth' }),
    row('wf-1:kernel.branch_task:t2', { output: { taskId: 't2', summary: 'second', evidence: [] }, session_id: 'task-t2' }),
    { operation_key: 'wf-1:kernel.branch_task:bad', state_json: '{broken-json' },
    row('wf-1:kernel.system_step:assess_code', { output: { assess: { verdict: 'proceed', findings: ['fine'] } }, session_id: 'task-assess' }),
    row('wf-1:kernel.branch_task:t1', { output: { taskId: 't1', summary: longText, evidence: [] }, session_id: 'task-t1' }),
    { operation_key: 'wf-1:kernel.rule:routeTriage', state_json: JSON.stringify({ output: { action: 'proceed' } }) },
    row('wf-1:kernel.plan:engineering', { output: { tasks: [{ id: 't1', agent: 'coder', input: {} }] }, session_id: 'task-plan' }),
    row('wf-1:kernel.system_step:triage', { output: { triage: { route: 'proceed', summary: 'Proceed.' } }, session_id: 'task-triage' }),
    { operation_key: 'wf-1:kernel.branch_task:t3', state_json: JSON.stringify(null) },
    'not-a-row',
  ];
  const result = workflowResult({ run: {}, activityRows: rows });
  assert.deepEqual(
    result.steps.map((step) => step.activity),
    ['triage', 'assess_code', 'plan', 'branch_task:t1', 'branch_task:t2', 'synthesize'],
  );
  assert.equal(result.steps[3].text.length, MAX_RESULT_TEXT);
  assert.equal(result.summary.length, MAX_RESULT_TEXT);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.evidence, ['created notes.txt']);

  const many = Array.from({ length: MAX_RESULT_STEPS + 8 }, (_, index) => row(
    `wf-1:kernel.branch_task:t${String(index).padStart(2, '0')}`,
    { output: { taskId: `t${index}`, summary: `task ${index}`, evidence: [] }, session_id: `task-t${index}` },
  ));
  const capped = workflowResult({ run: {}, activityRows: many });
  assert.equal(capped.steps.length, MAX_RESULT_STEPS);
  assert.equal(capped.truncated, true);
  assert.equal(capped.summary, '');

  const empty = workflowResult({ run: null, activityRows: null });
  assert.deepEqual(empty, { summary: '', steps: [], evidence: [], truncated: false });
});

test('workflowResult maps coordination plan, specialist observations/finishes, synth and tasks', () => {
  const plan = {
    tasks: [
      { id: 't1', role: 'researcher', goal: 'read notes', dependsOn: [] },
      { id: 't2', role: 'reviewer', goal: 'review notes', dependsOn: ['t1'] },
      { id: 't3', role: 'reasoner', goal: 'wait', dependsOn: [] },
    ],
  };
  const rows = [
    row('wf-coord:kernel.system_step:coordinator_plan:1', {
      output: { plan: { decision: 'dispatch', plan } },
      session_id: 'task-plan',
    }),
    row('wf-coord:kernel.system_step:coordinate_step:1', {
      output: {
        coordinate: {
          decision: 'continue', taskId: 't1', role: 'researcher',
          observation: 'read_workspace_text({"path":"notes.txt"}) -> total 120',
        },
      },
      session_id: 'task-1',
    }),
    row('wf-coord:kernel.system_step:coordinate_step:2', {
      output: {
        coordinate: {
          decision: 'synthesize', taskId: 't2', role: 'reviewer',
          taskResult: { taskId: 't2', answer: { text: 'reviewed evidence', evidence: [] } },
        },
      },
      session_id: 'task-2',
    }),
    row('wf-coord:kernel.system_step:coordinator_synth:1', {
      output: {
        coordinator: {
          decision: 'finish',
          answer: {
            text: 'The invoice total is 120',
            evidence: [{ path: 'notes.txt', line: 1, quote: 'total 120' }],
          },
        },
      },
      session_id: 'task-synth',
    }),
  ];
  const result = workflowResult({ run: {}, activityRows: rows });
  assert.deepEqual(result.steps, [
    { stage: 'plan', activity: 'coordinator_plan', sessionId: 'task-plan', text: 'Coordinated plan: 3 tasks: t1 researcher: read notes; t2 reviewer: review notes; t3 reasoner: wait' },
    { stage: 'coordinate', activity: 'coordinate_step', sessionId: 'task-1', text: 'task t1 researcher: read_workspace_text({"path":"notes.txt"}) -> total 120' },
    { stage: 'coordinate', activity: 'coordinate_step', sessionId: 'task-2', text: 'task t2 reviewer finished: reviewed evidence' },
    { stage: 'synth', activity: 'coordinator_synth', sessionId: 'task-synth', text: 'Synthesis: The invoice total is 120' },
  ]);
  assert.equal(result.summary, 'The invoice total is 120');
  assert.deepEqual(result.evidence, ['notes.txt:1 — total 120']);
  assert.deepEqual(result.tasks, [
    { id: 't1', role: 'researcher', dependsOn: [], status: 'pending' },
    { id: 't2', role: 'reviewer', dependsOn: ['t1'], status: 'done', summary: 'reviewed evidence' },
    { id: 't3', role: 'reasoner', dependsOn: [], status: 'pending' },
  ]);
  assert.equal(result.truncated, false);
});

test('GET detail exposes coordination outcome, result steps, tasks and evidence', async () => {
  const fixture = makeService({ readSessionEvents: async () => [] });
  const plan = {
    tasks: [
      { id: 't1', role: 'researcher', goal: 'read notes', dependsOn: [] },
      { id: 't2', role: 'reviewer', goal: 'review notes', dependsOn: ['t1'] },
    ],
  };
  const template = { id: 'deepkode-coordination', initialStage: 'plan', stages: {} };
  try {
    addRun(fixture.storage, {
      runId: 'wf-coord-detail',
      status: 'Completed',
      stage: 'done',
      context: { projectId: 'p-1', cardId: 'c-1', organizationId: 'p-1', workflowTemplate: template },
      run: {
        status: 'Completed',
        stage: 'done',
        projections: { kernelState: { events: transitionEvents([[1, 'synth', 'done', 'finish']]) } },
      },
    });
    addActivity(fixture.storage, 'wf-coord-detail', 'wf-coord-detail:kernel.system_step:coordinator_plan:1', {
      output: { plan: { decision: 'dispatch', plan } },
      session_id: 'task-plan',
    }, 1);
    addActivity(fixture.storage, 'wf-coord-detail', 'wf-coord-detail:kernel.system_step:coordinate_step:1', {
      output: {
        coordinate: {
          decision: 'synthesize', taskId: 't1', role: 'researcher',
          taskResult: { taskId: 't1', answer: { text: 'found total 120', evidence: [] } },
        },
      },
      session_id: 'task-1',
    }, 2);
    addActivity(fixture.storage, 'wf-coord-detail', 'wf-coord-detail:kernel.system_step:coordinator_synth:1', {
      output: {
        coordinator: {
          decision: 'finish',
          answer: {
            text: 'The invoice total is 120',
            evidence: [{ path: 'notes.txt', line: 1, quote: 'total 120' }],
          },
        },
      },
      session_id: 'task-synth',
    }, 3);

    const view = await fixture.service.getWorkflow('wf-coord-detail');
    assert.deepEqual(view.outcome, {
      state: 'succeeded',
      reason: 'The invoice total is 120',
      source: 'coordination',
      verified: 'none',
    });
    assert.equal(view.result.summary, 'The invoice total is 120');
    assert.deepEqual(view.result.steps, [
      { stage: 'plan', activity: 'coordinator_plan', sessionId: 'task-plan', text: 'Coordinated plan: 2 tasks: t1 researcher: read notes; t2 reviewer: review notes' },
      { stage: 'coordinate', activity: 'coordinate_step', sessionId: 'task-1', text: 'task t1 researcher finished: found total 120' },
      { stage: 'synth', activity: 'coordinator_synth', sessionId: 'task-synth', text: 'Synthesis: The invoice total is 120' },
    ]);
    assert.deepEqual(view.result.evidence, ['notes.txt:1 — total 120']);
    assert.deepEqual(view.result.tasks, [
      { id: 't1', role: 'researcher', dependsOn: [], status: 'done', summary: 'found total 120' },
      { id: 't2', role: 'reviewer', dependsOn: ['t1'], status: 'pending' },
    ]);
    assert.equal(view.detail.diagnostics.artifacts_status, 'none');
  } finally {
    await fixture.cleanup();
  }
});

test('workflowResult maps implement proposal, verification and propose/apply/verify/repair steps', () => {
  const digest = 'a'.repeat(64);
  const scopeDigest = 'b'.repeat(64);
  const proposal = {
    summary: 'Add greeting module',
    digest,
    scopeDigest,
    totalBytes: 12,
    files: [
      { path: 'src/greet.js', kind: 'create', content: 'hi\n' },
      { path: 'old.txt', kind: 'delete' },
    ],
  };
  const rows = [
    row('wf-imp:kernel.system_step:propose_change:1', {
      step: 1,
      session_id: 'task-1',
      tool: { name: 'list_workspace', args: { path: '.' } },
      output: { propose: { decision: 'tool', observation: 'list_workspace({"path":"."}) -> {"entries":[]}' } },
    }),
    row('wf-imp:kernel.system_step:propose_change:2', {
      step: 2,
      session_id: 'task-2',
      output: { propose: { decision: 'propose', proposal } },
    }),
    row('wf-imp:host.approval:3', {
      actor: 'owner',
      operationId: 'op-1',
      proposalDigest: digest,
      scopeDigest,
      revision: '3',
      expiresAt: 123456,
    }),
    row('wf-imp:kernel.system_step:apply_change:1', {
      step: 1,
      output: { apply: { status: 'applied', files: [{ path: 'src/greet.js', kind: 'create', sha256: 'c'.repeat(64) }] } },
    }),
    row('wf-imp:kernel.system_step:verify_change:1', {
      step: 1,
      output: { verify: { passed: false, exitCode: 1, tail: 'AssertionError: boom', repairCount: 1, sandboxDigest: 'd'.repeat(64) } },
    }),
    row('wf-imp:kernel.system_step:repair_change:1', {
      step: 1,
      output: { repair: { decision: 'repaired', proposal: { ...proposal, summary: 'v2' } } },
      session_id: 'task-r',
    }),
    row('wf-imp:host.effect:' + digest, {
      status: 'done', at: 1, result: [{ path: 'src/greet.js', sha256: 'c'.repeat(64) }],
    }),
  ];
  const result = workflowResult({ run: {}, activityRows: rows });
  assert.deepEqual(result.steps.map((step) => `${step.stage}:${step.activity}`), [
    'propose:propose_change',
    'propose:propose_change',
    'apply:apply_change',
    'verify:verify_change',
    'repair:repair_change',
  ]);
  assert.equal(result.steps[0].text, 'list_workspace({"path":"."}): {"entries":[]}');
  assert.match(result.steps[1].text, /Proposed change \(2 files\): Add greeting module/);
  assert.match(result.steps[2].text, /Applied 1 file in sandbox: src\/greet\.js/);
  assert.match(result.steps[3].text, /Verification failed \(exit code 1\)\. AssertionError: boom/);
  assert.match(result.steps[4].text, /Revised proposal: v2/);
  assert.deepEqual(result.proposal, {
    status: 'applied',
    summary: 'Add greeting module',
    digest,
    scopeDigest,
    files: [
      { path: 'src/greet.js', kind: 'create' },
      { path: 'old.txt', kind: 'delete' },
    ],
    totalBytes: 12,
    verifyCommand: 'node --test',
    approvalExpiresAt: 123456,
  });
  assert.deepEqual(result.verification, {
    passed: false,
    exitCode: 1,
    repairCount: 1,
    tail: 'AssertionError: boom',
  });

  // Approved-but-not-yet-applied proposal status + expiry for display.
  const approved = workflowResult({
    run: {},
    activityRows: [rows[1], rows[2]],
  });
  assert.equal(approved.proposal.status, 'approved');
  assert.equal(approved.proposal.approvalExpiresAt, 123456);
  assert.equal(approved.verification, null);

  const rejected = workflowResult({
    run: {},
    activityRows: [rows[1], row('wf-imp:host.approval:4', { action: 'reject' })],
  });
  assert.equal(rejected.proposal.status, 'rejected');
  assert.equal(rejected.proposal.approvalExpiresAt, undefined);

  // Refused apply status is surfaced without inventing a verification.
  const refused = workflowResult({
    run: {},
    activityRows: [
      rows[1],
      row('wf-imp:kernel.system_step:apply_change:1', {
        step: 1, output: { apply: { status: 'refused', reason: 'APPROVAL_EXPIRED', files: [] } },
      }),
    ],
  });
  assert.equal(refused.proposal.status, 'refused');
  assert.match(refused.steps.at(-1).text, /Apply refused: APPROVAL_EXPIRED/);
});
