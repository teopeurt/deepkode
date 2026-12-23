// RED/GREEN tests for web/src/api/workflow-client.mjs (plan Task 7; spec §6 API and UI).
// Node test runner, no deps: a stubbed fetchImpl records (url, init) so the tests assert
// the exact method/path/body the UI sends and how error bodies surface to callers.
import test from 'node:test';
import assert from 'node:assert/strict';

/** fetchImpl stub: records every call, replies with a canned status/body. */
function stubFetch(status, body) {
  const calls = [];
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 202 ? 'Accepted' : 'Service Unavailable',
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  return { fetchImpl, calls };
}

test('startWorkflowRequest posts /api/projects/:pid/workflows with the start contract', async () => {
  const { startWorkflowRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl, calls } = stubFetch(202, { card_id: 'c-1', run_id: 'run-1' });
  const out = await startWorkflowRequest(
    'p-1',
    { title: 'Ship it', description: 'Do the thing', confirm_local: true },
    { fetchImpl },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/projects/p-1/workflows');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    title: 'Ship it',
    description: 'Do the thing',
    confirm_local: true,
  });
  assert.deepEqual(out, { card_id: 'c-1', run_id: 'run-1' });
});

test('getWorkflowRequest GETs /api/workflows/:runId and returns the parsed detail', async () => {
  const { getWorkflowRequest } = await import('../api/workflow-client.mjs');
  const detail = { run_id: 'run-1', card_id: 'c-1', status: 'Running', stage: 'execute', tasks: [] };
  const { fetchImpl, calls } = stubFetch(200, detail);
  const out = await getWorkflowRequest('run-1', { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/workflows/run-1');
  assert.equal(calls[0].init.method, 'GET');
  assert.deepEqual(out, detail);
});

test('cancelWorkflowRequest posts /api/workflows/:runId/cancel and returns {ok:true}', async () => {
  const { cancelWorkflowRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl, calls } = stubFetch(200, { ok: true });
  const out = await cancelWorkflowRequest('run-1', { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/workflows/run-1/cancel');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(out, { ok: true });
});

test('API error bodies map to an Error carrying the status and body prefix', async () => {
  const { getWorkflowRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl, calls } = stubFetch(
    503,
    JSON.stringify({ error: 'FlowKit executor is unavailable', code: 'FLOWKIT_UNAVAILABLE' }),
  );
  await assert.rejects(() => getWorkflowRequest('run-1', { fetchImpl }), (e) => {
    assert.ok(e instanceof Error);
    assert.ok(e.message.includes('503'), `message should carry the status: ${e.message}`);
    assert.ok(e.message.includes('FLOWKIT_UNAVAILABLE'), `message should carry the body prefix: ${e.message}`);
    return true;
  });
  assert.equal(calls.length, 1);
});

test('base is injectable and trailing slashes are normalized', async () => {
  const { startWorkflowRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl, calls } = stubFetch(202, { card_id: 'c-2', run_id: 'run-2' });
  await startWorkflowRequest('p-2', { title: 'T' }, { fetchImpl, base: 'http://127.0.0.1:3081/api/' });
  assert.equal(calls[0].url, 'http://127.0.0.1:3081/api/projects/p-2/workflows');
});
