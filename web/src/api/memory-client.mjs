// Project memory HTTP client (Phase 4 plan: memory contracts + review API).
// Dependency-free JS (kept out of client.ts so `node --test` can exercise the wire
// contract directly with a stubbed fetch); the typed wrappers live in client.ts.
// Endpoints (dsh/rc3/deepkode-api.js):
//   GET    /api/projects/:pid/memory?status=   → 200 {records}
//   POST   /api/projects/:pid/memory           {kind,title,content,expires_at?} → 201 {record}
//   POST   /api/memory/:id/approve             → 200 {record}
//   POST   /api/memory/:id/revoke              {note?} → 200 {record}
//   POST   /api/memory/:id/reject              {note?} → 200 {record}
//   POST   /api/memory/:id/delete              → 200 {record}
//   PATCH  /api/memory/:id                     {title?,content?,note?} → 200 {record}
// fetchImpl/base are injectable for tests; defaults are global fetch and '/api'.
// Non-2xx throws Error carrying {status, code, detail} like workflow-client.

const DEFAULT_BASE = '/api';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Strip trailing slashes so 'http://host:3081/api/' and '/api' agree. */
function normalizeBase(base) {
  const b = base == null || base === '' ? DEFAULT_BASE : String(base);
  return b.replace(/\/+$/, '');
}

/** One JSON request; non-2xx throws Error with status/code/detail for inline UI handling. */
async function request(method, path, { body, fetchImpl, base } = {}) {
  const fetchFn = fetchImpl || fetch;
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetchFn(normalizeBase(base) + path, init);
  const text = await res.text().catch(() => '');
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    const code = isObject(parsed) && typeof parsed.code === 'string' ? parsed.code : '';
    const detail = isObject(parsed) && typeof parsed.error === 'string' && parsed.error
      ? parsed.error
      : isObject(parsed) && typeof parsed.message === 'string' && parsed.message
        ? parsed.message
        : text.trim()
          ? text.trim().slice(0, 200)
          : (res.statusText || 'Request failed');
    const err = new Error(`${res.status} ${detail}${code ? ` (${code})` : ''}`);
    err.status = res.status;
    err.code = code;
    err.detail = detail;
    throw err;
  }
  return parsed;
}

/** GET /api/projects/:pid/memory?status= → {records}. */
export function listMemoryRequest(pid, opts, { fetchImpl, base } = {}) {
  const status = isObject(opts) && typeof opts.status === 'string' ? opts.status.trim() : '';
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  return request('GET', `/projects/${encodeURIComponent(pid)}/memory${query}`, { fetchImpl, base });
}

/** POST /api/projects/:pid/memory {kind,title,content,expires_at?} → 201 {record}. */
export function createMemoryRequest(pid, input, { fetchImpl, base } = {}) {
  const source = isObject(input) ? input : {};
  const body = {
    kind: source.kind,
    title: source.title,
    content: source.content,
  };
  if (source.expires_at !== undefined && source.expires_at !== null) {
    body.expires_at = source.expires_at;
  }
  return request('POST', `/projects/${encodeURIComponent(pid)}/memory`, { body, fetchImpl, base });
}

/** POST /api/memory/:id/approve → 200 {record}. */
export function approveMemoryRequest(id, { fetchImpl, base } = {}) {
  return request('POST', `/memory/${encodeURIComponent(id)}/approve`, { fetchImpl, base });
}

function noteBody(opts) {
  const note = isObject(opts) && typeof opts.note === 'string' ? opts.note : undefined;
  return note !== undefined ? { note } : {};
}

/** POST /api/memory/:id/revoke {note?} → 200 {record}. */
export function revokeMemoryRequest(id, opts, { fetchImpl, base } = {}) {
  return request('POST', `/memory/${encodeURIComponent(id)}/revoke`, {
    body: noteBody(opts),
    fetchImpl,
    base,
  });
}

/** POST /api/memory/:id/reject {note?} → 200 {record} (candidate → revoked). */
export function rejectMemoryRequest(id, opts, { fetchImpl, base } = {}) {
  return request('POST', `/memory/${encodeURIComponent(id)}/reject`, {
    body: noteBody(opts),
    fetchImpl,
    base,
  });
}

/** POST /api/memory/:id/delete → 200 {record}. */
export function deleteMemoryRequest(id, { fetchImpl, base } = {}) {
  return request('POST', `/memory/${encodeURIComponent(id)}/delete`, { fetchImpl, base });
}

/** PATCH /api/memory/:id {title?,content?,note?} → 200 {record} (revision++). */
export function correctMemoryRequest(id, input, { fetchImpl, base } = {}) {
  const source = isObject(input) ? input : {};
  const body = {};
  for (const key of ['title', 'content', 'note']) {
    if (source[key] !== undefined && source[key] !== null) body[key] = source[key];
  }
  return request('PATCH', `/memory/${encodeURIComponent(id)}`, { body, fetchImpl, base });
}
