// Workflow service + API tests (plan Task 5): a fake FlowKit client (no real
// BEAM) with scripted snapshots, a fake activity bridge, injected fake
// activities, and a real temp-dir SQLite storage. The HTTP-level tests drive
// the real deepkode-api route handlers through a fake webServer/ctx.
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/flowkit-workflow.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../deepkode-storage.js';
import { createFlowkitService } from '../rc3/deepkode-flowkit.js';
import { apply as applyApi } from '../rc3/deepkode-api.js';

// ---------- fixtures ----------

function makeBoard() {
  const board = {
    ensureCards: [],
    projection: {
      projects: {
        'p-1': { id: 'p-1', name: 'P1', path: join(tmpdir(), 'fk-proj'), cards: {}, chats: {} },
      },
    },
    ensureCard(pid, card) {
      board.ensureCards.push({ pid, card });
      board.projection.projects[pid].cards[card.id] = card;
    },
  };
  return board;
}

function makeTasks() {
  const tasks = {
    assertLocalCardReadyCalls: [],
    assertLocalCardReady({ project_id }) {
      tasks.assertLocalCardReadyCalls.push(project_id);
    },
  };
  return tasks;
}

/** Scripted fake FlowKit client: records every call. A per-method FUNCTION is
 * called for every request; an ARRAY is consumed one entry per request, with
 * the fallback taking over once exhausted. */
function fakeClient(script = {}) {
  const calls = { startKernel: [], work: [], tick: [], status: [], cancel: [] };
  const callOptions = { startKernel: [], work: [], tick: [], status: [], cancel: [] };
  let closed = false;
  const queue = (method, fallback) => async (req, options) => {
    calls[method].push(req);
    callOptions[method].push(options);
    const spec = script[method];
    if (typeof spec === 'function') return spec(req, options);
    const next = Array.isArray(spec) ? spec.shift() : undefined;
    if (next === undefined) return fallback(req, options);
    return typeof next === 'function' ? next(req, options) : next;
  };
  const client = {
    calls,
    callOptions,
    get closed() { return closed; },
    startKernel: queue('startKernel', () => ({ run: { status: 'Running', stage: 'triage' } })),
    status: queue('status', () => ({ run: { status: 'Completed', stage: 'done' } })),
    work: queue('work', () => ({ run: { status: 'Running' }, worked: false })),
    tick: queue('tick', () => ({ run: { status: 'Running' } })),
    cancel: queue('cancel', () => ({ run: { status: 'Cancelled' } })),
    close() { closed = true; },
  };
  return client;
}

const fakeActivities = () => ({
  'kernel.system_step': async () => ({ ok: true, output: {} }),
  'kernel.plan': async () => ({ ok: true, output: { tasks: [] } }),
  'kernel.branch_task': async () => ({ ok: true, output: {} }),
  'kernel.synthesize': async () => ({ ok: true, output: {} }),
  'kernel.rule': async () => ({ ok: true, output: { action: null } }),
});

/**
 * Service under test with fakes injected. Returns the service, its fakes, and
 * a cleanup() that stops the service and removes the temp directory.
 */
function makeService({ config = {}, activities = fakeActivities(), activitiesFactory, client, clientFactory } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-workflow-'));
  const storage = new Storage(join(dir, 'test.db'));
  // The cards table has an FK on projects: register the fixture project first.
  storage.upsertProject('p-1', 'P1', join(tmpdir(), 'fk-proj'), '{}');
  const board = makeBoard();
  const tasks = makeTasks();
  const bridges = [];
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
    clientFactory: clientFactory ?? (() => client ?? fakeClient()),
    activities,
    activitiesFactory,
    createBridge: (bridgeArgs) => {
      const bridge = {
        args: bridgeArgs,
        started: 0,
        stopped: 0,
        async start() { bridge.started += 1; },
        async stop() { bridge.stopped += 1; },
        address() { return bridgeArgs.socketPath; },
      };
      bridges.push(bridge);
      return bridge;
    },
    pollDelayMs: 1,
  });
  return {
    service,
    storage,
    board,
    tasks,
    bridges,
    dir,
    cleanup: async () => {
      await service.stop();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Boot the real deepkode-api route handlers against a fake webServer/ctx. */
function bootApi({ board, storage, tasks, flowkit }) {
  const routes = [];
  const services = {
    webServer: { register: (route) => routes.push(route) },
    deepkodeBoard: board,
    deepkodeStorage: { storage },
    deepkodeTasks: tasks,
    deepkodeFlowkit: flowkit,
  };
  applyApi({ webServer: services.webServer, get: (name) => services[name] }, {});
  return routes;
}

function fakeReq(method, url, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  setImmediate(() => {
    req.emit('data', body ? JSON.stringify(body) : '');
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  return {
    statusCode: null,
    bodyText: '',
    writeHead(code) { this.statusCode = code; },
    end(text) { this.bodyText += text ?? ''; },
  };
}

async function callRoute(routes, method, url, body) {
  // exact routes only answer their exact path; prefix routes also answer nested paths
  const route = routes.find((r) => (r.kind === 'prefix' ? url === r.path || url.startsWith(r.path + '/') : url === r.path));
  assert.ok(route, `no route registered for ${method} ${url}`);
  const res = fakeRes();
  await route.handler(fakeReq(method, url, body), res);
  return { status: res.statusCode, body: res.bodyText ? JSON.parse(res.bodyText) : null };
}

const WORKFLOW_CARD = { title: 'Fix the login bug', description: 'triage → assess → plan → execute' };

// ---------- 1. disabled configuration → available() false; route 503 ----------

test('disabled configuration: available() is false and the workflow route returns 503 FLOWKIT_UNAVAILABLE', async () => {
  const fixture = makeService({ config: { socket: null } }); // DEEPKODE_FLOWKIT_SOCKET unset
  try {
    assert.equal(fixture.service.available(), false);

    const routes = bootApi({ board: fixture.board, storage: fixture.storage, tasks: fixture.tasks, flowkit: fixture.service });
    const res = await callRoute(routes, 'POST', '/api/projects/p-1/workflows', WORKFLOW_CARD);
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'FLOWKIT_UNAVAILABLE');
    assert.equal(res.body.error, 'FlowKit executor is unavailable');
    // Nothing was created and the executor client was never touched.
    assert.equal(Object.keys(fixture.board.projection.projects['p-1'].cards).length, 0);
    assert.equal(fixture.storage.listWorkflowRuns().length, 0);
  } finally {
    await fixture.cleanup();
  }
});

// ---------- 2. enabled config missing token → config error; route 503 ----------

test('enabled configuration without the activity token: startWorkflow throws and the route returns 503', async () => {
  const fixture = makeService({ config: { activityToken: null } });
  try {
    assert.equal(fixture.service.available(), false);
    await assert.rejects(
      () => fixture.service.startWorkflow({ project: fixture.board.projection.projects['p-1'], ...WORKFLOW_CARD }),
      (error) => {
        assert.equal(error.code, 'FLOWKIT_UNAVAILABLE');
        assert.match(error.message, /DEEPKODE_FLOWKIT_ACTIVITY_TOKEN/);
        return true;
      },
    );

    const routes = bootApi({ board: fixture.board, storage: fixture.storage, tasks: fixture.tasks, flowkit: fixture.service });
    const res = await callRoute(routes, 'POST', '/api/projects/p-1/workflows', WORKFLOW_CARD);
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'FLOWKIT_UNAVAILABLE');
  } finally {
    await fixture.cleanup();
  }
});

// ---------- 3. startWorkflow background driver: work until terminal, persist snapshots ----------

test('startWorkflow drives a Running→Completed run in the background and persists the final snapshot', async () => {
  const client = fakeClient({
    startKernel: [{ run: { status: 'Running', stage: 'triage', branches: { engineering: {} } } }],
    status: [
      { run: { status: 'Running', stage: 'triage', branches: { engineering: {} } } },
      { run: { status: 'Running', stage: 'assess' } },
      { run: { status: 'Completed', stage: 'done' } },
    ],
    work: [
      { run: { status: 'Running', stage: 'assess' }, worked: true },
      { run: { status: 'Running', stage: 'assess' }, worked: false },
    ],
  });
  const fixture = makeService({ client });
  try {
    const { runId, cardId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      ...WORKFLOW_CARD,
    });
    assert.match(runId, /^wf-/);
    assert.ok(cardId);

    // The HTTP-facing call returns before the driver settles (no blocking on activities).
    assert.equal(fixture.storage.getWorkflowRun(runId).card_id, cardId);
    await fixture.service.driverSettled(runId);

    // The driver loop called work/tick a bounded number of times and stopped at the terminal status.
    assert.deepEqual(
      {
        status: client.calls.status.length,
        work: client.calls.work.length,
        tick: client.calls.tick.length,
      },
      { status: 3, work: 2, tick: 1 },
    );
    assert.deepEqual(client.calls.work.map((w) => w.worker), ['deepkode-node', 'deepkode-node']);
    // Work blocks for the whole branch task: long per-call timeout; status/tick stay on the short default.
    assert.ok(client.callOptions.work.length === 2);
    assert.ok(client.callOptions.work.every((o) => o?.timeoutMs === 1_900_000));
    assert.ok(client.callOptions.status.every((o) => o?.timeoutMs === undefined));
    assert.ok(client.callOptions.tick.every((o) => o?.timeoutMs === undefined));
    assert.ok(client.calls.startKernel[0].definitionJson.includes('deepkode-engineering'));
    assert.equal(client.calls.startKernel[0].namespace, 'deepkode');
    assert.match(client.calls.startKernel[0].inputJson, /"projectId":"p-1"/);
    assert.equal(JSON.parse(client.calls.startKernel[0].inputJson).organizationId, 'p-1');

    const row = fixture.storage.getWorkflowRun(runId);
    assert.equal(row.status, 'Completed');
    assert.equal(row.stage, 'done');
    assert.deepEqual(JSON.parse(row.run_json), { status: 'Completed', stage: 'done' });
    // Workflow card was created through the board/storage card shape with kind workflow.
    const card = fixture.board.projection.projects['p-1'].cards[cardId];
    assert.equal(card.kind, 'workflow');
    assert.equal(card.title, WORKFLOW_CARD.title);
    // The activity bridge was started once with the configured socket/token/handlers.
    assert.equal(fixture.bridges.length, 1);
    assert.equal(fixture.bridges[0].args.socketPath, join(fixture.dir, 'activity.sock'));
    assert.equal(fixture.bridges[0].args.token, 'callback-token');
    assert.ok('kernel.system_step' in fixture.bridges[0].args.handlers);
  } finally {
    await fixture.cleanup();
  }
});

test('long work: configurable workTimeoutMs is passed and slow work is not retried as a transient outage', async () => {
  let workCalls = 0;
  const client = fakeClient({
    status: [
      { run: { status: 'Running', stage: 'execute' } },
      { run: { status: 'Completed', stage: 'done' } },
    ],
    work: async () => {
      workCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { run: { status: 'Running', stage: 'execute' }, worked: true };
    },
  });
  const fixture = makeService({ client, config: { workTimeoutMs: 2_500_000, transientWindowMs: 5 } });
  try {
    const { runId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      ...WORKFLOW_CARD,
    });
    await fixture.service.driverSettled(runId);
    assert.equal(workCalls, 1);
    assert.deepEqual(client.callOptions.work, [{ timeoutMs: 2_500_000 }]);
    assert.equal(fixture.storage.getWorkflowRun(runId).status, 'Completed');
  } finally {
    await fixture.cleanup();
  }
});

test('startWorkflow without any activity implementation returns typed FLOWKIT_ACTIVITIES_MISSING', async () => {
  const client = fakeClient();
  const fixture = makeService({ client, activities: null, activitiesFactory: async () => null });
  try {
    await assert.rejects(
      () => fixture.service.startWorkflow({ project: fixture.board.projection.projects['p-1'], ...WORKFLOW_CARD }),
      (error) => {
        assert.equal(error.code, 'FLOWKIT_ACTIVITIES_MISSING');
        return true;
      },
    );
    assert.equal(client.calls.startKernel.length, 0);
    assert.equal(fixture.bridges.length, 0);
    assert.equal(fixture.storage.listWorkflowRuns().length, 0);
  } finally {
    await fixture.cleanup();
  }
});

// ---------- 4. cancel: client.cancel once, linkage status updated ----------

test('cancelWorkflow calls client.cancel once, fences the driver, and updates the linkage status', async () => {
  const client = fakeClient({
    startKernel: [{ run: { status: 'Running', stage: 'triage' } }],
    // A run with no ready work: the driver idles until cancelled.
    status: () => ({ run: { status: 'Running', stage: 'execute' } }),
    work: () => ({ run: { status: 'Running', stage: 'execute' }, worked: false }),
    cancel: [{ run: { status: 'Cancelled', stage: 'execute' } }],
  });
  const fixture = makeService({ client });
  try {
    const { runId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      ...WORKFLOW_CARD,
    });
    const detail = await fixture.service.cancelWorkflow(runId);
    assert.equal(detail.status, 'Cancelled');
    assert.equal(client.calls.cancel.length, 1);
    assert.deepEqual(client.calls.cancel[0], { namespace: 'deepkode', runId });
    assert.equal(fixture.storage.getWorkflowRun(runId).status, 'Cancelled');
    await fixture.service.driverSettled(runId);
    // Driver stopped: work was not called more than a bounded number of times after cancel.
    assert.ok(client.calls.work.length < 20, `work called ${client.calls.work.length} times`);

    await assert.rejects(() => fixture.service.cancelWorkflow('wf-missing'), (error) => {
      assert.equal(error.code, 'FLOWKIT_NOT_FOUND');
      return true;
    });
  } finally {
    await fixture.cleanup();
  }
});

// ---------- 5. duplicate workflow for the same card/namespace → 409 ----------

test('a duplicate workflow for the same card/namespace returns typed WORKFLOW_ALREADY_EXISTS without touching the executor', async () => {
  const client = fakeClient();
  const fixture = makeService({ client });
  try {
    fixture.storage.createWorkflowRun({
      run_id: 'wf-existing', namespace: 'deepkode', card_id: 'c-1', project_id: 'p-1',
      status: 'Running', stage: 'triage', run_json: '{}', context_json: '{}',
    });
    await assert.rejects(
      () => fixture.service.startWorkflow({
        project: fixture.board.projection.projects['p-1'],
        cardId: 'c-1',
        ...WORKFLOW_CARD,
      }),
      (error) => {
        assert.equal(error.code, 'WORKFLOW_ALREADY_EXISTS');
        return true;
      },
    );
    assert.equal(client.calls.startKernel.length, 0);
    assert.equal(fixture.bridges.length, 0);
  } finally {
    await fixture.cleanup();
  }
});

// ---------- 6. retry a terminal workflow card with an editable requirement ----------

test('retry on a terminal workflow card updates the card and appends a new linked run (old rows kept)', async () => {
  const client = fakeClient({
    startKernel: [{ run: { status: 'Running', stage: 'triage' } }],
    status: [{ run: { status: 'Completed', stage: 'done' } }],
  });
  const fixture = makeService({ client });
  try {
    const project = fixture.board.projection.projects['p-1'];
    const card = {
      id: 'c-retry', title: 'Old title', description: 'Old requirement', kind: 'workflow',
      milestone: null, criteria: null, deps: [], created_at: 1,
    };
    fixture.board.ensureCard('p-1', card);
    fixture.storage.upsertCard({
      id: 'c-retry', project_id: 'p-1', title: 'Old title', description: 'Old requirement',
      kind: 'workflow', milestone: null, criteria: null, deps: [], budget: null, created_at: 1,
    });
    fixture.storage.createWorkflowRun({
      run_id: 'wf-old', namespace: 'deepkode', card_id: 'c-retry', project_id: 'p-1',
      status: 'Failed', stage: 'execute', run_json: '{"status":"Failed"}', context_json: '{}',
    });

    const { runId, cardId } = await fixture.service.startWorkflow({
      project,
      cardId: 'c-retry',
      title: 'New title',
      description: '## What should change\nNew requirement',
    });
    assert.notEqual(runId, 'wf-old');
    assert.equal(cardId, 'c-retry');

    // Board projection + storage card updated in place.
    assert.equal(fixture.board.projection.projects['p-1'].cards['c-retry'].title, 'New title');
    assert.equal(fixture.board.projection.projects['p-1'].cards['c-retry'].description, '## What should change\nNew requirement');
    const stored = fixture.storage.getCard('c-retry');
    assert.equal(stored.title, 'New title');
    assert.equal(stored.description, '## What should change\nNew requirement');

    // New run is latest-wins; the old terminal run row is retained.
    assert.equal(fixture.storage.getWorkflowRunByCard('deepkode', 'c-retry').run_id, runId);
    assert.equal(fixture.storage.getWorkflowRun('wf-old').status, 'Failed');
    assert.equal(fixture.storage.listWorkflowRuns().length, 2);

    await fixture.service.driverSettled(runId);
    assert.equal(fixture.storage.getWorkflowRun(runId).status, 'Completed');
    const input = JSON.parse(client.calls.startKernel[0].inputJson);
    assert.equal(input.title, 'New title');
    assert.equal(input.description, '## What should change\nNew requirement');
    const context = JSON.parse(fixture.storage.getWorkflowRun(runId).context_json);
    assert.equal(context.title, 'New title');
    assert.equal(context.description, '## What should change\nNew requirement');
    assert.equal(context.organizationId, 'p-1');
    assert.equal(input.organizationId, 'p-1');
  } finally {
    await fixture.cleanup();
  }
});

test('retry is allowed for every terminal status but still rejected while a run is active', async () => {
  for (const status of ['Completed', 'Cancelled']) {
    const client = fakeClient({ status: [{ run: { status: 'Completed', stage: 'done' } }] });
    const fixture = makeService({ client });
    try {
      const project = fixture.board.projection.projects['p-1'];
      fixture.board.ensureCard('p-1', {
        id: 'c-t', title: 'T', description: 'Req', kind: 'workflow', milestone: null, criteria: null, deps: [], created_at: 1,
      });
      fixture.storage.createWorkflowRun({
        run_id: `wf-${status.toLowerCase()}`, namespace: 'deepkode', card_id: 'c-t', project_id: 'p-1',
        status, stage: 'done', run_json: '{}', context_json: '{}',
      });
      const { runId } = await fixture.service.startWorkflow({ project, cardId: 'c-t', title: 'T2', description: 'Req2' });
      await fixture.service.driverSettled(runId);
      assert.equal(fixture.storage.getWorkflowRunByCard('deepkode', 'c-t').run_id, runId);
    } finally {
      await fixture.cleanup();
    }
  }

  const client = fakeClient();
  const fixture = makeService({ client });
  try {
    fixture.storage.createWorkflowRun({
      run_id: 'wf-pending', namespace: 'deepkode', card_id: 'c-p', project_id: 'p-1',
      status: 'Pending', stage: 'triage', run_json: '{}', context_json: '{}',
    });
    fixture.board.ensureCard('p-1', {
      id: 'c-p', title: 'P', description: 'Req', kind: 'workflow', milestone: null, criteria: null, deps: [], created_at: 1,
    });
    await assert.rejects(
      () => fixture.service.startWorkflow({
        project: fixture.board.projection.projects['p-1'], cardId: 'c-p', title: 'P2', description: 'Req2',
      }),
      (error) => { assert.equal(error.code, 'WORKFLOW_ALREADY_EXISTS'); return true; },
    );
    assert.equal(client.calls.startKernel.length, 0);
  } finally {
    await fixture.cleanup();
  }
});

test('workflow HTTP retry: POST with card_id on a failed card returns 202 and updates the card', async () => {
  const client = fakeClient({
    status: [{ run: { status: 'Running', stage: 'triage' } }],
  });
  const fixture = makeService({ client });
  try {
    const board = fixture.board;
    board.ensureCard('p-1', {
      id: 'c-http', title: 'Old', description: 'old desc', kind: 'workflow', milestone: null, criteria: null, deps: [], created_at: 1,
    });
    fixture.storage.createWorkflowRun({
      run_id: 'wf-failed', namespace: 'deepkode', card_id: 'c-http', project_id: 'p-1',
      status: 'Failed', stage: 'execute', run_json: '{"status":"Failed"}', context_json: '{}',
    });
    const routes = bootApi({ board, storage: fixture.storage, tasks: fixture.tasks, flowkit: fixture.service });
    const res = await callRoute(routes, 'POST', '/api/projects/p-1/workflows', {
      card_id: 'c-http', title: 'Edited', description: '## What should change\nEdited requirement',
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.card_id, 'c-http');
    assert.match(res.body.run_id, /^wf-/);
    assert.notEqual(res.body.run_id, 'wf-failed');
    assert.equal(board.projection.projects['p-1'].cards['c-http'].title, 'Edited');
    assert.equal(fixture.storage.getCard('c-http').description, '## What should change\nEdited requirement');
  } finally {
    await fixture.cleanup();
  }
});

// ---------- 6b. local mode confirm gate ----------

test('local mode: without confirm_local the start is rejected before client.startKernel; with it the card preflight runs', async () => {
  const client = fakeClient({
    status: [{ run: { status: 'Completed', stage: 'done' } }],
  });
  const fixture = makeService({ client, config: { localMode: true } });
  try {
    const project = fixture.board.projection.projects['p-1'];
    await assert.rejects(
      () => fixture.service.startWorkflow({ project, ...WORKFLOW_CARD, confirmLocal: false }),
      (error) => {
        assert.equal(error.code, 'LOCAL_CONFIRMATION_REQUIRED');
        return true;
      },
    );
    assert.equal(client.calls.startKernel.length, 0);
    assert.deepEqual(fixture.tasks.assertLocalCardReadyCalls, []);

    const { runId } = await fixture.service.startWorkflow({ project, ...WORKFLOW_CARD, confirmLocal: true });
    assert.deepEqual(fixture.tasks.assertLocalCardReadyCalls, ['p-1']);
    assert.equal(client.calls.startKernel.length, 1);
    await fixture.service.driverSettled(runId);
    assert.equal(fixture.storage.getWorkflowRun(runId).status, 'Completed');
  } finally {
    await fixture.cleanup();
  }
});

// ---------- resume after restart ----------

test('resumeActiveWorkflows restarts drivers for nonterminal rows and marks executor-lost runs orphaned', async () => {
  const statusCounts = new Map();
  const client = fakeClient({
    status: async ({ runId }) => {
      const n = (statusCounts.get(runId) ?? 0) + 1;
      statusCounts.set(runId, n);
      if (runId === 'wf-orphan') throw Object.assign(new Error('run not found'), { code: 5 });
      return n === 1 ? { run: { status: 'Running', stage: 'execute' } } : { run: { status: 'Completed', stage: 'done' } };
    },
    work: [
      { run: { status: 'Running' }, worked: true },
    ],
  });
  const fixture = makeService({ client });
  try {
    const storage = fixture.storage;
    storage.createWorkflowRun({
      run_id: 'wf-active', namespace: 'deepkode', card_id: 'c-1', project_id: 'p-1',
      status: 'Running', stage: 'execute', run_json: '{"status":"Running"}', context_json: '{}',
    });
    storage.createWorkflowRun({
      run_id: 'wf-orphan', namespace: 'deepkode', card_id: 'c-2', project_id: 'p-1',
      status: 'Running', stage: 'triage', run_json: '{"status":"Running"}', context_json: '{}',
    });
    const resumed = await fixture.service.resumeActiveWorkflows();
    assert.equal(resumed, 1);
    await fixture.service.driverSettled('wf-active');
    assert.equal(storage.getWorkflowRun('wf-active').status, 'Completed');
    // The executor no longer knows wf-orphan → marked failed/orphaned, not deleted.
    const orphan = storage.getWorkflowRun('wf-orphan');
    assert.equal(orphan.status, 'Failed');
    assert.match(JSON.parse(orphan.run_json).error, /orphaned/);
  } finally {
    await fixture.cleanup();
  }
});

// ---------- HTTP routes (enabled path) ----------

test('title-only workflow start is rejected: a requirement description is required', async () => {
  const client = fakeClient();
  const fixture = makeService({ client });
  try {
    const routes = bootApi({ board: fixture.board, storage: fixture.storage, tasks: fixture.tasks, flowkit: fixture.service });
    const res = await callRoute(routes, 'POST', '/api/projects/p-1/workflows', { title: 'current working directoy' });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'FLOWKIT_INVALID_REQUEST');
    assert.match(res.body.error, /requirement description/);
    assert.equal(Object.keys(fixture.board.projection.projects['p-1'].cards).length, 0);
    assert.equal(fixture.storage.listWorkflowRuns().length, 0);
    assert.equal(client.calls.startKernel.length, 0);
    const blank = await callRoute(routes, 'POST', '/api/projects/p-1/workflows', { title: 'X', description: '   ' });
    assert.equal(blank.status, 400);
  } finally {
    await fixture.cleanup();
  }
});

test('workflow HTTP routes: 202 start, GET detail, cancel, and typed 404', async () => {
  const client = fakeClient({
    status: [
      { run: { status: 'Running', stage: 'triage', branches: { engineering: { tasks: [{ id: 't1', agent: 'coder', status: 'completed' }] } } } },
      { run: { status: 'Running', stage: 'triage', branches: { engineering: { tasks: [{ id: 't1', agent: 'coder', status: 'completed' }] } } } },
    ],
    work: [{ run: { status: 'Running' }, worked: false }],
    cancel: [{ run: { status: 'Cancelled', stage: 'triage' } }],
  });
  const fixture = makeService({ client });
  try {
    const routes = bootApi({ board: fixture.board, storage: fixture.storage, tasks: fixture.tasks, flowkit: fixture.service });

    const started = await callRoute(routes, 'POST', '/api/projects/p-1/workflows', WORKFLOW_CARD);
    assert.equal(started.status, 202);
    const { card_id: cardId, run_id: runId } = started.body;
    assert.match(runId, /^wf-/);
    assert.ok(cardId);

    const detail = await callRoute(routes, 'GET', `/api/workflows/${runId}`);
    assert.equal(detail.status, 200);
    assert.deepEqual(
      { ...detail.body, workflow: undefined, detail: undefined },
      {
        run_id: runId, card_id: cardId, project_id: 'p-1',
        status: 'Running', stage: 'triage',
        tasks: [{ id: 't1', agent: 'coder', status: 'completed' }],
        workflow: undefined,
        detail: undefined,
        revision: null,
        outcome: { state: 'in_progress', reason: "In progress at stage 'triage'.", source: 'engine', verified: 'none' },
        result: { summary: '', steps: [], evidence: [], truncated: false },
      },
    );
    assert.equal(detail.body.workflow.status, 'Running');
    assert.deepEqual(detail.body.detail, {
      brief: { title: WORKFLOW_CARD.title, description: WORKFLOW_CARD.description },
      transitions: [],
      activities: [],
      artifacts: [],
      truncated: false,
      diagnostics: {
        artifacts_status: 'none',
        reported_artifacts: [],
        malformed_activity_rows: 0,
        session_evidence_errors: 0,
      },
      outcome: { state: 'in_progress', reason: "In progress at stage 'triage'.", source: 'engine', verified: 'none' },
      result: { summary: '', steps: [], evidence: [], truncated: false },
    });

    const cancelled = await callRoute(routes, 'POST', `/api/workflows/${runId}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.body, { ok: true });
    assert.equal(fixture.storage.getWorkflowRun(runId).status, 'Cancelled');

    const missing = await callRoute(routes, 'GET', '/api/workflows/wf-nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'FLOWKIT_NOT_FOUND');

    const noProject = await callRoute(routes, 'POST', '/api/projects/p-missing/workflows', WORKFLOW_CARD);
    assert.equal(noProject.status, 404);
  } finally {
    await fixture.cleanup();
  }
});

// ---------- card workflow summary ----------

test('card responses include the optional workflow summary from the linkage row', async () => {
  const fixture = makeService({ client: fakeClient() });
  try {
    const board = fixture.board;
    board.projection.projects['p-1'].cards['c-linked'] = { id: 'c-linked', title: 'linked', exec_order: [], executions: {} };
    board.projection.projects['p-1'].cards['c-plain'] = { id: 'c-plain', title: 'plain', exec_order: [], executions: {} };
    fixture.storage.createWorkflowRun({
      run_id: 'wf-1', namespace: 'deepkode', card_id: 'c-linked', project_id: 'p-1',
      status: 'Running', stage: 'assess', run_json: '{}', context_json: '{}',
    });
    const routes = bootApi({ board, storage: fixture.storage, tasks: fixture.tasks, flowkit: fixture.service });

    const detail = await callRoute(routes, 'GET', '/api/cards/c-linked');
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.workflow, { run_id: 'wf-1', status: 'Running', stage: 'assess' });

    const plain = await callRoute(routes, 'GET', '/api/cards/c-plain');
    assert.equal(plain.status, 200);
    assert.equal(plain.body.workflow, null);

    const list = await callRoute(routes, 'GET', '/api/projects/p-1/cards');
    assert.equal(list.status, 200);
    const byId = Object.fromEntries(list.body.map((c) => [c.id, c.workflow]));
    assert.deepEqual(byId['c-linked'], { run_id: 'wf-1', status: 'Running', stage: 'assess' });
    assert.equal(byId['c-plain'], null);
  } finally {
    await fixture.cleanup();
  }
});
