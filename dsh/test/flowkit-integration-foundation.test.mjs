// Foundation tests for the FlowKit integration (plan Task 3): pinned workflow
// definition loader, SQLite workflow linkage storage, and the vendored gRPC
// client encoders/response parsing (no real socket; wire round-trip in Task 8).
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/flowkit-integration-foundation.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../deepkode-storage.js';
import { FLOWKIT_DEFINITION, FLOWKIT_DEFINITION_JSON, FLOWKIT_PORTABLE_DEFINITION, FLOWKIT_HANDLER_REGISTRY_VERSION } from '../rc3/flowkit-definition.js';
import { createFlowKitClient } from '../rc3/flowkit-client.mjs';
import { decode, encode } from '../rc3/flowkit-wire.mjs';
import {
  StartRunRequest, StartRunResponse, WorkRequest, WorkResponse,
  TickRequest, TickResponse, CancelRequest, CancelResponse,
  StatusRequest, StatusResponse, StreamEventsRequest, RunEvent, method,
} from '../rc3/flowkit-messages.mjs';

// ---------- 1. Pinned workflow definition (Spec §4) ----------
test('workflow definition loads and matches Spec §4 stages/actions/rules', () => {
  assert.equal(typeof FLOWKIT_DEFINITION_JSON, 'string');
  assert.deepEqual(FLOWKIT_PORTABLE_DEFINITION, JSON.parse(FLOWKIT_DEFINITION_JSON));
  assert.equal(FLOWKIT_DEFINITION.id, 'deepkode-engineering');
  assert.deepEqual(FLOWKIT_DEFINITION.stages, FLOWKIT_PORTABLE_DEFINITION.stages);
  assert.equal(typeof FLOWKIT_DEFINITION.activities, 'object');
  assert.equal(typeof FLOWKIT_DEFINITION.rules, 'object');
  assert.equal(Object.isFrozen(FLOWKIT_DEFINITION), true);
  assert.equal(FLOWKIT_HANDLER_REGISTRY_VERSION, 'deepkode-v1');

  assert.equal(FLOWKIT_DEFINITION.id, 'deepkode-engineering');
  assert.equal(FLOWKIT_DEFINITION.version, 1);
  assert.deepEqual(FLOWKIT_DEFINITION.roles, ['system']);
  assert.equal(FLOWKIT_DEFINITION.initialStage, 'triage');
  assert.equal(FLOWKIT_DEFINITION.initialStatus, 'pending');
  assert.deepEqual(
    Object.keys(FLOWKIT_DEFINITION.stages).sort(),
    ['assess', 'done', 'execute', 'failed', 'triage'],
  );

  const { triage, assess, execute, done, failed } = FLOWKIT_DEFINITION.stages;
  assert.deepEqual(triage.entry, [
    { kind: 'system', ref: 'triage' },
    { kind: 'rule', ref: 'routeTriage' },
  ]);
  assert.deepEqual(triage.actions, {
    proceed: { to: 'assess', kind: 'system' },
    reject: { to: 'failed', kind: 'system' },
  });
  assert.deepEqual(assess.entry, [
    { kind: 'system', ref: 'assess_code' },
    { kind: 'rule', ref: 'routeAssess' },
  ]);
  assert.deepEqual(assess.actions, {
    proceed: { to: 'execute', kind: 'system' },
    revise: { to: 'assess', kind: 'system' },
    block: { to: 'failed', kind: 'system' },
  });
  assert.deepEqual(execute.entry, [
    { kind: 'orchestrate', ref: 'engineering', gate: 'auto', decide: 'allTasksCompleted' },
  ]);
  assert.deepEqual(execute.actions, {
    complete: { to: 'done', kind: 'system' },
    fail: { to: 'failed', kind: 'system' },
  });
  assert.deepEqual(execute.sla, { after: '6h', escalate: { action: 'fail' } });
  assert.equal(done.final, true);
  assert.equal(failed.final, true);
});

// ---------- 2. Workflow run linkage storage ----------
function freshStorage() {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-foundation-'));
  const storage = new Storage(join(dir, 'test.db'));
  return { storage, dir };
}

test('workflow run rows round-trip; multiple runs per card are kept and latest-wins lookup returns the newest', () => {
  const { storage, dir } = freshStorage();
  try {
    const run = storage.createWorkflowRun({
      run_id: 'run-1', namespace: 'deepkode', card_id: 'c-1', project_id: 'p-1',
      status: 'Running', stage: 'triage', run_json: '{}', context_json: '{}',
    });
    assert.equal(run.run_id, 'run-1');
    assert.equal(run.namespace, 'deepkode');
    assert.equal(run.card_id, 'c-1');
    assert.equal(run.project_id, 'p-1');
    assert.equal(run.status, 'Running');
    assert.equal(run.stage, 'triage');
    assert.equal(typeof run.run_json, 'string'); // parsed only in the service layer
    assert.equal(typeof run.context_json, 'string');
    assert.equal(typeof run.created_at, 'number');
    assert.equal(typeof run.updated_at, 'number');

    storage.updateWorkflowRun('run-1', {
      status: 'Completed', stage: 'done', run_json: '{"status":"Completed"}', context_json: '{"facts":{"triage":{"route":"proceed"}}}',
    });
    const reloaded = storage.getWorkflowRun('run-1');
    assert.equal(reloaded.status, 'Completed');
    assert.equal(reloaded.stage, 'done');
    assert.equal(reloaded.run_json, '{"status":"Completed"}');
    assert.equal(reloaded.context_json, '{"facts":{"triage":{"route":"proceed"}}}');
    assert.ok(reloaded.updated_at >= reloaded.created_at);

    // a retry appends a new row for the same card/namespace; the old row stays
    const second = storage.createWorkflowRun({ ...reloaded, run_id: 'run-2' });
    assert.equal(second.run_id, 'run-2');
    assert.equal(storage.getWorkflowRunByCard('deepkode', 'c-1').run_id, 'run-2');
    assert.equal(storage.getWorkflowRun('run-1').status, 'Completed');
    assert.deepEqual(storage.listWorkflowRuns().map((r) => r.run_id).sort(), ['run-1', 'run-2']);
    // the same run id in a different card still collides on the primary key
    assert.throws(
      () => storage.createWorkflowRun({ ...reloaded, card_id: 'c-2' }),
      /UNIQUE/,
    );

    assert.equal(storage.getWorkflowRunByCard('deepkode', 'missing'), undefined);
    assert.equal(storage.deleteWorkflowRun('run-1'), true);
    assert.equal(storage.getWorkflowRun('run-1'), undefined);
    assert.equal(storage.deleteWorkflowRun('run-1'), false);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 3. Workflow activity state storage ----------
test('workflow activity state upsert/read/list keyed by (run_id, operation_key)', () => {
  const { storage, dir } = freshStorage();
  try {
    const operationKey = 'run-1:kernel.branch_task:coder:t1';
    const row = storage.upsertWorkflowActivityState({
      run_id: 'run-1', operation_key: operationKey, state_json: '{"sid":"s-1"}',
    });
    assert.equal(row.run_id, 'run-1');
    assert.equal(row.operation_key, operationKey);
    assert.equal(row.state_json, '{"sid":"s-1"}');
    assert.equal(typeof row.updated_at, 'number');

    const updated = storage.upsertWorkflowActivityState({
      run_id: 'run-1', operation_key: operationKey, state_json: '{"sid":"s-1","result":"ok"}',
    });
    assert.equal(updated.state_json, '{"sid":"s-1","result":"ok"}');

    assert.equal(storage.getWorkflowActivityState('run-1', operationKey).state_json, '{"sid":"s-1","result":"ok"}');
    assert.equal(storage.getWorkflowActivityState('run-1', 'missing'), undefined);
    assert.equal(storage.listWorkflowActivityState('run-1').length, 1);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 4. gRPC client encoders / response parsing (fake transport) ----------
// Frames a protobuf payload the same way the wire transport does
// (1 byte compressed flag + 4 bytes big-endian length + payload).
function frameMessage(spec, msg) {
  const payload = encode(spec, msg);
  const prefix = Buffer.alloc(5);
  prefix.writeUInt8(0, 0);
  prefix.writeUInt32BE(payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

// Fake HTTP/2 client object: request() returns a stream that records the
// request frame, then emits a scripted gRPC response (headers, data, end,
// trailers). No socket involved.
function fakeTransport(routes) {
  const calls = [];
  const client = {
    request(headers) {
      const path = headers[':path'];
      const req = new EventEmitter();
      req.close = () => {};
      req.end = (frame) => {
        setImmediate(() => {
          const route = routes[path];
          assert.ok(route, `fake transport: unexpected call to ${path}`);
          const requestMsg = decode(route.requestSpec, frame.subarray(5));
          calls.push({ path, requestMsg });
          req.emit('response', { ':status': 200 });
          for (const responseMsg of route.responses) {
            req.emit('data', frameMessage(route.responseSpec, responseMsg));
          }
          req.emit('end');
          req.emit('trailers', route.trailer ?? { 'grpc-status': '0' });
        });
      };
      return req;
    },
    close() {},
  };
  return { client, calls };
}

test('client startKernel/work encodes requests and parses responses', async () => {
  const { client, calls } = fakeTransport({
    [method('StartKernel')]: {
      requestSpec: StartRunRequest, responseSpec: StartRunResponse,
      responses: [{ runJson: '{"status":"Running","branches":{}}' }],
    },
    [method('Work')]: {
      requestSpec: WorkRequest, responseSpec: WorkResponse,
      responses: [{ runJson: '{"status":"Running"}', worked: true }],
    },
  });
  const flowkit = createFlowKitClient({
    socketPath: '/unused.sock', connectImpl: () => client,
  });

  const started = await flowkit.startKernel({
    namespace: 'deepkode', runId: 'run-1',
    definitionJson: FLOWKIT_DEFINITION_JSON, inputJson: '{"subject":{}}',
  });
  assert.deepEqual(started.run, { status: 'Running', branches: {} });
  assert.equal(calls[0].path, method('StartKernel'));
  assert.deepEqual(calls[0].requestMsg, {
    namespace: 'deepkode', runId: 'run-1',
    definitionJson: FLOWKIT_DEFINITION_JSON, inputJson: '{"subject":{}}',
  });

  const worked = await flowkit.work({ namespace: 'deepkode', runId: 'run-1', worker: 'deepkode-node' });
  assert.equal(worked.worked, true);
  assert.deepEqual(worked.run, { status: 'Running' });
  assert.deepEqual(calls[1].requestMsg, { namespace: 'deepkode', runId: 'run-1', worker: 'deepkode-node' });

  flowkit.close();
});

test('client work maps an absent worked field to false; tick/status/cancel parse runs', async () => {
  const { client } = fakeTransport({
    [method('Work')]: {
      requestSpec: WorkRequest, responseSpec: WorkResponse,
      responses: [{ runJson: '{"status":"Running"}' }], // worked=false is proto3 default: absent on the wire
    },
    [method('Tick')]: {
      requestSpec: TickRequest, responseSpec: TickResponse,
      responses: [{ runJson: '{"status":"Running"}' }],
    },
    [method('Status')]: {
      requestSpec: StatusRequest, responseSpec: StatusResponse,
      responses: [{ runJson: '{"status":"Running"}', kernelStateJson: '{"plans":1}' }],
    },
    [method('Cancel')]: {
      requestSpec: CancelRequest, responseSpec: CancelResponse,
      responses: [{ runJson: '{"status":"Cancelled"}' }],
    },
  });
  const flowkit = createFlowKitClient({ socketPath: '/unused.sock', connectImpl: () => client });

  assert.equal((await flowkit.work({ namespace: 'deepkode', runId: 'run-1', worker: 'w' })).worked, false);
  assert.deepEqual((await flowkit.tick({ namespace: 'deepkode', runId: 'run-1' })).run, { status: 'Running' });
  const status = await flowkit.status({ namespace: 'deepkode', runId: 'run-1' });
  assert.deepEqual(status.run, { status: 'Running' });
  assert.deepEqual(status.kernelState, { plans: 1 });
  assert.deepEqual((await flowkit.cancel({ namespace: 'deepkode', runId: 'run-1' })).run, { status: 'Cancelled' });

  flowkit.close();
});

test('client streamEvents parses event payloads via the fake transport', async () => {
  const { client } = fakeTransport({
    [method('StreamEvents')]: {
      requestSpec: StreamEventsRequest, responseSpec: RunEvent,
      responses: [
        { kind: 'snapshot', sequence: 1, historyJson: '{"type":"stage"}', runJson: '{"status":"Running"}' },
        { kind: 'event', sequence: 2, runJson: '{"status":"Completed"}' },
      ],
    },
  });
  const flowkit = createFlowKitClient({ socketPath: '/unused.sock', connectImpl: () => client });

  const events = [];
  const result = await flowkit.streamEvents(
    { namespace: 'deepkode', runId: 'run-1', sinceSequence: 0, maxEvents: 10, timeoutMs: 100 },
    (event) => events.push(event),
  );
  assert.deepEqual(events, [
    { kind: 'snapshot', sequence: 1, history: { type: 'stage' }, run: { status: 'Running' } },
    { kind: 'event', sequence: 2, history: undefined, run: { status: 'Completed' } },
  ]);
  assert.equal(result.messages.length, 2);
  assert.equal(result.status, 0);

  flowkit.close();
});

test('client rejects typed gRPC errors carrying the trailer status code', async () => {
  const { client } = fakeTransport({
    [method('Status')]: {
      requestSpec: StatusRequest, responseSpec: StatusResponse,
      responses: [], trailer: { 'grpc-status': '5', 'grpc-message': 'run not found' },
    },
  });
  const flowkit = createFlowKitClient({ socketPath: '/unused.sock', connectImpl: () => client });

  await assert.rejects(
    flowkit.status({ namespace: 'deepkode', runId: 'missing' }),
    (error) => {
      assert.equal(error.code, 5);
      assert.match(error.message, /run not found/);
      return true;
    },
  );

  flowkit.close();
});
