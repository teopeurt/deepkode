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

test('startWorkflowRequest retry carries card_id alongside the editable requirement', async () => {
  const { startWorkflowRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl, calls } = stubFetch(202, { card_id: 'c-1', run_id: 'run-2' });
  await startWorkflowRequest(
    'p-1',
    { card_id: 'c-1', title: 'Retry', description: '## What should change\nDo it' },
    { fetchImpl },
  );
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    card_id: 'c-1',
    title: 'Retry',
    description: '## What should change\nDo it',
  });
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

// ---------- workflow definition template endpoints ----------

test('getWorkflowDefinitionRequest GETs /api/workflow-definition and returns the envelope', async () => {
  const { getWorkflowDefinitionRequest } = await import('../api/workflow-client.mjs');
  const envelope = { id: 'deepkode-engineering', definition: { id: 'deepkode-engineering' }, layout: {}, is_default: true, updated_at: null, available: true };
  const { fetchImpl, calls } = stubFetch(200, envelope);
  const out = await getWorkflowDefinitionRequest({ fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/workflow-definition');
  assert.equal(calls[0].init.method, 'GET');
  assert.deepEqual(out, envelope);
});

test('saveWorkflowDefinitionRequest PUTs /api/workflow-definition with {definition, layout}', async () => {
  const { saveWorkflowDefinitionRequest } = await import('../api/workflow-client.mjs');
  const definition = { id: 'deepkode-engineering', version: 2, stages: {} };
  const layout = { triage: { x: 0, y: 0 } };
  const { fetchImpl, calls } = stubFetch(200, { id: 'deepkode-engineering', definition, layout, is_default: false, updated_at: 1, available: true });
  const out = await saveWorkflowDefinitionRequest({ definition, layout }, { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/workflow-definition');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { definition, layout });
  assert.equal(out.is_default, false);
});

test('saveWorkflowDefinitionRequest surfaces a 400 WORKFLOW_DEFINITION_INVALID error body', async () => {
  const { saveWorkflowDefinitionRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl } = stubFetch(
    400,
    JSON.stringify({ error: "stage 'triage': action 'proceed' targets unknown stage 'limbo'", code: 'WORKFLOW_DEFINITION_INVALID' }),
  );
  await assert.rejects(
    () => saveWorkflowDefinitionRequest({ definition: { id: 'deepkode-engineering' } }, { fetchImpl }),
    (e) => {
      assert.ok(e instanceof Error);
      assert.ok(e.message.includes('400'), `message should carry the status: ${e.message}`);
      assert.ok(e.message.includes('WORKFLOW_DEFINITION_INVALID'), `message should carry the code: ${e.message}`);
      return true;
    },
  );
});

test('resetWorkflowDefinitionRequest DELETEs /api/workflow-definition and returns the default envelope', async () => {
  const { resetWorkflowDefinitionRequest } = await import('../api/workflow-client.mjs');
  const envelope = { id: 'deepkode-engineering', definition: { id: 'deepkode-engineering' }, layout: {}, is_default: true, updated_at: null, available: true };
  const { fetchImpl, calls } = stubFetch(200, envelope);
  const out = await resetWorkflowDefinitionRequest({ fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/workflow-definition');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(out.is_default, true);
});
