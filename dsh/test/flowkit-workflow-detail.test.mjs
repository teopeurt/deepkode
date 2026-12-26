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

function makeService({ readSessionEvents = null, storage: existing } = {}) {
  const dir = existing ? null : mkdtempSync(join(tmpdir(), 'flowkit-workflow-detail-'));
  const storage = existing ?? new Storage(join(dir, 'test.db'));
  if (!existing) storage.upsertProject('p-1', 'P1', join(tmpdir(), 'fk-detail-proj'), '{}');
  const board = makeBoard();
  const tasks = {};
  const service = createFlowkitService({
    board,
    storage,
    tasks,
    config: { socket: null, activityToken: null, activitySocket: join(tmpdir(), 'unused.sock'), namespace: 'deepkode' },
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
      'SECRET MODEL SUMMARY', 'SECOND SECRET SUMMARY', 'DO NOT EXPOSE PROMPT OR SUMMARY',
      'PRIVATE FINDINGS', 'RAW SECRET FILE CONTENT', 'RAW SECRET SESSION BODY', 'model-ghost.txt',
    ]) {
      if (secret === 'model-ghost.txt') continue;
      assert.ok(!serialized.includes(secret), `detail leaked ${secret}`);
    }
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
