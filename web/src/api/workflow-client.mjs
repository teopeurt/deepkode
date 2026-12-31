// FlowKit workflow HTTP client (plan Task 7; spec §6 "API and UI").
// Dependency-free JS (kept out of client.ts so `node --test` can exercise the wire
// contract directly with a stubbed fetch); the typed wrappers live in client.ts.
// Endpoints (dsh/rc3/deepkode-api.js, plan Task 5):
//   POST /api/projects/:pid/workflows      {title,description,confirm_local?} → 202 {card_id,run_id}
//   GET  /api/workflows/:runId             → workflow detail (linkage + latest FlowKit snapshot)
//   POST /api/workflows/:runId/cancel      → {ok:true}
// fetchImpl/base are injectable for tests; defaults are global fetch and '/api'.

const DEFAULT_BASE = '/api';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Strip trailing slashes so 'http://host:3081/api/' and '/api' agree. */
function normalizeBase(base) {
  const b = base == null || base === '' ? DEFAULT_BASE : String(base);
  return b.replace(/\/+$/, '');
}

/**
 * One JSON request; non-2xx throws an Error whose message carries the status and
 * the first 200 chars of the body (e.g. "503 {\"error\":\"FlowKit executor is unavailable\",...}").
 */
async function request(method, path, { body, fetchImpl, base } = {}) {
  const fetchFn = fetchImpl || fetch;
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetchFn(normalizeBase(base) + path, init);
  if (!res.ok) {
    let detail = res.statusText || 'Request failed';
    try {
      const text = await res.text();
      if (text) detail = text.slice(0, 200);
    } catch { /* body-less failure: keep the status text */ }
    throw new Error(`${res.status} ${detail}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

/**
 * POST /api/projects/:pid/goals — natural-language goal intake.
 * 202 {intent:'investigate', card_id, run_id} | 200 {intent:'implement'} |
 * 200 {intent:'question'|'unclear', question}. Non-2xx throws Error carrying
 * status/code/detail for inline UI handling.
 */
export async function submitGoalRequest(pid, input, { fetchImpl, base } = {}) {
  const body = {
    text: input?.text,
    ...(input?.confirm_local !== undefined ? { confirm_local: input.confirm_local === true } : {}),
  };
  const fetchFn = fetchImpl || fetch;
  const res = await fetchFn(normalizeBase(base) + `/projects/${encodeURIComponent(pid)}/goals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text().catch(() => '');
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    const code = isObject(parsed) && typeof parsed.code === 'string' ? parsed.code : '';
    const detail = isObject(parsed) && typeof parsed.error === 'string'
      ? parsed.error
      : (res.statusText || 'Request failed');
    const err = new Error(`${res.status} ${detail}${code ? ` (${code})` : ''}`);
    err.status = res.status;
    err.code = code;
    err.detail = detail;
    throw err;
  }
  return parsed;
}

/**
 * POST /api/projects/:pid/changes — start an approval-gated change run.
 * Body {text, confirm_local?}; 202 {intent:'implement', card_id, run_id};
 * 409 GOAL_NOT_IMPLEMENTABLE and 200 question responses surface typed
 * status/code/detail for inline UI handling.
 */
export async function submitChangeRequest(pid, input, { fetchImpl, base } = {}) {
  const body = {
    text: input?.text,
    ...(input?.confirm_local !== undefined ? { confirm_local: input.confirm_local === true } : {}),
  };
  const fetchFn = fetchImpl || fetch;
  const res = await fetchFn(normalizeBase(base) + `/projects/${encodeURIComponent(pid)}/changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text().catch(() => '');
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    const code = isObject(parsed) && typeof parsed.code === 'string' ? parsed.code : '';
    const detail = isObject(parsed) && typeof parsed.error === 'string'
      ? parsed.error
      : (res.statusText || 'Request failed');
    const err = new Error(`${res.status} ${detail}${code ? ` (${code})` : ''}`);
    err.status = res.status;
    err.code = code;
    err.detail = detail;
    throw err;
  }
  return parsed;
}

/** POST /api/projects/:pid/workflows — start a FlowKit workflow card → 202 {card_id,run_id}. */
export function startWorkflowRequest(pid, input, { fetchImpl, base } = {}) {
  const body = {
    ...(input?.card_id !== undefined ? { card_id: input.card_id } : {}),
    title: input?.title,
    ...(input?.description !== undefined ? { description: input.description } : {}),
    ...(input?.confirm_local !== undefined ? { confirm_local: input.confirm_local === true } : {}),
  };
  return request(
    'POST',
    `/projects/${encodeURIComponent(pid)}/workflows`,
    { body, fetchImpl, base },
  );
}

/** GET /api/workflows/:runId — linkage + latest snapshot (stage/status/tasks). */
export function getWorkflowRequest(runId, { fetchImpl, base } = {}) {
  return request('GET', `/workflows/${encodeURIComponent(runId)}`, { fetchImpl, base });
}

/** POST /api/workflows/:runId/cancel — cancel the run and fence late work → {ok:true}. */
export function cancelWorkflowRequest(runId, { fetchImpl, base } = {}) {
  return request('POST', `/workflows/${encodeURIComponent(runId)}/cancel`, { fetchImpl, base });
}

/**
 * POST /api/workflows/:runId/update — owner human reply.
 * Success → {ok, run_id, status, stage, workflow, detail, waitId?}.
 * Non-2xx → Error carrying status, code and detail for inline typed handling.
 */
export async function updateWorkflowRequest(runId, body, { fetchImpl, base } = {}) {
  const fetchFn = fetchImpl || fetch;
  const payload = isObject(body) ? { ...body } : {};
  if (
    payload.proposal_digest === undefined
    || payload.proposal_digest === null
    || payload.proposal_digest === ''
  ) {
    delete payload.proposal_digest;
  }
  const res = await fetchFn(normalizeBase(base) + `/workflows/${encodeURIComponent(runId)}/update`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text().catch(() => '');
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = {};
  }
  if (!res.ok) {
    const code = isObject(parsed) && typeof parsed.code === 'string' ? parsed.code : '';
    const detail = isObject(parsed) && typeof parsed.error === 'string'
      ? parsed.error
      : (res.statusText || 'Request failed');
    const err = new Error(`${res.status} ${detail}${code ? ` (${code})` : ''}`);
    err.status = res.status;
    err.code = code;
    err.detail = detail;
    throw err;
  }
  return parsed;
}

/** GET /api/workflow-definition — the active definition template envelope
 *  {id, definition, layout, is_default, updated_at, available}. */
export function getWorkflowDefinitionRequest({ fetchImpl, base } = {}) {
  return request('GET', '/workflow-definition', { fetchImpl, base });
}

/** PUT /api/workflow-definition — save {definition, layout?} (validated server-side)
 *  → envelope; a 400 carries code WORKFLOW_DEFINITION_INVALID. */
export function saveWorkflowDefinitionRequest(payload, { fetchImpl, base } = {}) {
  return request('PUT', '/workflow-definition', { body: payload ?? {}, fetchImpl, base });
}

/** DELETE /api/workflow-definition — delete the stored row (back to the pinned default) → envelope. */
export function resetWorkflowDefinitionRequest({ fetchImpl, base } = {}) {
  return request('DELETE', '/workflow-definition', { fetchImpl, base });
}
