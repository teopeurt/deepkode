// RED/GREEN tests for Phase 4 project memory web UI helpers + wire client.
// Node test runner, no deps: stub fetch asserts method/path/body + typed error mapping;
// pure helper cases cover normalization bounds, expiry, tones/labels, transitions and grouping.
// Run: cd web && mise exec -- node --test src/__tests__/memory-ui.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canApprove,
  canDelete,
  canRevoke,
  filterMemoryRecords,
  memoryContentPreview,
  memoryGroups,
  memoryProvenanceSummary,
  memoryStatusLabel,
  memoryStatusTone,
  normalizeMemoryRecord,
} from '../views/memoryModel.mjs';
import {
  approveMemoryRequest,
  correctMemoryRequest,
  createMemoryRequest,
  deleteMemoryRequest,
  listMemoryRequest,
  rejectMemoryRequest,
  revokeMemoryRequest,
} from '../api/memory-client.mjs';

function stubFetch(status, body) {
  const calls = [];
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 201 ? 'Created' : status === 200 ? 'OK' : 'Error',
      text: async () => text,
      json: async () => (text ? JSON.parse(text) : {}),
    };
  };
  return { fetchImpl, calls };
}

// ---------- memory-client request builders ----------

test('listMemoryRequest GETs /api/projects/:pid/memory with optional status filter', async () => {
  const { fetchImpl, calls } = stubFetch(200, { records: [] });
  const out = await listMemoryRequest('p 1', { status: 'approved' }, { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/projects/p%201/memory?status=approved');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.body, undefined);
  assert.deepEqual(out, { records: [] });

  const { fetchImpl: f2, calls: c2 } = stubFetch(200, { records: [{ id: 'mem-1' }] });
  const out2 = await listMemoryRequest('p-1', {}, { fetchImpl: f2 });
  assert.equal(c2[0].url, '/api/projects/p-1/memory');
  assert.equal(c2[0].init.method, 'GET');
  assert.deepEqual(out2, { records: [{ id: 'mem-1' }] });
});

test('createMemoryRequest POSTs candidate fields and omits absent expires_at', async () => {
  const { fetchImpl, calls } = stubFetch(201, { record: { id: 'mem-1', status: 'candidate' } });
  const out = await createMemoryRequest(
    'p-1',
    { kind: 'lesson', title: 'T', content: 'C', expires_at: 1700000000000 },
    { fetchImpl },
  );
  assert.equal(calls[0].url, '/api/projects/p-1/memory');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    kind: 'lesson',
    title: 'T',
    content: 'C',
    expires_at: 1700000000000,
  });
  assert.deepEqual(out, { record: { id: 'mem-1', status: 'candidate' } });

  const { fetchImpl: f2, calls: c2 } = stubFetch(201, { record: { id: 'mem-2' } });
  await createMemoryRequest('p-1', { kind: 'fact', title: 'A', content: 'B' }, { fetchImpl: f2 });
  assert.deepEqual(JSON.parse(c2[0].init.body), { kind: 'fact', title: 'A', content: 'B' });
});

test('approve/delete POST action paths without a body', async () => {
  const { fetchImpl, calls } = stubFetch(200, { record: { id: 'mem-1', status: 'approved' } });
  const approved = await approveMemoryRequest('mem-1', { fetchImpl });
  assert.equal(calls[0].url, '/api/memory/mem-1/approve');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, undefined);
  assert.equal(approved.record.status, 'approved');

  const { fetchImpl: f2, calls: c2 } = stubFetch(200, { record: { id: 'mem-1', status: 'deleted' } });
  await deleteMemoryRequest('mem-1', { fetchImpl: f2 });
  assert.equal(c2[0].url, '/api/memory/mem-1/delete');
  assert.equal(c2[0].init.method, 'POST');
  assert.equal(c2[0].init.body, undefined);
});

test('revoke and reject POST optional note bodies', async () => {
  const { fetchImpl, calls } = stubFetch(200, { record: { id: 'mem-1', status: 'revoked' } });
  await revokeMemoryRequest('mem-1', { note: 'outdated' }, { fetchImpl });
  assert.equal(calls[0].url, '/api/memory/mem-1/revoke');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { note: 'outdated' });

  const { fetchImpl: f2, calls: c2 } = stubFetch(200, { record: { id: 'mem-1', status: 'revoked' } });
  await revokeMemoryRequest('mem-1', {}, { fetchImpl: f2 });
  assert.deepEqual(JSON.parse(c2[0].init.body), {});

  const { fetchImpl: f3, calls: c3 } = stubFetch(200, { record: { id: 'mem-2', status: 'revoked' } });
  await rejectMemoryRequest('mem-2', { note: 'unsafe' }, { fetchImpl: f3 });
  assert.equal(c3[0].url, '/api/memory/mem-2/reject');
  assert.equal(c3[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(c3[0].init.body), { note: 'unsafe' });
});

test('correctMemoryRequest PATCHes only supplied correction fields', async () => {
  const { fetchImpl, calls } = stubFetch(200, { record: { id: 'mem-1', revision: 2 } });
  const out = await correctMemoryRequest('mem-1', { title: 'New', content: 'Body' }, { fetchImpl });
  assert.equal(calls[0].url, '/api/memory/mem-1');
  assert.equal(calls[0].init.method, 'PATCH');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { title: 'New', content: 'Body' });
  assert.equal(out.record.revision, 2);

  const { fetchImpl: f2, calls: c2 } = stubFetch(200, { record: { id: 'mem-1' } });
  await correctMemoryRequest('mem-1', { note: 'typo' }, { fetchImpl: f2 });
  assert.deepEqual(JSON.parse(c2[0].init.body), { note: 'typo' });
});

test('memory client errors carry status, code and detail', async () => {
  const { fetchImpl } = stubFetch(400, {
    error: 'Invalid memory transition from approved to approved',
    code: 'MEMORY_INVALID_TRANSITION',
  });
  await assert.rejects(
    () => approveMemoryRequest('mem-1', { fetchImpl }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.status, 400);
      assert.equal(err.code, 'MEMORY_INVALID_TRANSITION');
      assert.equal(err.detail, 'Invalid memory transition from approved to approved');
      assert.match(err.message, /400/);
      assert.match(err.message, /MEMORY_INVALID_TRANSITION/);
      return true;
    },
  );

  const { fetchImpl: f2 } = stubFetch(404, { error: 'Memory record not found', code: 'MEMORY_NOT_FOUND' });
  await assert.rejects(
    () => deleteMemoryRequest('mem-missing', { fetchImpl: f2 }),
    (err) => {
      assert.equal(err.status, 404);
      assert.equal(err.code, 'MEMORY_NOT_FOUND');
      assert.equal(err.detail, 'Memory record not found');
      return true;
    },
  );

  const { fetchImpl: f3 } = stubFetch(500, 'not json');
  await assert.rejects(
    () => listMemoryRequest('p-1', {}, { fetchImpl: f3 }),
    (err) => {
      assert.equal(err.status, 500);
      assert.equal(err.code, '');
      assert.equal(err.detail, 'not json');
      return true;
    },
  );
});

test('memory client normalizes base and encodes ids', async () => {
  const { fetchImpl, calls } = stubFetch(200, { record: { id: 'm' } });
  await revokeMemoryRequest('mem a/b', null, {
    fetchImpl,
    base: 'http://127.0.0.1:3081/api/',
  });
  assert.equal(calls[0].url, 'http://127.0.0.1:3081/api/memory/mem%20a%2Fb/revoke');
  assert.deepEqual(JSON.parse(calls[0].init.body), {});
});

// ---------- memoryModel pure helpers ----------

test('normalizeMemoryRecord clamps bounds, aliases snake_case and computes expired', () => {
  const raw = {
    id: 'mem-1',
    project_id: 'p-1',
    kind: 'lesson',
    title: `  ${'t'.repeat(250)}`,
    content: 'c'.repeat(4500),
    status: 'approved',
    revision: '3',
    provenance: {
      source: 'run',
      run_id: 'run-1',
      card_id: 'card-1',
      step: 'investigate',
      actor: 'workflow',
      at: 1000,
      corrections: [{ at: 1 }, { at: 2 }],
    },
    created_at: 10,
    updated_at: 20,
    reviewed_by: 'owner',
    reviewed_at: 30,
    expires_at: 5000,
    note: 'kept',
  };
  const normalized = normalizeMemoryRecord(raw, 6000);
  assert.equal(normalized.id, 'mem-1');
  assert.equal(normalized.projectId, 'p-1');
  assert.equal(normalized.kind, 'lesson');
  assert.equal(normalized.title.length, 200);
  assert.equal(normalized.content.length, 4000);
  assert.equal(normalized.status, 'approved');
  assert.equal(normalized.revision, 3);
  assert.equal(normalized.createdAt, 10);
  assert.equal(normalized.updatedAt, 20);
  assert.equal(normalized.reviewedBy, 'owner');
  assert.equal(normalized.reviewedAt, 30);
  assert.equal(normalized.expiresAt, 5000);
  assert.equal(normalized.note, 'kept');
  assert.equal(normalized.expired, true);
  assert.equal(normalized.provenance.runId, 'run-1');
  assert.equal(normalized.provenance.cardId, 'card-1');
  assert.equal(normalized.provenance.corrections.length, 2);

  assert.equal(normalizeMemoryRecord(raw, 4000).expired, false);
  assert.equal(normalizeMemoryRecord(null), null);
  assert.equal(normalizeMemoryRecord({ id: '  ' }), null);

  const iso = normalizeMemoryRecord(
    { id: 'mem-2', kind: 'fact', status: 'candidate', expires_at: '2026-01-01T00:00:00Z' },
    Date.parse('2026-01-02T00:00:00Z'),
  );
  assert.equal(iso.title, '');
  assert.equal(iso.content, '');
  assert.equal(iso.revision, 1);
  assert.equal(iso.expired, true);
  assert.equal(typeof iso.expiresAt, 'number');
});

test('status tone and label cover every lifecycle status plus unknown', () => {
  assert.equal(memoryStatusTone('candidate'), 'warn');
  assert.equal(memoryStatusTone({ status: 'approved' }), 'ok');
  assert.equal(memoryStatusTone('revoked'), 'muted');
  assert.equal(memoryStatusTone('deleted'), 'bad');
  assert.equal(memoryStatusTone('weird'), 'muted');
  assert.equal(memoryStatusLabel('candidate'), 'Candidate');
  assert.equal(memoryStatusLabel({ status: 'approved' }), 'Approved');
  assert.equal(memoryStatusLabel('revoked'), 'Revoked');
  assert.equal(memoryStatusLabel('deleted'), 'Deleted');
  assert.equal(memoryStatusLabel('weird'), 'Unknown');
});

test('transition guards allow only candidate approve and approved revoke/delete', () => {
  assert.equal(canApprove({ status: 'candidate' }), true);
  assert.equal(canApprove({ status: 'approved' }), false);
  assert.equal(canApprove({ status: 'revoked' }), false);
  assert.equal(canApprove({ status: 'deleted' }), false);

  assert.equal(canRevoke({ status: 'approved' }), true);
  assert.equal(canRevoke({ status: 'candidate' }), false);
  assert.equal(canRevoke({ status: 'revoked' }), false);

  assert.equal(canDelete({ status: 'approved' }), true);
  assert.equal(canDelete({ status: 'candidate' }), false);
  assert.equal(canDelete({ status: 'deleted' }), false);
});

test('memoryProvenanceSummary labels run/api provenance and corrections', () => {
  assert.equal(
    memoryProvenanceSummary({
      provenance: { source: 'run', runId: 'run-1', cardId: 'card-1', step: 'investigate', actor: 'workflow' },
    }),
    'run run-1 · step investigate · card card-1 · workflow',
  );
  assert.equal(
    memoryProvenanceSummary({ provenance: { source: 'api', actor: 'owner' } }),
    'api · owner',
  );
  assert.equal(
    memoryProvenanceSummary({
      provenance: { source: 'api', actor: 'owner', corrections: [{ at: 1 }, { at: 2 }] },
    }),
    'api · owner · 2 corrections',
  );
  assert.equal(memoryProvenanceSummary({}), 'unknown source');
});

test('memoryGroups groups by lifecycle order and sorts newest first', () => {
  const records = [
    { id: 'a1', status: 'approved', updatedAt: 20, title: 'Alpha', content: 'one' },
    { id: 'c1', status: 'candidate', updatedAt: 10, title: 'Beta', content: 'two' },
    { id: 'a2', status: 'approved', updatedAt: 30, title: 'Gamma', content: 'three' },
    { id: 'r1', status: 'revoked', updatedAt: 15, title: 'Delta', content: 'four' },
  ];
  const groups = memoryGroups(records);
  assert.deepEqual(groups.map((g) => g.status), ['candidate', 'approved', 'revoked']);
  assert.equal(groups[0].label, 'Candidate');
  assert.equal(groups[0].tone, 'warn');
  assert.deepEqual(groups[1].records.map((r) => r.id), ['a2', 'a1']);
  assert.equal(groups[2].records[0].id, 'r1');
});

test('filterMemoryRecords filters by status and query; preview truncates', () => {
  const records = [
    { id: 'a1', status: 'approved', kind: 'lesson', title: 'Retry policy', content: 'Use backoff' },
    { id: 'c1', status: 'candidate', kind: 'fact', title: 'Build tool', content: 'Use vite' },
  ];
  assert.deepEqual(filterMemoryRecords(records, { status: 'approved' }).map((r) => r.id), ['a1']);
  assert.deepEqual(filterMemoryRecords(records, { query: 'VITE' }).map((r) => r.id), ['c1']);
  assert.deepEqual(filterMemoryRecords(records, { status: 'approved', query: 'build' }), []);
  assert.equal(memoryContentPreview('  a   b\n c  ', 5), 'a b c');
  assert.equal(memoryContentPreview('abcdefghij', 5), 'abcde…');
});
