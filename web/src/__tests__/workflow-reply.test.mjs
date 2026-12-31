// RED/GREEN tests for the workflow reply control: pure request builder and update wire call.
// Run: cd web && mise exec -- node --test src/__tests__/workflow-reply.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkflowReplyRequest, approveProposalRequest } from '../views/workflowDetail.mjs';

function stubFetch(status, body) {
  const calls = [];
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Conflict',
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  return { fetchImpl, calls };
}

test('buildWorkflowReplyRequest builds the exact update body with confirm_local true', () => {
  const body = buildWorkflowReplyRequest({
    action: 'approve',
    operationId: 'op-123',
    expectedRevision: '7',
    waitId: 'wait-abc',
  });
  assert.deepEqual(body, {
    action: 'approve',
    operationId: 'op-123',
    expectedRevision: '7',
    waitId: 'wait-abc',
    confirm_local: true,
  });
});

test('buildWorkflowReplyRequest accepts revision alias and always confirms local', () => {
  const body = buildWorkflowReplyRequest({
    action: 'revise',
    operationId: 'op-9',
    revision: '0',
    waitId: 'wait-0',
    confirm_local: false,
  });
  assert.deepEqual(body, {
    action: 'revise',
    operationId: 'op-9',
    expectedRevision: '0',
    waitId: 'wait-0',
    confirm_local: true,
  });
});

test('buildWorkflowReplyRequest includes a non-empty note and omits empty, whitespace-only or absent notes', () => {
  const base = {
    action: 'clarify',
    operationId: 'op-note',
    expectedRevision: '7',
    waitId: 'wait-note',
  };
  assert.deepEqual(buildWorkflowReplyRequest({ ...base, note: '  Owner says totals come from docs/notes.md  ' }), {
    action: 'clarify',
    operationId: 'op-note',
    expectedRevision: '7',
    waitId: 'wait-note',
    note: 'Owner says totals come from docs/notes.md',
    confirm_local: true,
  });
  assert.deepEqual(buildWorkflowReplyRequest({ ...base, note: 'line one\nline two' }), {
    action: 'clarify',
    operationId: 'op-note',
    expectedRevision: '7',
    waitId: 'wait-note',
    note: 'line one\nline two',
    confirm_local: true,
  });
  for (const note of [undefined, '', '   ', '\n\t ']) {
    const body = buildWorkflowReplyRequest({ ...base, note });
    assert.deepEqual(body, {
      action: 'clarify',
      operationId: 'op-note',
      expectedRevision: '7',
      waitId: 'wait-note',
      confirm_local: true,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'note'), false);
  }
});

test('buildWorkflowReplyRequest rejects notes over 4000 characters or non-string values', () => {
  const base = { action: 'clarify', operationId: 'op-1', expectedRevision: '1', waitId: 'wait-1' };
  assert.throws(() => buildWorkflowReplyRequest({ ...base, note: 'x'.repeat(4001) }), /note/);
  assert.throws(() => buildWorkflowReplyRequest({ ...base, note: 42 }), /note/);
  assert.throws(() => buildWorkflowReplyRequest({ ...base, note: { text: 'no' } }), /note/);
  const ok = buildWorkflowReplyRequest({ ...base, note: 'x'.repeat(4000) });
  assert.equal(ok.note.length, 4000);
});

test('buildWorkflowReplyRequest rejects incomplete or non-decimal inputs', () => {
  const base = { action: 'approve', operationId: 'op-1', expectedRevision: '1', waitId: 'wait-1' };
  assert.throws(() => buildWorkflowReplyRequest({ ...base, action: '   ' }), /action/);
  assert.throws(() => buildWorkflowReplyRequest({ ...base, operationId: '' }), /operationId/);
  assert.throws(() => buildWorkflowReplyRequest({ ...base, waitId: '' }), /waitId/);
  assert.throws(() => buildWorkflowReplyRequest({ ...base, expectedRevision: '01' }), /expectedRevision/);
  assert.throws(() => buildWorkflowReplyRequest({ ...base, expectedRevision: '1.5' }), /expectedRevision/);
  assert.throws(() => buildWorkflowReplyRequest({ ...base, expectedRevision: '' }), /expectedRevision/);
  assert.throws(() => buildWorkflowReplyRequest(null), /requires/);
});

test('buildWorkflowReplyRequest includes proposal_digest only for approve with a valid 64-hex digest', () => {
  const digest = 'f'.repeat(64);
  const base = {
    action: 'approve',
    operationId: 'op-approve',
    expectedRevision: '7',
    waitId: 'wait-approval',
  };
  const body = buildWorkflowReplyRequest({ ...base, proposalDigest: digest });
  assert.deepEqual(body, {
    action: 'approve',
    operationId: 'op-approve',
    expectedRevision: '7',
    waitId: 'wait-approval',
    proposal_digest: digest,
    confirm_local: true,
  });

  const rejected = buildWorkflowReplyRequest({ ...base, action: 'reject', proposalDigest: digest });
  assert.equal(Object.prototype.hasOwnProperty.call(rejected, 'proposal_digest'), false);
  assert.deepEqual(rejected, {
    action: 'reject',
    operationId: 'op-approve',
    expectedRevision: '7',
    waitId: 'wait-approval',
    confirm_local: true,
  });

  for (const proposalDigest of [undefined, null, '', '   ']) {
    const omitted = buildWorkflowReplyRequest({ ...base, proposalDigest });
    assert.equal(Object.prototype.hasOwnProperty.call(omitted, 'proposal_digest'), false);
  }

  for (const proposalDigest of ['abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 42, {}]) {
    assert.throws(() => buildWorkflowReplyRequest({ ...base, proposalDigest }), /proposalDigest|proposal_digest/);
  }
});

test('approveProposalRequest builds an approve body requiring a valid proposal digest', () => {
  const digest = '1'.repeat(64);
  const body = approveProposalRequest({
    operationId: 'op-approve',
    expectedRevision: '7',
    waitId: 'wait-approval',
    proposalDigest: digest,
    note: '  Looks good  ',
  });
  assert.deepEqual(body, {
    action: 'approve',
    operationId: 'op-approve',
    expectedRevision: '7',
    waitId: 'wait-approval',
    note: 'Looks good',
    proposal_digest: digest,
    confirm_local: true,
  });
  assert.throws(() => approveProposalRequest({
    operationId: 'op-approve',
    expectedRevision: '7',
    waitId: 'wait-approval',
    proposalDigest: 'short',
  }), /proposalDigest|proposal_digest/);
  assert.throws(() => approveProposalRequest({
    operationId: 'op-approve',
    expectedRevision: '7',
    waitId: 'wait-approval',
  }), /proposalDigest|proposal_digest/);
});

test('updateWorkflowRequest POSTs /api/workflows/:runId/update with the reply body', async () => {
  const { updateWorkflowRequest } = await import('../api/workflow-client.mjs');
  const body = buildWorkflowReplyRequest({
    action: 'approve',
    operationId: 'op-123',
    expectedRevision: '7',
    waitId: 'wait-abc',
  });
  const response = {
    ok: true,
    run_id: 'run-1',
    status: 'Running',
    stage: 'execute',
    workflow: { revision: '8' },
    detail: { outcome: { state: 'in_progress' }, result: { summary: null, steps: [], evidence: [], truncated: false } },
  };
  const { fetchImpl, calls } = stubFetch(200, response);
  const out = await updateWorkflowRequest('run-1', body, { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/workflows/run-1/update');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), body);
  assert.deepEqual(out, response);
});

test('updateWorkflowRequest posts a reply body carrying the optional note', async () => {
  const { updateWorkflowRequest } = await import('../api/workflow-client.mjs');
  const body = buildWorkflowReplyRequest({
    action: 'clarify',
    operationId: 'op-note',
    expectedRevision: '7',
    waitId: 'wait-note',
    note: 'Totals come from docs/notes.md',
  });
  const { fetchImpl, calls } = stubFetch(200, { ok: true });
  await updateWorkflowRequest('run-1', body, { fetchImpl });
  assert.equal(calls[0].url, '/api/workflows/run-1/update');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    action: 'clarify',
    operationId: 'op-note',
    expectedRevision: '7',
    waitId: 'wait-note',
    note: 'Totals come from docs/notes.md',
    confirm_local: true,
  });
});

test('updateWorkflowRequest encodes the run id and honors an injectable base', async () => {
  const { updateWorkflowRequest } = await import('../api/workflow-client.mjs');
  const body = buildWorkflowReplyRequest({
    action: 'approve',
    operationId: 'op-1',
    expectedRevision: '1',
    waitId: 'wait-1',
  });
  const { fetchImpl, calls } = stubFetch(200, { ok: true });
  await updateWorkflowRequest('run/with spaces', body, { fetchImpl, base: 'http://127.0.0.1:3081/api/' });
  assert.equal(calls[0].url, 'http://127.0.0.1:3081/api/workflows/run%2Fwith%20spaces/update');
});

test('updateWorkflowRequest surfaces typed error code, status and body message', async () => {
  const { updateWorkflowRequest } = await import('../api/workflow-client.mjs');
  const body = buildWorkflowReplyRequest({
    action: 'approve',
    operationId: 'op-1',
    expectedRevision: '1',
    waitId: 'wait-1',
  });
  const { fetchImpl } = stubFetch(409, {
    error: 'workflow update wait identity is stale or does not match this run and revision',
    code: 'FLOWKIT_UPDATE_STALE',
  });
  await assert.rejects(() => updateWorkflowRequest('run-1', body, { fetchImpl }), (e) => {
    assert.ok(e instanceof Error);
    assert.equal(e.code, 'FLOWKIT_UPDATE_STALE');
    assert.equal(e.status, 409);
    assert.equal(e.detail, 'workflow update wait identity is stale or does not match this run and revision');
    assert.ok(e.message.includes('409'));
    assert.ok(e.message.includes('FLOWKIT_UPDATE_STALE') || e.message.includes('stale'));
    return true;
  });
});

test('updateWorkflowRequest falls back to an HTTP error when the body is not JSON', async () => {
  const { updateWorkflowRequest } = await import('../api/workflow-client.mjs');
  const body = buildWorkflowReplyRequest({
    action: 'approve',
    operationId: 'op-1',
    expectedRevision: '1',
    waitId: 'wait-1',
  });
  const { fetchImpl } = stubFetch(503, '<html>unavailable</html>');
  await assert.rejects(() => updateWorkflowRequest('run-1', body, { fetchImpl }), (e) => {
    assert.ok(e instanceof Error);
    assert.equal(e.status, 503);
    assert.equal(e.code, '');
    assert.ok(e.message.includes('503'));
    return true;
  });
});
