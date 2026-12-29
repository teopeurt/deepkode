// Workflow definition store/validation/service/API tests (React Flow view task):
// the editable template lives in SQLite (workflow_definitions), is guarded by
// validateWorkflowDefinition/sanitizeWorkflowLayout, is served by the service
// methods (which tolerate fake storages without the new methods), and is
// exposed via auth-gated GET/PUT/DELETE /api/workflow-definition. startWorkflow
// pins the ACTIVE stored definition JSON for new runs; existing runs stay
// pinned to the JSON they started with.
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/flowkit-definition-edit.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../deepkode-storage.js';
import { createFlowkitService } from '../rc3/deepkode-flowkit.js';
import { apply as applyApi } from '../rc3/deepkode-api.js';
import {
  FLOWKIT_DEFINITION,
  FLOWKIT_DEFINITION_JSON,
  isHumanWorkflowAction,
  resolveWorkflowAction,
  sanitizeWorkflowLayout,
  validateFlowDefinitionStructure,
  validateWorkflowDefinition,
} from '../rc3/flowkit-definition.js';
import { normalizeWorkflowTemplate } from '../rc3/flowkit-template.js';

// ---------- fixtures (same shape as flowkit-workflow.test.mjs) ----------

function makeBoard() {
  const board = {
    projection: {
      projects: {
        'p-1': { id: 'p-1', name: 'P1', path: join(tmpdir(), 'fk-proj'), cards: {}, chats: {} },
      },
    },
    ensureCard(pid, card) {
      board.projection.projects[pid].cards[card.id] = card;
    },
  };
  return board;
}

function fakeClient(script = {}) {
  const calls = { startKernel: [], status: [], work: [], tick: [], cancel: [] };
  const client = {
    calls,
    startKernel: async (req) => {
      calls.startKernel.push(req);
      const spec = script.startKernel;
      return typeof spec === 'function' ? spec(req) : { run: { status: 'Running', stage: 'triage' } };
    },
    status: async (req) => {
      calls.status.push(req);
      return { run: { status: 'Completed', stage: 'done' } };
    },
    work: async (req) => {
      calls.work.push(req);
      return { run: { status: 'Running' }, worked: false };
    },
    tick: async (req) => {
      calls.tick.push(req);
      return { run: { status: 'Running' } };
    },
    cancel: async (req) => {
      calls.cancel.push(req);
      return { run: { status: 'Cancelled' } };
    },
    close() {},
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

function makeService({ config = {}, client, storage: injectedStorage } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-def-edit-'));
  const storage = injectedStorage ?? new Storage(join(dir, 'test.db'));
  storage.upsertProject?.('p-1', 'P1', join(tmpdir(), 'fk-proj'), '{}');
  const service = createFlowkitService({
    board: makeBoard(),
    storage,
    tasks: {},
    config: {
      socket: '/test-flowkit.sock',
      activityToken: 'callback-token',
      activitySocket: join(dir, 'activity.sock'),
      namespace: 'deepkode',
      ...config,
    },
    clientFactory: () => client ?? fakeClient(),
    activities: fakeActivities(),
    createBridge: () => ({ async start() {}, async stop() {}, address() { return ''; } }),
    pollDelayMs: 1,
  });
  return {
    service,
    storage,
    dir,
    cleanup: async () => {
      await service.stop();
      storage.close?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function bootApi({ board, storage, flowkit }) {
  const routes = [];
  const services = {
    webServer: { register: (route) => routes.push(route) },
    deepkodeBoard: board,
    deepkodeStorage: { storage },
    deepkodeTasks: {},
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
  const route = routes.find((r) => (r.kind === 'prefix' ? url === r.path || url.startsWith(r.path + '/') : url === r.path));
  assert.ok(route, `no route registered for ${method} ${url}`);
  const res = fakeRes();
  await route.handler(fakeReq(method, url, body), res);
  return { status: res.statusCode, body: res.bodyText ? JSON.parse(res.bodyText) : null };
}

/** A modified-but-valid copy of the pinned default (reject now loops back to assess). */
function mutatedDefinition() {
  const def = JSON.parse(FLOWKIT_DEFINITION_JSON);
  def.version = 2;
  def.stages.triage.actions.reject.to = 'assess';
  return def;
}

const INVALID = (fn, message) => {
  try {
    fn();
  } catch (error) {
    assert.equal(error.code, 'WORKFLOW_DEFINITION_INVALID');
    if (message) assert.match(error.message, message);
    return true;
  }
  assert.fail('expected WORKFLOW_DEFINITION_INVALID');
};

// ---------- 1. storage CRUD ----------

test('workflow_definitions storage: upsert/get/delete round-trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-def-store-'));
  const storage = new Storage(join(dir, 'test.db'));
  try {
    assert.equal(storage.getWorkflowDefinition('deepkode-engineering'), undefined);

    const row = storage.upsertWorkflowDefinition({
      id: 'deepkode-engineering',
      definition_json: '{"id":"deepkode-engineering"}',
      layout_json: '{"triage":{"x":10,"y":20}}',
    });
    assert.equal(row.id, 'deepkode-engineering');
    assert.equal(row.definition_json, '{"id":"deepkode-engineering"}');
    assert.equal(row.layout_json, '{"triage":{"x":10,"y":20}}');
    assert.equal(typeof row.updated_at, 'number');

    // upsert overwrites + bumps updated_at
    const later = storage.upsertWorkflowDefinition({
      id: 'deepkode-engineering',
      definition_json: '{"id":"deepkode-engineering","v":2}',
    });
    assert.equal(later.definition_json, '{"id":"deepkode-engineering","v":2}');
    assert.equal(later.layout_json, '{}');
    assert.ok(later.updated_at >= row.updated_at);

    assert.equal(storage.deleteWorkflowDefinition('deepkode-engineering'), true);
    assert.equal(storage.getWorkflowDefinition('deepkode-engineering'), undefined);
    assert.equal(storage.deleteWorkflowDefinition('deepkode-engineering'), false);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 2. validation ----------

test('validateWorkflowDefinition accepts the pinned Spec §4 default', () => {
  assert.deepEqual(validateWorkflowDefinition(JSON.parse(FLOWKIT_DEFINITION_JSON)), JSON.parse(FLOWKIT_DEFINITION_JSON));
});

test('validateWorkflowDefinition rejects broken shapes with WORKFLOW_DEFINITION_INVALID', () => {
  const def = mutatedDefinition();

  INVALID(() => validateWorkflowDefinition(null));
  INVALID(() => validateWorkflowDefinition([def]));
  INVALID(() => validateWorkflowDefinition('workflow'));
  INVALID(() => validateWorkflowDefinition({ ...def, id: 7 }), /id/);
  INVALID(() => validateWorkflowDefinition({ ...def, version: 'one' }), /version/);
  INVALID(() => validateWorkflowDefinition({ ...def, initialStage: 'nope' }), /initialStage/);
  INVALID(() => validateWorkflowDefinition({ ...def, stages: {} }), /stages/);
  INVALID(() => validateWorkflowDefinition({ ...def, stages: [] }), /stages/);
  INVALID(() => validateWorkflowDefinition({ ...def, stages: { ...def.stages, bad: 'nope' } }), /stage 'bad'/);

  // unknown handler refs
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, triage: { ...def.stages.triage, entry: [{ kind: 'system', ref: 'unknown_step' }] } },
  }), /unknown system handler ref/);
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, triage: { ...def.stages.triage, entry: [{ kind: 'rule', ref: 'unknownRule' }] } },
  }), /unknown rule ref/);
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, execute: { ...def.stages.execute, entry: [{ kind: 'orchestrate', ref: 'sales' }] } },
  }), /unknown orchestrate ref/);
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, execute: { ...def.stages.execute, entry: [{ kind: 'magic', ref: 'engineering' }] } },
  }), /entry step kind/);

  // actions targeting unknown stages
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, triage: { ...def.stages.triage, actions: { proceed: { to: 'limbo' } } } },
  }), /targets unknown stage/);

  // sla escalate referencing a non-defined action
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, execute: { ...def.stages.execute, sla: { after: '6h', escalate: { action: 'nonexistent' } } } },
  }), /sla escalate action/);

  // non-final stage without entry steps
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, triage: { ...def.stages.triage, entry: undefined } },
  }), /must define entry/);

  // broken orchestrate decide
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, execute: { ...def.stages.execute, entry: [{ kind: 'orchestrate', ref: 'engineering', decide: 'notARule' }] } },
  }), /decide/);
});

test('validateFlowDefinitionStructure accepts arbitrary FlowKit ids/refs and AI steps; Deepkode wrapper stays scoped', () => {
  const generic = {
    id: 'review',
    version: 3,
    roles: ['author'],
    initialStage: 'draft',
    stages: {
      draft: {
        pendingRole: 'author',
        entry: [
          { kind: 'ai', ref: 'summarize', gate: 'auto', decide: 'isReady' },
          { kind: 'rule', ref: 'isReady' },
        ],
        actions: {
          submit: { to: 'done', kind: 'signal', status: 'submitted', guards: ['clean'] },
          reject: { to: 'cancelled' },
        },
      },
      done: { final: true },
      cancelled: { final: true },
    },
  };
  assert.deepEqual(validateFlowDefinitionStructure(generic), generic);

  // Deepkode's wrapper still applies its own handler catalog/template semantics.
  assert.throws(
    () => validateWorkflowDefinition(generic),
    (e) => e.code === 'WORKFLOW_DEFINITION_INVALID' && /entry step kind 'ai'/.test(e.message),
  );

  // Generic structural failures carry the FlowKit structural code.
  const badTarget = {
    ...generic,
    stages: { ...generic.stages, draft: { ...generic.stages.draft, actions: { submit: { to: 'nope' } } } },
  };
  assert.throws(
    () => validateFlowDefinitionStructure(badTarget),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /targets unknown stage/.test(e.message),
  );
  assert.throws(
    () => validateFlowDefinitionStructure({ ...generic, initialStage: 'missing' }),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /initialStage/.test(e.message),
  );
  assert.throws(
    () => validateFlowDefinitionStructure({
      ...generic,
      stages: { ...generic.stages, draft: { ...generic.stages.draft, entry: [{ kind: 'orchestrate', ref: 'x', gate: 'maybe' }] } },
    }),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /gate/.test(e.message),
  );
});

test('validateWorkflowDefinition accepts a human-wait stage, validates pendingRole and resolves stage/global human actions', () => {
  const def = JSON.parse(JSON.stringify(FLOWKIT_DEFINITION));
  def.stages.approval = {
    pendingRole: 'owner',
    actions: {
      approve: { to: 'done', kind: 'human' },
      deny: { to: 'failed', kind: 'human' },
    },
  };
  assert.equal(validateWorkflowDefinition(def).id, 'deepkode-engineering');

  const emptyEntry = JSON.parse(JSON.stringify(def));
  emptyEntry.stages.approval.entry = [];
  assert.equal(validateWorkflowDefinition(emptyEntry).id, 'deepkode-engineering');

  INVALID(() => validateWorkflowDefinition({ ...def, stages: { ...def.stages, approval: { ...def.stages.approval, pendingRole: 7 } } }), /pendingRole/);
  INVALID(() => validateWorkflowDefinition({ ...def, stages: { ...def.stages, approval: { ...def.stages.approval, pendingRole: '   ' } } }), /pendingRole/);

  // A non-final stage with neither entry nor pendingRole is still rejected.
  INVALID(() => validateWorkflowDefinition({
    ...def,
    stages: { ...def.stages, approval: { actions: def.stages.approval.actions } },
  }), /must define entry/);

  // Global actions are structurally validated and resolved FlowKit-style.
  def.actions = { publish: { to: 'done', kind: 'human' } };
  assert.equal(validateWorkflowDefinition(def).id, 'deepkode-engineering');
  assert.equal(resolveWorkflowAction(def, 'approval', 'approve').kind, 'human');
  assert.deepEqual(resolveWorkflowAction(def, 'approval', 'publish'), def.actions.publish);
  assert.equal(resolveWorkflowAction(def, 'done', 'publish'), null);
  assert.equal(isHumanWorkflowAction(resolveWorkflowAction(def, 'approval', 'publish')), true);
  assert.equal(isHumanWorkflowAction(resolveWorkflowAction(FLOWKIT_DEFINITION, 'triage', 'proceed')), false);
  assert.equal(resolveWorkflowAction(FLOWKIT_DEFINITION, 'triage', 'missing'), null);

  const disabled = JSON.parse(JSON.stringify(def));
  disabled.stages.approval.disabledGlobalActions = ['publish'];
  assert.equal(resolveWorkflowAction(disabled, 'approval', 'publish'), null);

  // A human-wait stage may rely solely on global actions.
  const globalOnly = JSON.parse(JSON.stringify(FLOWKIT_DEFINITION));
  globalOnly.actions = { publish: { to: 'done', kind: 'human' } };
  globalOnly.stages.approval = { pendingRole: 'owner' };
  assert.equal(validateWorkflowDefinition(globalOnly).id, 'deepkode-engineering');
  assert.deepEqual(resolveWorkflowAction(globalOnly, 'approval', 'publish'), globalOnly.actions.publish);

  INVALID(() => validateWorkflowDefinition({
    ...def,
    actions: { bad: { to: 'limbo', kind: 'human' } },
  }), /targets unknown stage/);
});

test('validateWorkflowDefinition keeps model overrides to strings or {provider, model} and checks route actions at rule stages', () => {
  const def = mutatedDefinition();
  def.activities = JSON.parse(JSON.stringify(FLOWKIT_DEFINITION.activities));
  def.rules = JSON.parse(JSON.stringify(FLOWKIT_DEFINITION.rules));

  def.activities.triage.model = { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
  assert.equal(validateWorkflowDefinition(def).id, 'deepkode-engineering');
  def.activities.triage.model = 'reviewer-model';
  assert.equal(validateWorkflowDefinition(def).id, 'deepkode-engineering');

  const badModel = JSON.parse(JSON.stringify(def));
  badModel.activities.triage.model = { provider: 'deepseek-official' };
  INVALID(() => validateWorkflowDefinition(badModel), /activities\.triage\.model\.model/);

  // routeAssess is evaluated on assess, where 'reject' is not a declared action.
  const badRoute = JSON.parse(JSON.stringify(def));
  badRoute.rules.routeAssess.mapping.block = 'reject';
  INVALID(() => validateWorkflowDefinition(badRoute), /not legal at stage 'assess'/);

  const legalRoute = JSON.parse(JSON.stringify(def));
  legalRoute.rules.routeAssess.mapping.block = 'block';
  assert.equal(validateWorkflowDefinition(legalRoute).id, 'deepkode-engineering');
});

// ---------- 3. layout sanitizer ----------

test('sanitizeWorkflowLayout keeps node-id → finite x/y and drops the rest', () => {
  assert.deepEqual(
    sanitizeWorkflowLayout({
      triage: { x: 10, y: -20.5 },
      assess: { x: Number.NaN, y: 1 },
      execute: 'oops',
      done: { x: Infinity, y: 0 },
      failed: { x: 1 },
      stray: null,
    }),
    { triage: { x: 10, y: -20.5 } },
  );
  assert.deepEqual(sanitizeWorkflowLayout('nope'), {});
  assert.deepEqual(sanitizeWorkflowLayout(null), {});
});

// ---------- 4. service get/save/reset ----------

test('service getDefinition returns the pinned default envelope with no stored row', async () => {
  const fixture = makeService();
  try {
    const env = fixture.service.getDefinition();
    assert.equal(env.id, 'deepkode-engineering');
    assert.equal(env.is_default, true);
    assert.equal(env.updated_at, null);
    assert.equal(env.available, true);
    assert.deepEqual(env.definition, FLOWKIT_DEFINITION);
    assert.deepEqual(env.layout, {});
  } finally {
    await fixture.cleanup();
  }
});

test('service saveDefinition validates, persists, and getDefinition reads it back; resetDefinition returns to default', async () => {
  const fixture = makeService();
  try {
    const def = mutatedDefinition();
    const expected = normalizeWorkflowTemplate(def);
    const saved = fixture.service.saveDefinition({ definition: def, layout: { triage: { x: 5, y: 6 }, bad: 'drop' } });
    assert.equal(saved.is_default, false);
    assert.equal(typeof saved.updated_at, 'number');
    assert.deepEqual(saved.definition, expected);
    assert.deepEqual(saved.layout, { triage: { x: 5, y: 6 } });

    const readBack = fixture.service.getDefinition();
    assert.equal(readBack.is_default, false);
    assert.deepEqual(readBack.definition, expected);
    assert.deepEqual(readBack.layout, { triage: { x: 5, y: 6 } });
    assert.equal(readBack.updated_at, saved.updated_at);

    // invalid definition → typed error, nothing persisted
    assert.throws(
      () => fixture.service.saveDefinition({ definition: { id: 'x' } }),
      (e) => e.code === 'WORKFLOW_DEFINITION_INVALID',
    );
    assert.deepEqual(fixture.service.getDefinition().definition, expected);

    // wrong template id is rejected
    assert.throws(
      () => fixture.service.saveDefinition({ definition: { ...def, id: 'other-id' } }),
      (e) => e.code === 'WORKFLOW_DEFINITION_INVALID',
    );

    const reset = fixture.service.resetDefinition();
    assert.equal(reset.is_default, true);
    assert.deepEqual(reset.definition, FLOWKIT_DEFINITION);
    assert.deepEqual(fixture.service.getDefinition(), reset);
    assert.equal(fixture.storage.getWorkflowDefinition('deepkode-engineering'), undefined);
  } finally {
    await fixture.cleanup();
  }
});

test('service definition methods tolerate a storage without workflow-definition methods', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-def-nostore-'));
  const fakeStorage = {
    upsertProject: () => {},
    listWorkflowRuns: () => [],
    getWorkflowRun: () => undefined,
    updateWorkflowRun: () => {},
    createWorkflowRun: () => ({}),
    getWorkflowRunByCard: () => undefined,
    close: () => {},
  };
  try {
    const { service, cleanup } = makeService({ storage: fakeStorage });
    const env = service.getDefinition();
    assert.equal(env.is_default, true);
    assert.deepEqual(env.definition, FLOWKIT_DEFINITION);
    // saveDefinition on such a storage fails closed with a typed error
    assert.throws(
      () => service.saveDefinition({ definition: mutatedDefinition() }),
      (e) => e.code === 'FLOWKIT_UNAVAILABLE',
    );
    // resetDefinition is a no-op success
    const reset = service.resetDefinition();
    assert.equal(reset.is_default, true);
    await cleanup();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 5. startWorkflow pins the active stored definition ----------

test('startWorkflow sends the saved definitionJson for new runs and the default when none is stored', async () => {
  const client = fakeClient();
  const fixture = makeService({ client });
  try {
    const service = fixture.service;
    const project = { id: 'p-1', path: join(tmpdir(), 'fk-proj') };

    // No stored row yet → pinned Spec §4 default JSON on the wire.
    const { runId: run1 } = await service.startWorkflow({ project, title: 'T1', description: 'd' });
    await service.driverSettled(run1);
    assert.equal(JSON.parse(client.calls.startKernel[0].definitionJson).id, 'deepkode-engineering');
    assert.equal(client.calls.startKernel[0].definitionJson, FLOWKIT_DEFINITION_JSON);

    // Save a mutated template → the NEXT run pins the saved JSON.
    const def = mutatedDefinition();
    fixture.service.saveDefinition({ definition: def, layout: {} });
    const { runId: run2 } = await service.startWorkflow({ project, title: 'T2', description: 'd' });
    await service.driverSettled(run2);
    assert.equal(client.calls.startKernel[1].definitionJson, JSON.stringify(def));
    assert.notEqual(client.calls.startKernel[1].definitionJson, FLOWKIT_DEFINITION_JSON);

    // Reset → the next run is pinned to the default again.
    fixture.service.resetDefinition();
    const { runId: run3 } = await service.startWorkflow({ project, title: 'T3', description: 'd' });
    await service.driverSettled(run3);
    assert.equal(client.calls.startKernel[2].definitionJson, FLOWKIT_DEFINITION_JSON);
    assert.ok(run1 && run2 && run3);
  } finally {
    await fixture.cleanup();
  }
});

// ---------- 6. HTTP routes ----------

test('workflow-definition HTTP routes: GET envelope, PUT save + 400, DELETE reset, no /api/workflows conflict', async () => {
  const fixture = makeService({ client: fakeClient() });
  try {
    const board = makeBoard();
    const routes = bootApi({ board, storage: fixture.storage, flowkit: fixture.service });

    // GET (default state)
    const got = await callRoute(routes, 'GET', '/api/workflow-definition');
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, {
      id: 'deepkode-engineering',
      definition: FLOWKIT_DEFINITION,
      layout: {},
      is_default: true,
      updated_at: null,
      available: true,
    });

    // PUT saves and returns the envelope
    const def = mutatedDefinition();
    const expected = normalizeWorkflowTemplate(def);
    const saved = await callRoute(routes, 'PUT', '/api/workflow-definition', {
      definition: def,
      layout: { triage: { x: 0, y: 0 } },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.is_default, false);
    assert.deepEqual(saved.body.definition, expected);
    assert.deepEqual(fixture.service.getDefinition().definition, expected);

    // PUT with an invalid definition → 400 WORKFLOW_DEFINITION_INVALID
    const bad = await callRoute(routes, 'PUT', '/api/workflow-definition', {
      definition: { ...def, stages: { ...def.stages, triage: { ...def.stages.triage, actions: { proceed: { to: 'limbo' } } } } },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'WORKFLOW_DEFINITION_INVALID');

    // GET after save reflects the stored row
    const got2 = await callRoute(routes, 'GET', '/api/workflow-definition');
    assert.equal(got2.status, 200);
    assert.equal(got2.body.is_default, false);
    assert.deepEqual(got2.body.definition, expected);

    // DELETE resets → default again
    const reset = await callRoute(routes, 'DELETE', '/api/workflow-definition');
    assert.equal(reset.status, 200);
    assert.equal(reset.body.is_default, true);
    assert.deepEqual(reset.body.definition, FLOWKIT_DEFINITION);
    assert.equal(fixture.storage.getWorkflowDefinition('deepkode-engineering'), undefined);

    // The route does not collide with /api/workflows (different prefix path).
    const runRoute = routes.find((r) => r.path === '/api/workflows');
    const defRoute = routes.find((r) => r.path === '/api/workflow-definition');
    assert.ok(runRoute && defRoute);
    const wfMiss = await callRoute(routes, 'GET', '/api/workflows/wf-none');
    assert.equal(wfMiss.status, 404);
    assert.equal(wfMiss.body.code, 'FLOWKIT_NOT_FOUND');
  } finally {
    await fixture.cleanup();
  }
});

test('workflow-definition GET works while the executor is disabled (available: false)', async () => {
  const fixture = makeService({ config: { socket: null } });
  try {
    const routes = bootApi({ board: makeBoard(), storage: fixture.storage, flowkit: fixture.service });
    const got = await callRoute(routes, 'GET', '/api/workflow-definition');
    assert.equal(got.status, 200);
    assert.equal(got.body.available, false);
    assert.equal(got.body.is_default, true);
    assert.deepEqual(got.body.definition, FLOWKIT_DEFINITION);

    // PUT still saves (edits are executor-independent)
    const saved = await callRoute(routes, 'PUT', '/api/workflow-definition', { definition: mutatedDefinition() });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.available, false);
    assert.equal(saved.body.is_default, false);
  } finally {
    await fixture.cleanup();
  }
});
