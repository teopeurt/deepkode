// Regression tests for the vendored FlowKit HTTP/2 gRPC transport over a real
// Node HTTP/2 Unix socket. Covers interrupted unary/server-stream responses
// (stream end without grpc-status trailers, reset/aborted streams), stale
// session reconnection without closing a healthy replacement session, and the
// no-blind-mutation-retry contract.
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/flowkit-wire-recovery.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import http2 from 'node:http2';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, close, decode, encode, streamCall, unaryCall } from '../rc3/flowkit-wire.mjs';
import { Storage } from '../deepkode-storage.js';
import { createFlowkitService } from '../rc3/deepkode-flowkit.js';
import {
  StatusRequest, StatusResponse, WorkRequest, WorkResponse,
  StreamEventsRequest, RunEvent, method,
} from '../rc3/flowkit-messages.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function frameMessage(spec, msg) {
  const payload = encode(spec, msg);
  const prefix = Buffer.alloc(5);
  prefix.writeUInt8(0, 0);
  prefix.writeUInt32BE(payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

function grpcHeaders() {
  return { ':status': 200, 'content-type': 'application/grpc' };
}

function finishGrpc(stream, trailers = { 'grpc-status': '0' }) {
  stream.respond(grpcHeaders(), { waitForTrailers: true });
  stream.on('wantTrailers', () => stream.sendTrailers(trailers));
}

function sendUnaryOk(stream, spec, msg) {
  if (stream.destroyed || stream.closed) return;
  finishGrpc(stream);
  stream.write(frameMessage(spec, msg));
  stream.end();
}

async function startHarness(routes) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-wire-'));
  const socketPath = join(dir, 'executor.sock');
  const sessions = [];
  const server = http2.createServer();

  server.on('session', (session) => {
    sessions.push(session);
    session.on('error', () => {});
  });

  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const route = routes[headers[':path']];

    if (!route) {
      stream.respond({ ':status': 404 });
      stream.end();
      return;
    }

    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      const body = Buffer.concat(chunks);
      const message = route.requestSpec ? decode(route.requestSpec, body.subarray(5)) : {};
      route.handle(stream, message);
    });
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));

  return {
    socketPath,
    sessions,
    async stop() {
      for (const session of sessions) {
        try { session.destroy(); } catch { /* already gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function trackUnary(client, path, spec, msg, responseSpec, timeoutMs = 1_000) {
  return unaryCall(client, path, spec, msg, responseSpec, { timeoutMs });
}

test('unary rejects promptly when the response stream ends without grpc-status trailers', async () => {
  let requestCount = 0;
  const harness = await startHarness({
    [method('Status')]: {
      requestSpec: StatusRequest,
      handle(stream) {
        requestCount += 1;
        stream.respond(grpcHeaders());
        stream.write(frameMessage(StatusResponse, { runJson: '{"status":"Running"}' }));
        stream.end();
      },
    },
  });
  const client = connect(harness.socketPath);

  try {
    const started = Date.now();
    let rejected;
    await assert.rejects(
      trackUnary(client, method('Status'), StatusRequest,
        { namespace: 'deepkode', runId: 'no-trailers' }, StatusResponse),
      (error) => {
        rejected = error;
        return true;
      },
    );
    const elapsed = Date.now() - started;

    assert.doesNotMatch(rejected.message, /timed out/);
    assert.match(rejected.message, /trailers|closed|ended/i);
    assert.ok(elapsed < 600, `expected prompt rejection, took ${elapsed}ms`);
    assert.equal(requestCount, 1);
  } finally {
    close(client);
    await harness.stop();
  }
});

test('unary mutation is not blindly retried after the request was delivered and the stream aborted', async () => {
  const counts = { work: 0, status: 0 };
  const harness = await startHarness({
    [method('Work')]: {
      requestSpec: WorkRequest,
      handle(stream) {
        counts.work += 1;
        // The server has already accepted the mutation request; resetting the
        // stream now loses the response after possible commit.
        stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      },
    },
    [method('Status')]: {
      requestSpec: StatusRequest,
      handle(stream) {
        counts.status += 1;
        sendUnaryOk(stream, StatusResponse, { runJson: '{"status":"Running"}' });
      },
    },
  });
  const client = connect(harness.socketPath);

  try {
    const started = Date.now();
    let rejected;
    await assert.rejects(
      trackUnary(client, method('Work'), WorkRequest,
        { namespace: 'deepkode', runId: 'run-1', worker: 'worker-1' }, WorkResponse),
      (error) => {
        rejected = error;
        return true;
      },
    );
    const elapsed = Date.now() - started;

    assert.doesNotMatch(rejected.message, /timed out/);
    assert.match(rejected.message, /trailers|closed|aborted|ended|stream/i);
    assert.ok(elapsed < 600, `expected prompt rejection, took ${elapsed}ms`);

    const status = await trackUnary(client, method('Status'), StatusRequest,
      { namespace: 'deepkode', runId: 'run-1' }, StatusResponse);

    assert.deepEqual(status.message, { runJson: '{"status":"Running"}' });
    assert.equal(counts.work, 1, 'mutation must be attempted exactly once');
    assert.equal(counts.status, 1);
  } finally {
    close(client);
    await harness.stop();
  }
});

test('server stream rejects promptly when the response stream ends without grpc-status trailers', async () => {
  let requestCount = 0;
  const harness = await startHarness({
    [method('StreamEvents')]: {
      requestSpec: StreamEventsRequest,
      handle(stream) {
        requestCount += 1;
        stream.respond(grpcHeaders());
        stream.write(frameMessage(RunEvent, {
          kind: 'snapshot', sequence: 1, runJson: '{"status":"Running"}',
        }));
        stream.end();
      },
    },
  });
  const client = connect(harness.socketPath);

  try {
    const events = [];
    const started = Date.now();
    let rejected;
    await assert.rejects(
      streamCall(client, method('StreamEvents'), StreamEventsRequest,
        { namespace: 'deepkode', runId: 'no-trailers', sinceSequence: 0, maxEvents: 10, timeoutMs: 500 },
        (event) => events.push(event), RunEvent, { timeoutMs: 1_000 }),
      (error) => {
        rejected = error;
        return true;
      },
    );
    const elapsed = Date.now() - started;

    assert.doesNotMatch(rejected.message, /timed out/);
    assert.match(rejected.message, /trailers|closed|ended/i);
    assert.ok(elapsed < 600, `expected prompt rejection, took ${elapsed}ms`);
    assert.equal(events.length, 1);
    assert.equal(requestCount, 1);
  } finally {
    close(client);
    await harness.stop();
  }
});

test('server stream abort does not retry and the next stream call reconnects', async () => {
  let requestCount = 0;
  const harness = await startHarness({
    [method('StreamEvents')]: {
      requestSpec: StreamEventsRequest,
      handle(stream) {
        requestCount += 1;
        if (requestCount === 1) {
          // Mid-stream executor restart: the accepted stream is lost with the
          // session and must not be replayed by the transport.
          finishGrpc(stream);
          stream.write(frameMessage(RunEvent, { kind: 'event', sequence: 1 }));
          stream.session.destroy();
          return;
        }
        finishGrpc(stream);
        stream.write(frameMessage(RunEvent, {
          kind: 'snapshot', sequence: 2, runJson: '{"status":"Completed"}',
        }));
        stream.end();
      },
    },
  });
  const client = connect(harness.socketPath);
  const msg = { namespace: 'deepkode', runId: 'run-1', sinceSequence: 0, maxEvents: 10, timeoutMs: 100 };

  try {
    const started = Date.now();
    let rejected;
    await assert.rejects(
      streamCall(client, method('StreamEvents'), StreamEventsRequest, msg, () => {}, RunEvent,
        { timeoutMs: 1_000 }),
      (error) => {
        rejected = error;
        return true;
      },
    );
    const elapsed = Date.now() - started;

    assert.doesNotMatch(rejected.message, /timed out/);
    assert.match(rejected.message, /trailers|closed|aborted|ended|stream/i);
    assert.ok(elapsed < 600, `expected prompt rejection, took ${elapsed}ms`);

    const events = [];
    const result = await streamCall(client, method('StreamEvents'), StreamEventsRequest, msg,
      (event) => events.push(event), RunEvent, { timeoutMs: 1_000 });

    assert.equal(result.status, 0);
    assert.equal(result.messages.length, 1);
    assert.equal(events.length, 1);
    assert.equal(requestCount, 2, 'aborted stream must not be retried');
    assert.ok(harness.sessions.length >= 2, 'next stream call must use a fresh session');
  } finally {
    close(client);
    await harness.stop();
  }
});

test('resetting one stream does not poison the healthy session or retry sibling requests', async () => {
  const counts = { a: 0, b: 0 };
  let pendingB = null;
  let pendingAHandled = false;

  const maybeRespondB = () => {
    if (!pendingB || !pendingAHandled) return;
    const stream = pendingB;
    pendingB = null;
    setImmediate(() => sendUnaryOk(stream, StatusResponse, { runJson: '{"status":"Running"}' }));
  };

  const harness = await startHarness({
    [method('Status')]: {
      requestSpec: StatusRequest,
      handle(stream, message) {
        if (message.runId === 'a') {
          counts.a += 1;
          if (counts.a === 1) {
            pendingAHandled = true;
            stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
            maybeRespondB();
          } else {
            sendUnaryOk(stream, StatusResponse, { runJson: '{"status":"Running"}' });
          }
          return;
        }

        counts.b += 1;
        if (counts.b === 1) {
          pendingB = stream;
          maybeRespondB();
        } else {
          sendUnaryOk(stream, StatusResponse, { runJson: '{"status":"Running"}' });
        }
      },
    },
  });
  const client = connect(harness.socketPath);

  try {
    const call = (runId) => trackUnary(client, method('Status'), StatusRequest,
      { namespace: 'deepkode', runId }, StatusResponse, 1_500);
    const outcomes = await Promise.allSettled([call('a'), call('b')]);

    assert.equal(outcomes[0].status, 'rejected');
    assert.equal(outcomes[1].status, 'fulfilled');
    assert.deepEqual(outcomes[1].value.message, { runJson: '{"status":"Running"}' });
    assert.deepEqual(counts, { a: 1, b: 1 });
    assert.equal(harness.sessions.length, 1, 'healthy session must be reused');
  } finally {
    close(client);
    await harness.stop();
  }
});

test('stale idle sessions reconnect for unary and server-stream calls', async () => {
  const harness = await startHarness({
    [method('Status')]: {
      requestSpec: StatusRequest,
      handle(stream) {
        sendUnaryOk(stream, StatusResponse, { runJson: '{"status":"Running"}' });
      },
    },
    [method('StreamEvents')]: {
      requestSpec: StreamEventsRequest,
      handle(stream) {
        finishGrpc(stream);
        stream.write(frameMessage(RunEvent, {
          kind: 'snapshot', sequence: 1, runJson: '{"status":"Running"}',
        }));
        stream.end();
      },
    },
  });
  const client = connect(harness.socketPath);
  const statusMsg = { namespace: 'deepkode', runId: 'run-1' };
  const streamMsg = { namespace: 'deepkode', runId: 'run-1', sinceSequence: 0, maxEvents: 10, timeoutMs: 100 };

  try {
    await trackUnary(client, method('Status'), StatusRequest, statusMsg, StatusResponse);
    assert.equal(harness.sessions.length, 1);

    harness.sessions[0].destroy();
    await delay(50);

    const status = await trackUnary(client, method('Status'), StatusRequest, statusMsg, StatusResponse);
    assert.deepEqual(status.message, { runJson: '{"status":"Running"}' });
    assert.equal(harness.sessions.length, 2);

    const stream = await streamCall(client, method('StreamEvents'), StreamEventsRequest, streamMsg,
      () => {}, RunEvent, { timeoutMs: 1_000 });
    assert.equal(stream.status, 0);
    assert.equal(stream.messages.length, 1);
    assert.equal(harness.sessions.length, 2);

    harness.sessions[1].destroy();
    await delay(50);

    const reconnected = await streamCall(client, method('StreamEvents'), StreamEventsRequest,
      streamMsg, () => {}, RunEvent, { timeoutMs: 1_000 });
    assert.equal(reconnected.status, 0);
    assert.equal(reconnected.messages.length, 1);
    assert.equal(harness.sessions.length, 3);
  } finally {
    close(client);
    await harness.stop();
  }
});

// ---------- driver guarded recovery classification --------------------------

function driverFixture(script) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-driver-'));
  const storage = new Storage(join(dir, 'test.db'));
  storage.upsertProject('p-1', 'P1', join(tmpdir(), 'fk-proj'), '{}');
  const board = {
    projection: {
      projects: {
        'p-1': {
          id: 'p-1', name: 'P1', path: join(tmpdir(), 'fk-proj'), chats: {}, cards: {},
        },
      },
    },
    ensureCard(pid, card) {
      board.projection.projects[pid].cards[card.id] = card;
    },
  };
  const calls = { startKernel: 0, status: 0, work: 0, tick: 0 };
  const raiseOrReturn = (item) => {
    if (item instanceof Error) throw item;
    return item;
  };
  const client = {
    calls,
    async startKernel() {
      calls.startKernel += 1;
      return { run: { status: 'Starting', stage: 'triage', revision: 0 } };
    },
    async status() {
      calls.status += 1;
      const item = script.status.shift();
      return raiseOrReturn(item ?? { run: { status: 'Completed', stage: 'done', revision: 2 } });
    },
    async work() {
      calls.work += 1;
      const item = script.work.shift();
      return raiseOrReturn(item ?? { run: { status: 'Completed', stage: 'done', revision: 2 }, worked: true });
    },
    async tick() {
      calls.tick += 1;
      return { run: { status: 'Running', stage: 'execute', revision: 1 } };
    },
    close() {},
  };
  const service = createFlowkitService({
    board,
    storage,
    tasks: { assertLocalCardReady() {} },
    config: {
      socket: '/test-flowkit.sock',
      activityToken: 'callback-token',
      activitySocket: join(dir, 'activity.sock'),
      namespace: 'deepkode',
    },
    clientFactory: () => client,
    activities: {
      'kernel.system_step': async () => ({ ok: true, output: {} }),
      'kernel.plan': async () => ({ ok: true, output: { tasks: [] } }),
      'kernel.branch_task': async () => ({ ok: true, output: {} }),
      'kernel.synthesize': async () => ({ ok: true, output: {} }),
      'kernel.rule': async () => ({ ok: true, output: { action: null } }),
    },
    createBridge: () => ({ async start() {}, async stop() {}, address() { return ''; } }),
    pollDelayMs: 1,
  });
  return {
    board,
    service,
    calls,
    storage,
    cleanup: async () => {
      await service.stop();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('driver guarded retries string transport codes and lease-lost ABORTED before completing', async () => {
  const fixture = driverFixture({
    status: [
      Object.assign(new Error('grpc Status stream closed without grpc-status trailers'), {
        code: 'ERR_GRPC_MISSING_TRAILERS',
      }),
      { run: { status: 'Running', stage: 'execute', revision: 1 } },
      { run: { status: 'Running', stage: 'execute', revision: 1 } },
      { run: { status: 'Completed', stage: 'done', revision: 2 } },
    ],
    work: [
      Object.assign(new Error('grpc Work status 10: lease lost'), { code: 10 }),
      { run: { status: 'Running', stage: 'execute', revision: 1 }, worked: true },
    ],
  });

  try {
    const { runId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      title: 'Recover from executor restart',
      description: 'Transport outage then lease expiry',
    });
    await fixture.service.driverSettled(runId);

    const row = fixture.storage.getWorkflowRun(runId);
    assert.equal(row.status, 'Completed');
    assert.equal(row.stage, 'done');
    assert.equal(fixture.calls.status, 4);
    assert.equal(fixture.calls.work, 2);
  } finally {
    await fixture.cleanup();
  }
});

test('driver guarded fails fast on a typed fatal gRPC status without retrying', async () => {
  const fixture = driverFixture({
    status: [Object.assign(new Error('grpc Status status 5: run not found'), { code: 5 })],
    work: [],
  });

  try {
    const { runId } = await fixture.service.startWorkflow({
      project: fixture.board.projection.projects['p-1'],
      title: 'Missing executor run',
      description: 'Typed not-found is not transient',
    });
    await fixture.service.driverSettled(runId);

    const row = fixture.storage.getWorkflowRun(runId);
    assert.equal(row.status, 'Failed');
    assert.match(row.run_json, /status 5: run not found/);
    assert.equal(fixture.calls.status, 1);
    assert.equal(fixture.calls.work, 0);
  } finally {
    await fixture.cleanup();
  }
});
