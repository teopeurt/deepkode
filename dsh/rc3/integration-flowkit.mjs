// End-to-end FlowKit Elixir + Deepkode integration fixture (plan Task 8).
//
// Real stack, disposable state only:
//   - disposable PostgreSQL 16 container (--rm, tmpfs data, stopped via
//     `su postgres -c 'pg_ctl ... -m fast stop'` so the container removes itself);
//   - the real Elixir FlowKit executor sidecar
//     (flowkit:apps/flowkit_exec/scripts/deepkode_service.exs over a gRPC
//     Unix socket) started and SIGTERM-restarted around the scenarios;
//   - the real Deepkode RC3 engine (local directory mode, mock loopback SSE
//     provider, no host keys) with the FlowKit workflow service enabled.
//
// Scenarios (spec §9):
//   1. integration disabled → workflow route 503 while ordinary routes work;
//   2. enabled local mode without confirm_local → 409, no FlowKit run;
//   3. full triage → assess (one revise) → plan → branch tasks → synthesize →
//      Completed, with card linkage, task statuses and fixture files;
//   4. BEAM SIGTERM after the branch plan is enqueued → recovery from
//      PostgreSQL, exactly one join, no duplicate activity executions;
//   5. Deepkode SIGTERM mid-branch → driver resumes from workflow_runs, the
//      committed branch task is not re-executed, no duplicate file writes;
//   6. cancel fences late work and aborts the mapped live DSH session;
//   finally: everything stops, containers/sockets/dirs are gone.
//
// Run: cd /home/appadmin/workspace/deepkode-flowkit && mise exec -- node dsh/rc3/integration-flowkit.mjs
// FlowKit worktree override: FLOWKIT_ELIXIR_DIR=/path/to/flowkit-elixir-plan
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writeCredential } from './deepkode-auth.js';

const base = import.meta.dirname;
const flowkitRoot = process.env.FLOWKIT_ELIXIR_DIR
  ?? '/home/appadmin/workspace/flowkit-elixir-plan';
const flowkitExecDir = join(flowkitRoot, 'apps/flowkit_exec');
const flowkitScript = 'scripts/deepkode_service.exs';

// ---------- disposable root ----------------------------------------------------

const root = mkdtempSync(join(tmpdir(), 'deepkode-flowkit-it-'));
// Unix socket paths are capped at ~108 bytes; the scratch root is too deep, so
// the two integration sockets live in a short, owner-only /tmp subdir of their own.
const socketDir = join('/tmp', `dfkit-${randomUUID().slice(0, 8)}`);
const state = join(root, '.state');
const workspaces = join(root, 'workspaces');
const projectA = join(workspaces, 'project-A');
const projectDisabled = join(workspaces, 'disabled-A');
for (const d of [join(root, 'home'), join(state, 'dsh-home'), join(state, 'sessions'), workspaces, projectA, projectDisabled]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}
mkdirSync(socketDir, { recursive: true, mode: 0o700 });
chmodSync(socketDir, 0o700);
writeFileSync(join(projectA, 'existing.txt'), 'unchanged\n');
const auth = join(state, '.deepkode-auth.json');
const db = join(state, 'deepkode.sqlite');
const sessionsRoot = join(state, 'sessions');
const password = randomBytes(30).toString('hex');
await writeCredential(auth, password);
const authHash = () => createHash('sha256').update(readFileSync(auth)).digest('hex');
const originalAuthHash = authHash();

// ---------- mock SSE provider (scripted workflow activities) --------------------

const requests = []; // one entry per LLM call: { model, kind, taskId, prompt, hasToolResult, aborted }
const replies = []; // one entry per completed SSE reply: { at, kind, taskId }
let provider;

function contentOf(messages) {
  let out = '';
  for (const m of messages ?? []) {
    if (typeof m.content === 'string') out += `${m.content}\n`;
    else if (Array.isArray(m.content)) for (const b of m.content) if (typeof b?.text === 'string') out += `${b.text}\n`;
  }
  return out;
}

function taskTypeOf(prompt) {
  const m = prompt.match(/TASK TYPE: (\w+)/);
  return m ? m[1] : null;
}

function taskIdOf(prompt) {
  const m = prompt.match(/Task (t\d+) \(agent/);
  return m ? m[1] : null;
}

// Branch task first replies get a small delay so every restart/cancel has a
// deterministic mid-activity window to strike in.
const BRANCH_FIRST_REPLY_DELAY_MS = 400;

const frame = (delta, reason = null) => ({
  id: 'sim-flowkit', object: 'chat.completion.chunk', created: 1, model: 'task-model',
  choices: [{ index: 0, delta, finish_reason: reason }],
});

async function handleModelCall(b, req, res) {
  const prompt = contentOf(b.messages ?? []);
  const hasToolResult = (b.messages ?? []).some((m) => m.role === 'tool');
  const kind = taskTypeOf(prompt);
  const entry = { model: b.model, kind, taskId: taskIdOf(prompt), prompt, hasToolResult, aborted: false };
  requests.push(entry);
  // A client that disconnects before the response finished aborted the request
  // (session cancelled / process killed) — the abort evidence for scenario 6.
  res.on('close', () => { entry.aborted = !res.writableFinished; });
  const emit = (chunks) => {
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.end('data: [DONE]\n\n');
    replies.push({ at: Date.now(), kind, taskId: taskIdOf(prompt) });
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });

  if (kind === 'triage') {
    return emit([frame({ role: 'assistant', content: '{"route":"proceed","summary":"mock triage: implementable"}' }), frame({}, 'stop')]);
  }
  if (kind === 'assess_code') {
    // Stage entries number epochs from 1 (triage entry is epoch 0), so the
    // first assessment round is 2: revise once, then proceed.
    const round = Number((prompt.match(/Assessment round (\d+)/) ?? [])[1] ?? 1);
    const verdict = round <= 2 ? 'revise' : 'proceed';
    const findings = verdict === 'revise' ? ['missing fixture evidence'] : [];
    return emit([frame({ role: 'assistant', content: JSON.stringify({ verdict, findings }) }), frame({}, 'stop')]);
  }
  if (kind === 'plan') {
    const tasks = [
      { id: 't1', agent: 'coder', input: { goal: 'write the flowkit fixture note' } },
      { id: 't2', agent: 'tester', input: { goal: 'verify the flowkit fixture note' } },
    ];
    return emit([frame({ role: 'assistant', content: JSON.stringify({ tasks }) }), frame({}, 'stop')]);
  }
  if (kind === 'branch_task') {
    const taskId = taskIdOf(prompt);
    if (!hasToolResult) {
      await delay(BRANCH_FIRST_REPLY_DELAY_MS);
      const args = JSON.stringify({ path: `flowkit-${taskId}.txt`, text: `flowkit fixture ${taskId}\n` });
      return emit([frame({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${taskId}`, type: 'function', function: { name: 'write_workspace_text', arguments: args } }] }), frame({}, 'tool_calls')]);
    }
    return emit([frame({ role: 'assistant', content: JSON.stringify({ summary: `completed ${taskId}`, evidence: [`flowkit-${taskId}.txt written`] }) }), frame({}, 'stop')]);
  }
  if (kind === 'synthesize') {
    return emit([frame({ role: 'assistant', content: JSON.stringify({ summary: 'mock synthesis complete', evidence: ['t1', 't2'] }) }), frame({}, 'stop')]);
  }
  if (kind === null) {
    // An ordinary (non-workflow) prompt, e.g. a plain card run.
    return emit([frame({ role: 'assistant', content: 'Reply from task-model' }), frame({}, 'stop')]);
  }
  emit([frame({ role: 'assistant', content: 'unexpected prompt' }), frame({}, 'stop')]);
  throw new Error(`mock provider got an unexpected prompt: ${prompt.slice(0, 120)}`);
}

async function startProvider() {
  provider = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (error) {
        res.writeHead(400).end(JSON.stringify({ error: String(error) }));
        return;
      }
      handleModelCall(body, req, res).catch((error) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(JSON.stringify({ error: String(error?.message ?? error) }));
      });
    });
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  return provider.address().port;
}

// ---------- Deepkode process ----------------------------------------------------

const providersFile = join(root, 'providers.json');
let providerPort;
let deepkode;
let deepkodeLogs = '';
let cookie;
const reservedPort = await new Promise((resolve) => {
  const s = http.createServer();
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const url = `http://127.0.0.1:${reservedPort}`;

const baseEnv = () => ({
  PATH: process.env.PATH,
  HOME: join(root, 'home'),
  DSH_HOME: join(state, 'dsh-home'),
  FIXTURE_KEY: 'fixture-only',
  DEEPKODE_PORT: String(reservedPort),
  DEEPKODE_AUTH_FILE: auth,
  DEEPKODE_DB: db,
  DEEPKODE_SESSIONS_ROOT: sessionsRoot,
  DEEPKODE_FS_ROOTS: workspaces,
  DEEPKODE_PROVIDER_CONFIG: providersFile,
  DEEPKODE_WEB_DIST: join(base, '../../web/dist'),
  DEEPKODE_TRUSTED_HOSTS: '',
});

async function startDeepkode(extra = {}) {
  cookie = undefined;
  deepkodeLogs = '';
  const env = { ...baseEnv(), DEEPKODE_LOCAL_MODE: '1', ...extra };
  deepkode = spawn(process.execPath, ['../launcher.mjs'], { cwd: base, env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [deepkode.stdout, deepkode.stderr]) s.on('data', (v) => { deepkodeLogs += v; });
  for (let i = 0; i < 150; i++) {
    if (deepkode.exitCode !== null) break;
    try {
      const res = await call('/api/projects', undefined, undefined, cookie);
      if (res.status === 401 && deepkodeLogs.includes('business API registered')) return;
    } catch { /* not ready */ }
    await delay(100);
  }
  throw Error(`deepkode did not become ready\n${deepkodeLogs.slice(-3000)}`);
}

async function stopDeepkode(graceMs = 2500) {
  if (!deepkode || deepkode.exitCode !== null || deepkode.signalCode !== null) return;
  const done = new Promise((resolve) => deepkode.once('exit', resolve));
  deepkode.kill('SIGTERM');
  await Promise.race([done, delay(graceMs, undefined, { ref: false })]);
  if (deepkode.exitCode === null && deepkode.signalCode === null) {
    deepkode.kill('SIGKILL');
    await done;
  }
  deepkode = null;
}

// ---------- FlowKit BEAM process ------------------------------------------------

const serviceSocket = join(socketDir, 'flowkit.sock');
const activitySocket = join(socketDir, 'activity.sock');
const activityToken = randomBytes(32).toString('hex');
let beam;
let beamLogs = '';
let pg = null; // { container, port }
let schema;

function flowkitEnv() {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    FLOWKIT_POSTGRES_URL: `postgresql://postgres@127.0.0.1:${pg.port}/postgres`,
    FLOWKIT_SERVICE_SOCKET: serviceSocket,
    FLOWKIT_ACTIVITY_SOCKET: activitySocket,
    FLOWKIT_ACTIVITY_TOKEN: activityToken,
    FLOWKIT_SCHEMA: schema,
  };
}

async function startBeam() {
  beamLogs = '';
  beam = spawn('mix', ['run', flowkitScript], {
    cwd: flowkitExecDir,
    env: flowkitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const s of [beam.stdout, beam.stderr]) s.on('data', (v) => { beamLogs += v; });
  for (let i = 0; i < 400; i++) {
    if (beam.exitCode !== null) throw Error(`beam exited early (${beam.exitCode}):\n${beamLogs.slice(-3000)}`);
    if (beamLogs.includes('flowkit service listening on')) return;
    await delay(100);
  }
  throw Error(`beam did not become ready:\n${beamLogs.slice(-3000)}`);
}

async function stopBeam() {
  if (!beam || beam.exitCode !== null || beam.signalCode !== null) return;
  const done = new Promise((resolve) => beam.once('exit', resolve));
  beam.kill('SIGTERM');
  await Promise.race([done, delay(5000, undefined, { ref: false })]);
  if (beam.exitCode === null && beam.signalCode === null) {
    beam.kill('SIGKILL');
    await done;
  }
  beam = null;
  // The service's terminate removes the socket; a hard kill may leave it.
  try { rmSync(serviceSocket, { force: true }); } catch { /* best effort */ }
}

// ---------- disposable PostgreSQL 16 ---------------------------------------------

async function startPostgres() {
  const name = `deepkode-flowkit-it-${randomUUID().slice(0, 8)}`;
  const out = execFileSync('docker', [
    'run', '--rm', '-d', '--name', name, '-p', '127.0.0.1::5432',
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '--tmpfs', '/var/lib/postgresql/data', 'postgres:16',
  ], { encoding: 'utf8' });
  const container = out.trim();
  const port = Number(execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split(':')[1]);
  for (let i = 0; i < 40; i++) {
    const probe = spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { encoding: 'utf8' });
    if (probe.status === 0) return { container, port, name };
    await delay(500);
  }
  throw Error(`disposable postgres did not become ready (container ${container})`);
}

function stopPostgres() {
  if (!pg) return;
  // Prescribed path: graceful in-container fast stop; the --rm container then
  // removes itself. Fall back to `docker stop` (still no rm -f) if the exec
  // path fails, and the finally block asserts no leftovers either way.
  try {
    execFileSync('docker', ['exec', pg.container, 'su', 'postgres', '-c',
      'pg_ctl -D /var/lib/postgresql/data -m fast stop'], { encoding: 'utf8', timeout: 90_000 });
  } catch (error) {
    console.warn(`pg_ctl stop failed (${String(error?.status ?? error)}); falling back to docker stop`);
    try { execFileSync('docker', ['stop', '-t', '30', pg.container], { encoding: 'utf8', timeout: 60_000 }); } catch (e) {
      console.warn(`docker stop failed too: ${String(e?.status ?? e)}`);
    }
  }
}

function pgQuery(sql) {
  // Post-termination reads are fine; while the container runs psql goes through docker exec.
  return execFileSync('docker', ['exec', pg.container, 'psql', '-U', 'postgres', '-Atc', sql], { encoding: 'utf8' }).trim();
}

// ---------- HTTP helpers -----------------------------------------------------------

function call(path, method = 'GET', body, cookieValue = cookie, extraHeaders = {}) {
  return fetch(url + path, {
    method,
    signal: AbortSignal.timeout(10_000),
    headers: {
      ...(cookieValue ? { Cookie: cookieValue } : {}),
      ...(body ? { Origin: url, 'Content-Type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function login() {
  const r = await call('/api/auth/login', 'POST', { password });
  assert.equal(r.status, 200, await r.text());
  cookie = r.headers.get('set-cookie').split(';')[0];
}

async function response(r, code) {
  const res = await r;
  const body = await res.text();
  assert.equal(res.status, code, body);
  return body ? JSON.parse(body) : null;
}

const branchRequests = () => requests.filter((r) => r.kind === 'branch_task');
const branchCounts = () => {
  const counts = {};
  for (const r of branchRequests()) counts[r.taskId] = (counts[r.taskId] ?? 0) + 1;
  return counts;
};

/** Poll `fn` until it returns truthy, bounded by timeoutMs. */
async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await delay(150);
  }
  throw Error(`timed out after ${timeoutMs}ms waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 2000)}\nbeam=${beamLogs.slice(-1500)}\ndeepkode=${deepkodeLogs.slice(-1500)}`);
}

async function waitWorkflow(runId, predicate, timeoutMs, label) {
  return waitFor(async () => {
    let detail;
    try { detail = await response(call(`/api/workflows/${runId}`), 200); } catch { return null; }
    if (predicate(detail)) return detail;
    return null;
  }, timeoutMs, label);
}

const fileOf = (taskId) => join(projectA, `flowkit-${taskId}.txt`);
const FILE_CONTENT = (taskId) => `flowkit fixture ${taskId}\n`;

// password for login (kept out of argv)

try {
  providerPort = await startProvider();
  writeFileSync(providersFile, JSON.stringify({
    deepseek: false,
    defaultRoute: { provider: 'local-fixture', model: 'task-model' },
    providers: {
      'local-fixture': {
        api: 'openai-completions',
        apiKeyEnv: 'FIXTURE_KEY',
        baseURL: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'task-model', contextWindow: 8192, maxTokens: 512 }],
      },
    },
  }));

  // ---------- scenario 1: integration disabled --------------------------------
  await startDeepkode();
  await login();
  assert.equal((await call('/')).status, 200);
  const flowkitDisabled = await response(call('/api/projects', 'POST', { name: 'Disabled boot', path: projectDisabled }), 201);
  assert.ok(flowkitDisabled.id);
  const disabledStart = await call(`/api/projects/${flowkitDisabled.id}/workflows`, 'POST', { title: 'No executor', description: 'x' });
  assert.equal(disabledStart.status, 503);
  const disabledBody = await disabledStart.json();
  assert.equal(disabledBody.code, 'FLOWKIT_UNAVAILABLE');
  assert.equal(disabledBody.error, 'FlowKit executor is unavailable');
  // Ordinary routes still work end to end.
  const disabledCard = await response(call(`/api/projects/${flowkitDisabled.id}/cards`, 'POST', { title: 'Plain card', description: 'hello', confirm_local: true }), 201);
  assert.ok(disabledCard.card_id ?? disabledCard.session_id);
  console.log('PASS 1: integration disabled → workflow route 503 FLOWKIT_UNAVAILABLE while project/card routes work');
  await stopDeepkode();

  // ---------- disposable PostgreSQL + BEAM + enabled Deepkode -------------------
  pg = await startPostgres();
  schema = `flowkit_it_${randomUUID().slice(0, 8)}`;
  await startBeam();
  await startDeepkode({
    DEEPKODE_FLOWKIT_SOCKET: serviceSocket,
    DEEPKODE_FLOWKIT_ACTIVITY_SOCKET: activitySocket,
    DEEPKODE_FLOWKIT_ACTIVITY_TOKEN: activityToken,
  });
  await login();
  const project = await response(call('/api/projects', 'POST', { name: 'FlowKit IT', path: projectA }), 201);

  // ---------- scenario 2: local mode requires confirm_local --------------------
  const beforeScenario2 = requests.length;
  const unconfirmed = await call(`/api/projects/${project.id}/workflows`, 'POST', { title: 'Unconfirmed', description: 'no confirm' });
  assert.equal(unconfirmed.status, 409);
  assert.equal((await unconfirmed.json()).code, 'LOCAL_CONFIRMATION_REQUIRED');
  assert.equal(existsSync(join(projectA, 'flowkit-t1.txt')), false);
  assert.equal(requests.length, beforeScenario2, 'no model activity may start without confirmation');
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".runs`), '0', 'no FlowKit run may exist');
  console.log('PASS 2: enabled local mode without confirm_local → 409 and no FlowKit run starts');

  // ---------- scenario 3: full orchestration run -------------------------------
  requests.length = 0;
  const started = await response(
    call(`/api/projects/${project.id}/workflows`, 'POST', {
      title: 'Fix the fixture', description: 'triage → assess → plan → execute', confirm_local: true,
    }),
    202,
  );
  assert.ok(started.run_id.startsWith('wf-'));
  assert.ok(started.card_id);
  const cardDetail = await response(call(`/api/cards/${started.card_id}`), 200);
  assert.equal(cardDetail.workflow.run_id, started.run_id);

  const finalDetail = await waitWorkflow(
    started.run_id,
    (d) => d.status === 'Completed' && d.stage === 'done',
    60_000,
    'the run to complete',
  );
  // One revise round is bounded and reaches proceed (stage entries number
  // epochs from 1, so the first assessment round is 2 and the revised entry is 3).
  const assessPrompts = requests.filter((r) => r.kind === 'assess_code').map((r) => Number((r.prompt.match(/Assessment round (\d+)/) ?? [])[1]));
  assert.deepEqual(assessPrompts.sort((a, b) => a - b), [2, 3], `assess ran exactly a revise round then proceed: ${JSON.stringify(assessPrompts)}`);
  // Branch tasks executed once each and wrote their fixture files.
  const counts = branchCounts();
  assert.deepEqual(counts, { t1: 2, t2: 2 }, `each branch task session made exactly its two model calls: ${JSON.stringify(counts)}`);
  assert.equal(readFileSync(fileOf('t1'), 'utf8'), FILE_CONTENT('t1'));
  assert.equal(readFileSync(fileOf('t2'), 'utf8'), FILE_CONTENT('t2'));
  assert.equal(readFileSync(join(projectA, 'existing.txt'), 'utf8'), 'unchanged\n');
  // Final detail: stage/status/tasks from the live FlowKit projection.
  assert.equal(finalDetail.card_id, started.card_id);
  assert.ok(finalDetail.tasks.length >= 2, `final tasks present: ${JSON.stringify(finalDetail.tasks)}`);
  for (const task of finalDetail.tasks) assert.equal(task.status, 'completed', JSON.stringify(finalDetail.tasks));
  const taskIds = finalDetail.tasks.map((t) => t.id).sort();
  assert.deepEqual(taskIds, ['t1', 't2']);
  const joinEntries = (finalDetail.workflow?.history ?? []).filter((e) => e.kind === 'BRANCH_JOINED');
  assert.equal(joinEntries.length, 1, 'exactly one join in history');
  console.log('PASS 3: triage → assess (revise once) → plan → branch tasks → synthesize → Completed with card linkage, tasks and fixture files');

  // ---------- scenario 4: BEAM restart after the branch plan is enqueued -------
  requests.length = 0;
  const restarted = await response(
    call(`/api/projects/${project.id}/workflows`, 'POST', {
      title: 'Survive a BEAM restart', description: 'restart proof', confirm_local: true,
    }),
    202,
  );
  await waitWorkflow(
    restarted.run_id,
    (d) => Boolean(d.workflow?.branches) && branchCounts().t2 !== undefined,
    60_000,
    'the branch plan to enqueue and the second branch task to start',
  );
  await stopBeam();
  assert.equal(existsSync(serviceSocket), false, 'the executor socket is gone while the BEAM is down');
  await startBeam(); // same PostgreSQL URL/schema/socket path
  const beamRestartedDetail = await waitWorkflow(
    restarted.run_id,
    (d) => d.status === 'Completed' && d.stage === 'done',
    90_000,
    'the run to complete after the BEAM restart',
  );
  const restartCounts = branchCounts();
  assert.equal(restartCounts.t1, 2, `committed branch task t1 was never re-executed: ${JSON.stringify(restartCounts)}`);
  // t2 was mid-activity (delayed first reply) when the BEAM died: its Deepkode
  // session completed and committed during the outage, and the retry after the
  // restart replayed the recorded operation key instead of a second session.
  assert.equal(restartCounts.t2, 2, `the in-flight branch task resumed via replay, not a second session: ${JSON.stringify(restartCounts)}`);
  assert.equal(readFileSync(fileOf('t1'), 'utf8'), FILE_CONTENT('t1'));
  assert.equal(readFileSync(fileOf('t2'), 'utf8'), FILE_CONTENT('t2'));
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_plans WHERE run_id='${restarted.run_id}'`), '1');
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_joins WHERE run_id='${restarted.run_id}'`), '1');
  assert.equal((beamRestartedDetail.workflow?.history ?? []).filter((e) => e.kind === 'BRANCH_JOINED').length, 1);
  console.log('PASS 4: BEAM restart after plan enqueue → recovered from PostgreSQL, one join, no duplicate activity executions');

  // ---------- scenario 5: Deepkode restart mid-branch ---------------------------
  requests.length = 0;
  const resumed = await response(
    call(`/api/projects/${project.id}/workflows`, 'POST', {
      title: 'Survive a Deepkode restart', description: 'node restart proof', confirm_local: true,
    }),
    202,
  );
  // t2 claimed ⟹ t1's activity committed (claim and complete serialize per work
  // unit): killing Deepkode here proves the committed task never re-runs. A
  // crash-style SIGKILL keeps t2's first (delayed) turn pending, so the retry
  // after the restart re-executes exactly t2.
  await waitFor(() => branchCounts().t2 !== undefined, 60_000, 't2 to be claimed');
  await stopDeepkode(0);
  await startDeepkode({
    DEEPKODE_FLOWKIT_SOCKET: serviceSocket,
    DEEPKODE_FLOWKIT_ACTIVITY_SOCKET: activitySocket,
    DEEPKODE_FLOWKIT_ACTIVITY_TOKEN: activityToken,
  });
  await login();
  const resumedDetail = await waitWorkflow(
    resumed.run_id,
    (d) => d.status === 'Completed' && d.stage === 'done',
    90_000,
    'the run to complete after the Deepkode restart',
  );
  const resumeCounts = branchCounts();
  assert.equal(resumeCounts.t1, 2, `the committed branch task t1 was not re-executed after the restart: ${JSON.stringify(resumeCounts)}`);
  // t2's aborted first attempt sent one prompt; the retried attempt re-ran the
  // same operation key's session once (two more calls) — at-least-once, no more.
  assert.equal(resumeCounts.t2, 3, `t2 resumed exactly once from the durable linkage: ${JSON.stringify(resumeCounts)}`);
  assert.equal(readFileSync(fileOf('t1'), 'utf8'), FILE_CONTENT('t1'));
  assert.equal(readFileSync(fileOf('t2'), 'utf8'), FILE_CONTENT('t2'));
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_joins WHERE run_id='${resumed.run_id}'`), '1');
  console.log('PASS 5: Deepkode restart mid-branch → driver resumed from workflow_runs; committed task not re-executed; no duplicate file writes');

  // ---------- scenario 6: cancel fences late work and aborts the session -------
  requests.length = 0;
  const cancelled = await response(
    call(`/api/projects/${project.id}/workflows`, 'POST', {
      title: 'Cancelled workflow', description: 'cancel proof', confirm_local: true,
    }),
    202,
  );
  await waitFor(() => (branchRequests().length > 0 ? Date.now() : null), 60_000, 'a branch task to start');
  await delay(150); // the branch session is inside its delayed first turn now
  const cancelResponse = await response(call(`/api/workflows/${cancelled.run_id}/cancel`, 'POST', {}), 200);
  assert.deepEqual(cancelResponse, { ok: true });
  const cancelledDetail = await waitWorkflow(
    cancelled.run_id,
    (d) => d.status === 'Cancelled',
    30_000,
    'the run to reach Cancelled',
  );
  // Late work fenced: the run stays Cancelled and no join ever exists for it.
  await delay(1500);
  const stillCancelled = await response(call(`/api/workflows/${cancelled.run_id}`), 200);
  assert.equal(stillCancelled.status, 'Cancelled');
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_joins WHERE run_id='${cancelled.run_id}'`), '0');
  // The mapped live DSH session aborted: its in-flight first turn was cut off
  // mid-response (the agent's request never finished), and no second turn ran.
  await waitFor(() => branchRequests().some((r) => r.aborted), 10_000, 'the in-flight session request to be aborted');
  assert.equal(branchRequests().length, 1, `no session restart after cancel: ${JSON.stringify(branchCounts())}`);
  // The local workspace lease released with the aborted session.
  let leaseFree = false;
  for (let i = 0; i < 60 && !leaseFree; i++) {
    const probe = await call(`/api/projects/${project.id}/cards`, 'POST', { title: 'Lease probe', description: 'after cancel', confirm_local: true });
    if (probe.status === 201) leaseFree = true;
    else assert.equal(probe.status, 409);
    await delay(150);
  }
  assert.ok(leaseFree, 'the local workspace lease released after cancellation');
  console.log('PASS 6: cancel → FlowKit run Cancelled, late work fenced (no join), mapped live session aborted, lease released');

  console.log('ALL SCENARIOS PASSED');
} catch (error) {
  console.error('--- requests ---\n' + JSON.stringify(requests.map((r) => ({ kind: r.kind, taskId: r.taskId, aborted: r.aborted, round: (r.prompt.match(/Assessment round (\d+)/) ?? [])[1] })), null, 1));
  console.error('--- beam tail ---\n' + beamLogs.slice(-3000));
  console.error('--- deepkode tail ---\n' + deepkodeLogs.slice(-3000));
  console.error('--- failing scenario error ---');
  console.error(error);
  throw error;
} finally {
  // Order: Deepkode (stops drivers + bridge), BEAM, then the disposable PG.
  try { await stopDeepkode(); } catch (e) { console.warn(String(e)); }
  try { await stopBeam(); } catch (e) { console.warn(String(e)); }
  stopPostgres();
  console.log('cleanup: postgres stopped');
  if (provider) {
    provider.closeAllConnections?.();
    await new Promise((resolve) => provider.close(resolve));
    provider = null;
  }
  // Wait for the --rm container to disappear, then assert nothing leaked.
  let leftover = null;
  for (let i = 0; i < 40 && pg; i++) {
    const probe = spawnSync('docker', ['ps', '-q', '--filter', `name=${pg.name}`], { encoding: 'utf8' });
    if (!probe.stdout.trim()) { leftover = null; break; }
    leftover = probe.stdout.trim();
    await delay(500);
  }
  if (pg) assert.equal(leftover ?? null, null, `leftover postgres container: ${leftover}`);
  assert.equal(authHash(), originalAuthHash, 'auth bytes untouched across the whole fixture');
  // The harness owns both temp dirs: everything (including the executor and
  // bridge sockets) must be gone once they are removed.
  rmSync(root, { recursive: true, force: true });
  rmSync(socketDir, { recursive: true, force: true });
  assert.equal(existsSync(root), false, 'the temp root is removed');
  assert.equal(existsSync(socketDir), false, 'the socket directory (and any sockets in it) is removed');
}
