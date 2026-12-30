// FlowKit executor client Update RPC tests: pinned message field numbers and
// the typed updateKernel request/response surface (no socket; fake transport).
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createFlowKitClient } from '../rc3/flowkit-client.mjs';
import { decode, encode } from '../rc3/flowkit-wire.mjs';
import { UpdateRequest, UpdateResponse, method } from '../rc3/flowkit-messages.mjs';

function frameMessage(spec, msg) {
  const payload = encode(spec, msg);
  const prefix = Buffer.alloc(5);
  prefix.writeUInt8(0, 0);
  prefix.writeUInt32BE(payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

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

test('UpdateRequest/UpdateResponse pin the fixed private transport field contract', () => {
  assert.deepEqual(
    UpdateRequest.map(({ n, name, type }) => ({ n, name, type })),
    [
      { n: 1, name: 'namespace', type: 'string' },
      { n: 2, name: 'runId', type: 'string' },
      { n: 3, name: 'operationId', type: 'string' },
      { n: 4, name: 'expectedRevision', type: 'string' },
      { n: 5, name: 'action', type: 'string' },
      { n: 6, name: 'projectId', type: 'string' },
      { n: 7, name: 'cardId', type: 'string' },
      { n: 8, name: 'authorization', type: 'string' },
      { n: 9, name: 'note', type: 'string' },
    ],
  );
  assert.deepEqual(UpdateResponse, [{ n: 1, name: 'runJson', type: 'string' }]);
  assert.equal(method('Update'), '/flowkit_executor.Executor/Update');
});

test('client updateKernel sends every Update field and parses the returned run', async () => {
  const { client, calls } = fakeTransport({
    [method('Update')]: {
      requestSpec: UpdateRequest,
      responseSpec: UpdateResponse,
      responses: [{ runJson: '{"status":"Running","revision":4,"stage":"approved"}' }],
    },
  });
  const flowkit = createFlowKitClient({ socketPath: '/unused.sock', connectImpl: () => client });

  const result = await flowkit.updateKernel({
    namespace: 'deepkode',
    runId: 'wf-1',
    operationId: 'op-1',
    expectedRevision: '3',
    action: 'approve',
    projectId: 'p-1',
    cardId: 'c-1',
    authorization: 'private-token',
  });

  assert.deepEqual(result.run, { status: 'Running', revision: 4, stage: 'approved' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, method('Update'));
  assert.deepEqual(calls[0].requestMsg, {
    namespace: 'deepkode',
    runId: 'wf-1',
    operationId: 'op-1',
    expectedRevision: '3',
    action: 'approve',
    projectId: 'p-1',
    cardId: 'c-1',
    authorization: 'private-token',
  });
  assert.equal(JSON.stringify(result).includes('private-token'), false);

  flowkit.close();
});

test('client updateKernel sends note when present and omits it when absent or empty', async () => {
  const { client, calls } = fakeTransport({
    [method('Update')]: {
      requestSpec: UpdateRequest,
      responseSpec: UpdateResponse,
      responses: [{ runJson: '{"status":"Running","revision":4,"stage":"awaiting_owner"}' }],
    },
  });
  const flowkit = createFlowKitClient({ socketPath: '/unused.sock', connectImpl: () => client });
  const base = {
    namespace: 'deepkode',
    runId: 'wf-1',
    operationId: 'op-1',
    expectedRevision: '3',
    action: 'clarify',
    projectId: 'p-1',
    cardId: 'c-1',
    authorization: 'private-token',
  };

  await flowkit.updateKernel({ ...base, note: 'Owner context: totals come from docs/notes.md' });
  await flowkit.updateKernel({ ...base, note: undefined });
  await flowkit.updateKernel({ ...base, note: '' });

  assert.equal(calls.length, 3);
  assert.equal(calls[0].requestMsg.note, 'Owner context: totals come from docs/notes.md');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[1].requestMsg, 'note'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[2].requestMsg, 'note'), false);

  flowkit.close();
});

test('client updateKernel propagates typed gRPC Update errors', async () => {
  const { client } = fakeTransport({
    [method('Update')]: {
      requestSpec: UpdateRequest,
      responseSpec: UpdateResponse,
      responses: [],
      trailer: { 'grpc-status': '10', 'grpc-message': 'stale revision' },
    },
  });
  const flowkit = createFlowKitClient({ socketPath: '/unused.sock', connectImpl: () => client });

  await assert.rejects(
    () => flowkit.updateKernel({
      namespace: 'deepkode',
      runId: 'wf-1',
      operationId: 'op-1',
      expectedRevision: '3',
      action: 'approve',
      projectId: 'p-1',
      cardId: 'c-1',
      authorization: 'private-token',
    }),
    (error) => {
      assert.equal(error.code, 10);
      assert.match(error.message, /stale revision/);
      return true;
    },
  );

  flowkit.close();
});
