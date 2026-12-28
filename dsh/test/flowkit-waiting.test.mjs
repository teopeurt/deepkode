// Host driver waiting/suspension and race-safe projection tests (R5/R6):
// a Waiting human run must not consume the idle stall budget, must keep SLA
// ticks, wake after an Update reply, cancel cleanly, recover after restart and
// never regress terminal/revision projections.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../deepkode-storage.js';
import { createFlowkitService } from '../rc3/deepkode-flowkit.js';

const HUMAN_TEMPLATE = {
  id: 'deepkode-engineering',
  version: 1,
  roles: ['system'],
  initialStage: 'awaiting_human',
  stages: {
    awaiting_human: {
      pendingRole: 'owner',
      actions: {
        approve: { to: 'approved', kind: 'human' },
        deny: { to: 'denied', kind: 'human' },
      },
    },
    approved: { final: true },
    denied: { final: true },
  },
  rules: {
    routeTriage: { label: 'Route triage', type: 'route', source: 'triage.route', mapping: { approve: 'approve', deny: 'deny' } },
    routeAssess: { label: 'Route assessment', type: 'route', source: 'assess.verdict', mapping: { approve: 'approve', deny: 'deny' } },
    allTasksCompleted: { label: 'All tasks completed', type: 'all_tasks_completed', success: 'approve', failure: 'deny' },
  },
};

const clone = (value) => JSON.parse(JSON.stringify(value));

function waitingRun(revision = 3) {
  return {
    revision,
    status: 'Waiting',
    stage: 'awaiting_human',
    input: { projectId: 'p-1', cardId: 'c-1', organizationId: 'p-1' },
    projections: {
      kernelState: { phase: 'human', state: { pendingRole: 'owner' } },
    },
  };
}

function fakeClient(script = {}) {
  const calls = { startKernel: [], status: [], work: [], tick: [], cancel: [], updateKernel: [] };
  const queue = (method, fallback) => async (req) => {
    calls[method].push(req);
    const spec = script[method];
    if (typeof spec === 'function') return spec(req);
    const next = Array.isArray(spec) ? spec.shift() : undefined;
    if (next === undefined) return fallback(req);
    return typeof next === 'function' ? next(req) : next;
  };
  return {
    calls,
    startKernel: queue('startKernel', () => ({ run: waitingRun() })),
    status: queue('status', () => ({ run: waitingRun() })),
    work: queue('work', () => ({ run: waitingRun(), worked: false })),
    tick: queue('tick', () => ({ run: waitingRun() })),
    cancel: queue('cancel', () => ({ run: { status: 'Cancelled', stage: 'awaiting_human', revision: 4 } })),
    updateKernel: queue('updateKernel', () => ({ run: { status: 'Running', stage: 'awaiting_human', revision: 4 } })),
    close() {},
  };
}

const fakeActivities = () => ({
  'kernel.system_step': async () => ({ ok: true, output: {} }),
  'kernel.plan': async () => ({ ok: true, output: { tasks: [] } }),
  'kernel.branch_task': async () => ({ ok: true, output: {} }),
  'kernel.synthesize': async () => ({ ok: true, output: {} }),
  'kernel.rule': async () => ({ ok: true, output: { action: null } }),
});

function makeFixture({ client, config = {}, preinsert = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-waiting-'));
  const storage = new Storage(join(dir, 'test.db'));
  storage.upsertProject('p-1', 'P1', join(tmpdir(), 'fk-proj'), '{}');
  storage.upsertCard({
    id: 'c-1', project_id: 'p-1', title: 'Human gate', description: 'Wait',
    kind: 'workflow', milestone: null, criteria: null, deps: [], budget: null, created_at: 1,
  });
  const board = {
    projection: {
      projects: {
        'p-1': {
          id: 'p-1', name: 'P1', path: join(tmpdir(), 'fk-proj'), chats: {},
          cards: {
            'c-1': {
              id: 'c-1', title: 'Human gate', description: 'Wait', kind: 'workflow',
              milestone: null, criteria: null, deps: [], created_at: 1,
            },
          },
        },
      },
    },
    ensureCard(pid, card) {
      board.projection.projects[pid].cards[card.id] = card;
    },
  };
  if (preinsert) {
    storage.createWorkflowRun({
      run_id: preinsert.run_id, namespace: 'deepkode', card_id: 'c-1', project_id: 'p-1',
      status: preinsert.status, stage: preinsert.stage,
      run_json: JSON.stringify(preinsert.run),
      context_json: JSON.stringify({
        projectId: 'p-1', cardId: 'c-1', organizationId: 'p-1', workflowTemplate: HUMAN_TEMPLATE,
      }),
    });
  }
  const tasks = { assertLocalCardReady() {} };
  const service = createFlowkitService({
    board,
    storage,
    tasks,
    config: {
      socket: '/test-flowkit.sock',
      activityToken: 'callback-token',
      activitySocket: join(dir, 'activity.sock'),
      namespace: 'deepkode',
      ...config,
    },
    clientFactory: () => client,
    activities: fakeActivities(),
    createBridge: () => ({ async start() {}, async stop() {}, address() { return ''; } }),
    pollDelayMs: config.pollDelayMs ?? 1,
    maxIdleCycles: config.maxIdleCycles ?? 3,
  });
  return {
    dir, storage, board, tasks, service,
    cleanup: async () => {
      await service.stop();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitFor(predicate, { timeoutMs = 1500, stepMs = 5 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  assert.fail('timed out waiting for condition');
}

// ---------- waiting does not consume the stall counter ----------

test('Waiting run suspends without consuming maxIdleCycles, keeps ticks, and does not call Work', async () => {
  const client = fakeClient({
    startKernel: [{ run: waitingRun() }],
    status: () => ({ run: waitingRun() }),
    tick: () => ({ run: waitingRun() }),
    cancel: () => ({ run: { status: 'Cancelled', stage: 'awaiting_human', revision: 4 } }),
  });
  const fixture = makeFixture({ client, config: { maxIdleCycles: 2, pollDelayMs: 1 } });
  try {
    const { runId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      title: 'Human gate',
      description: 'Needs an owner decision',
    });
    await waitFor(() => client.calls.tick.length >= 10);
    const row = fixture.storage.getWorkflowRun(runId);
    assert.equal(row.status, 'Waiting');
    assert.equal(row.stage, 'awaiting_human');
    assert.equal(JSON.parse(row.run_json).status, 'Waiting');
    assert.equal(client.calls.work.length, 0);
    assert.ok(client.calls.status.length >= 10);
    assert.ok(client.calls.tick.length >= 10);

    const cancelled = await fixture.service.cancelWorkflow(runId);
    assert.equal(cancelled.status, 'Cancelled');
    await fixture.service.driverSettled(runId);
    assert.equal(fixture.storage.getWorkflowRun(runId).status, 'Cancelled');
  } finally {
    await fixture.cleanup();
  }
});

test('update reply wakes a suspended waiting driver promptly even with a long poll delay', async () => {
  let current = waitingRun();
  const client = fakeClient({
    startKernel: [() => ({ run: clone(current) })],
    status: () => ({ run: clone(current) }),
    tick: () => ({ run: clone(current) }),
    updateKernel: () => {
      current = { status: 'Running', stage: 'awaiting_human', revision: 4 };
      return { run: clone(current) };
    },
    work: () => {
      current = { status: 'Completed', stage: 'approved', revision: 5 };
      return { run: clone(current), worked: true };
    },
  });
  const fixture = makeFixture({ client, config: { pollDelayMs: 30_000, maxIdleCycles: 1 } });
  try {
    fixture.service.saveDefinition({ definition: HUMAN_TEMPLATE, layout: {} });
    const { runId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      cardId: 'c-1',
      title: 'Human gate',
      description: 'Wake on reply',
    });
    await waitFor(() => client.calls.tick.length >= 1 && client.calls.status.length >= 1);
    // Let the driver enter its long waiting delay.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const detail = await fixture.service.getWorkflow(runId);
    assert.ok(detail.waitId);

    const updated = await fixture.service.updateWorkflow(runId, {
      operationId: 'op-wake',
      expectedRevision: '3',
      action: 'approve',
      confirmLocal: false,
      waitId: detail.waitId,
    });
    assert.equal(updated.status, 'Running');

    await Promise.race([
      fixture.service.driverSettled(runId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('driver was not woken after reply')), 1200)),
    ]);
    const row = fixture.storage.getWorkflowRun(runId);
    assert.equal(row.status, 'Completed');
    assert.equal(row.stage, 'approved');
    assert.equal(client.calls.work.length, 1);
  } finally {
    await fixture.cleanup();
  }
});

// ---------- cancel/recovery ----------

test('cancel while waiting persists Cancelled and stale reads cannot regress the terminal projection', async () => {
  let stale = waitingRun(3);
  const client = fakeClient({
    startKernel: [{ run: waitingRun(3) }],
    status: () => ({ run: clone(stale) }),
    tick: () => ({ run: clone(stale) }),
    cancel: () => ({ run: { status: 'Cancelled', stage: 'awaiting_human', revision: 4 } }),
  });
  const fixture = makeFixture({ client, config: { pollDelayMs: 1 } });
  try {
    const { runId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      title: 'Human gate',
      description: 'Cancel while waiting',
    });
    await waitFor(() => client.calls.tick.length >= 2);
    await fixture.service.cancelWorkflow(runId);
    await fixture.service.driverSettled(runId);
    assert.equal(fixture.storage.getWorkflowRun(runId).status, 'Cancelled');

    // A late status read carrying the older Waiting snapshot must not overwrite
    // the terminal row/response.
    stale = waitingRun(3);
    const detail = await fixture.service.getWorkflow(runId);
    assert.equal(detail.status, 'Cancelled');
    assert.equal(detail.stage, 'awaiting_human');
    const row = fixture.storage.getWorkflowRun(runId);
    assert.equal(row.status, 'Cancelled');
    assert.equal(JSON.parse(row.run_json).revision, 4);
    assert.equal(detail.waitId, undefined, 'cancelled run exposes no wait identity');
  } finally {
    await fixture.cleanup();
  }
});

test('revision projection is monotone: an older live snapshot cannot regress a newer stored run', async () => {
  const newer = {
    revision: 7,
    status: 'Running',
    stage: 'execute',
    tasks: [{ id: 't1', status: 'completed' }],
  };
  const older = {
    revision: 5,
    status: 'Running',
    stage: 'assess',
    tasks: [],
  };
  const client = fakeClient({ status: () => ({ run: older }) });
  const fixture = makeFixture({
    client,
    preinsert: { run_id: 'wf-race', status: 'Running', stage: 'execute', run: newer },
  });
  try {
    const detail = await fixture.service.getWorkflow('wf-race');
    assert.equal(detail.stage, 'execute');
    assert.deepEqual(detail.tasks, newer.tasks);
    assert.equal(detail.workflow.revision, 7);
    const row = fixture.storage.getWorkflowRun('wf-race');
    assert.equal(row.stage, 'execute');
    assert.equal(JSON.parse(row.run_json).revision, 7);
  } finally {
    await fixture.cleanup();
  }
});

test('resumeActiveWorkflows recovers a persisted Waiting run and completes it after the reply advances state', async () => {
  const statuses = [
    { run: waitingRun(3) },
    { run: { status: 'Running', stage: 'awaiting_human', revision: 4 } },
    { run: { status: 'Completed', stage: 'approved', revision: 5 } },
  ];
  const client = fakeClient({
    status: () => {
      const next = statuses.length > 1 ? statuses.shift() : statuses[0];
      return next;
    },
    work: [{ run: { status: 'Running', stage: 'awaiting_human', revision: 4 }, worked: true }],
    tick: [{ run: waitingRun(3) }],
  });
  const fixture = makeFixture({
    client,
    preinsert: { run_id: 'wf-resume', status: 'Waiting', stage: 'awaiting_human', run: waitingRun(3) },
  });
  try {
    const resumed = await fixture.service.resumeActiveWorkflows();
    assert.equal(resumed, 1);
    await fixture.service.driverSettled('wf-resume');
    const row = fixture.storage.getWorkflowRun('wf-resume');
    assert.equal(row.status, 'Completed');
    assert.equal(row.stage, 'approved');
    assert.equal(client.calls.work.length, 1);
  } finally {
    await fixture.cleanup();
  }
});
