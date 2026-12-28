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
// Phase 0 B probe (after the engineering regressions below):
//   - real StartKernel human gate parks as Waiting/phase human;
//   - BEAM restart then Status returns the same run/stage/pinned state;
//   - real wire Signal is buffered applied=false and does not resume;
//   - Cancel terminates the waiting run;
//   - FLOWKIT_PROBE_REQUIRE_UPDATE_INGRESS=1 turns the missing Update
//     ingress into an explicit failing assertion (the known boundary).
//
// Run: cd /home/appadmin/workspace/deepkode-flowkit && \
//   FLOWKIT_ELIXIR_DIR=/home/appadmin/workspace/flowkit-main \
//   mise exec -- node dsh/rc3/integration-flowkit.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writeCredential } from './deepkode-auth.js';
import { createFlowKitClient } from './flowkit-client.mjs';
import * as flowkitMessages from './flowkit-messages.mjs';
import { close as wireClose, connect as wireConnect, unaryCall as wireUnaryCall } from './flowkit-wire.mjs';
import {
  PHASE01_BUDGET_TEMPLATE,
  PHASE01_FACT_FILE,
  PHASE01_TEMPLATE,
  PHASE01_TITLE,
  decideObservation,
  decidePhase01,
  phase01EffectContent,
  phase01EffectPath,
  phase01VariantTitle,
} from './test/flowkit-continuation.mjs';

const base = import.meta.dirname;
const flowkitRoot = process.env.FLOWKIT_ELIXIR_DIR
  ?? '/home/appadmin/workspace/flowkit-main';
const flowkitExecDir = join(flowkitRoot, 'apps/flowkit_exec');
const flowkitScript = 'scripts/deepkode_service.exs';

// ---------- disposable root ----------------------------------------------------

const root = mkdtempSync(join(tmpdir(), 'deepkode-flowkit-it-'));
// Scratch data lives per TMPDIR above; Unix socket paths are capped at ~108
// bytes, so the two integration sockets live in a short, owner-only mkdtemp
// directory of their own.
const socketDir = mkdtempSync(join('/tmp', 'dfkit-'));
const state = join(root, '.state');
const workspaces = join(root, 'workspaces');
const projectA = join(workspaces, 'project-A');
const projectDisabled = join(workspaces, 'disabled-A');
for (const d of [join(root, 'home'), join(state, 'dsh-home'), join(state, 'sessions'), workspaces, projectA, projectDisabled]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}
chmodSync(socketDir, 0o700);
writeFileSync(join(projectA, 'existing.txt'), 'unchanged\n');
const auth = join(state, '.deepkode-auth.json');
const db = join(state, 'deepkode.sqlite');
const sessionsRoot = join(state, 'sessions');
const password = randomBytes(30).toString('hex');
const pgPassword = randomBytes(24).toString('hex');
const secrets = new Set([password, pgPassword]);
const redactSecrets = (text) => {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) out = out.split(secret).join('[REDACTED]');
  }
  return out;
};
await writeCredential(auth, password);
const authHash = () => createHash('sha256').update(readFileSync(auth)).digest('hex');
const originalAuthHash = authHash();

// ---------- mock SSE provider (scripted workflow activities) --------------------

const requests = []; // one entry per LLM call: { model, kind, taskId, prompt, hasToolResult, aborted }
const replies = []; // one entry per completed SSE reply: { at, kind, taskId }
const observationFile = join(projectA, 'phase0b-observation.json');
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
  if (m) return m[1];
  const custom = prompt.match(/Task (effect\d+) \(agent/);
  return custom ? custom[1] : null;
}

function titleOf(prompt) {
  const m = prompt.match(/^Card title: (.*)$/m);
  return m ? m[1].trim() : '';
}

function workspaceOf(prompt) {
  const m = prompt.match(/^Workspace: (.*)$/m);
  return m ? m[1].trim() : '';
}

const readWorkspaceFact = (prompt, name) => {
  const workspace = workspaceOf(prompt);
  if (!workspace) return null;
  try {
    return JSON.parse(readFileSync(join(workspace, name), 'utf8'));
  } catch {
    return null;
  }
};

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
  const title = titleOf(prompt);

  if (kind === 'triage') {
    // Both observation probes derive the route from actual workspace data:
    // the persisted fact file is changed between runs, never a supplied route.
    const decision = title.startsWith(PHASE01_TITLE)
      ? decidePhase01(readWorkspaceFact(prompt, PHASE01_FACT_FILE))
      : decideObservation((() => {
        try { return JSON.parse(readFileSync(observationFile, 'utf8')); } catch { return null; }
      })());
    return emit([frame({ role: 'assistant', content: JSON.stringify({ route: decision.route, summary: decision.summary }) }), frame({}, 'stop')]);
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
    const tasks = title.startsWith(PHASE01_TITLE)
      ? [{ id: 'effect1', agent: 'coder', input: { goal: 'apply the clarified resolution' } }]
      : [
        { id: 't1', agent: 'coder', input: { goal: 'write the flowkit fixture note' } },
        { id: 't2', agent: 'tester', input: { goal: 'verify the flowkit fixture note' } },
      ];
    return emit([frame({ role: 'assistant', content: JSON.stringify({ tasks }) }), frame({}, 'stop')]);
  }
  if (kind === 'branch_task') {
    const taskId = taskIdOf(prompt);
    if (!hasToolResult) {
      await delay(BRANCH_FIRST_REPLY_DELAY_MS);
      const args = title.startsWith(PHASE01_TITLE)
        ? JSON.stringify({
          path: phase01EffectPath(title),
          text: phase01EffectContent(readWorkspaceFact(prompt, PHASE01_FACT_FILE)),
        })
        : JSON.stringify({ path: `flowkit-${taskId}.txt`, text: `flowkit fixture ${taskId}\n` });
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
let probeClient = null;
let rawExecutor = null;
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
secrets.add(activityToken);
let beam;
let beamLogs = '';
let pg = null; // { container, port }
let schema;

function flowkitEnv() {
  const pgUrlPassword = encodeURIComponent(pgPassword);
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    FLOWKIT_POSTGRES_URL: `postgresql://postgres:${pgUrlPassword}@127.0.0.1:${pg.port}/postgres`,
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
  // Create first and capture the exact container ID before anything else can
  // fail, so cleanup can always act on the owned resource identity.
  const container = execFileSync('docker', [
    'create', '--name', name, '-p', '127.0.0.1::5432',
    '-e', 'POSTGRES_PASSWORD',
    '-e', 'POSTGRES_HOST_AUTH_METHOD=scram-sha-256',
    '-e', 'POSTGRES_INITDB_ARGS',
    '--tmpfs', '/var/lib/postgresql/data', 'postgres:16',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      POSTGRES_PASSWORD: pgPassword,
      POSTGRES_INITDB_ARGS: '--auth-host=scram-sha-256 --auth-local=scram-sha-256',
    },
  }).trim();
  assert.ok(container, 'docker create returned a container id');
  pg = { container, port: null, name };
  execFileSync('docker', ['start', container], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const portLine = execFileSync('docker', ['port', container, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0];
  assert.match(portLine, /^127\.0\.0\.1:\d+$/, `postgres port must be bound to loopback only (got ${portLine})`);
  pg.port = Number(portLine.split(':')[1]);
  for (let i = 0; i < 40; i++) {
    const probe = spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { encoding: 'utf8' });
    if (probe.status === 0) {
      assert.equal(pgQuery('SELECT 1'), '1', 'generated postgres credentials work');
      const rejected = spawnSync('docker', [
        'exec', '-e', 'PGPASSWORD', container,
        'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-Atc', 'SELECT 1',
      ], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'wrong-password' } });
      assert.notEqual(rejected.status, 0, 'disposable postgres must reject a wrong password (trust auth disabled)');
      return pg;
    }
    await delay(500);
  }
  throw Error(`disposable postgres did not become ready (container ${container})`);
}

function stopPostgres() {
  if (!pg) return;
  // Prescribed path: graceful in-container fast stop on the captured ID, then
  // remove that exact ID (and any attached volumes) and verify absence in the
  // finally block. A failed cleanup is never treated as absence.
  try {
    execFileSync('docker', ['exec', pg.container, 'su', 'postgres', '-c',
      'pg_ctl -D /var/lib/postgresql/data -m fast stop'], { encoding: 'utf8', timeout: 90_000 });
  } catch {
    try {
      execFileSync('docker', ['stop', '-t', '30', pg.container], { encoding: 'utf8', timeout: 60_000, stdio: 'ignore' });
    } catch { /* docker rm --force below still acts on the captured ID */ }
  }
  execFileSync('docker', ['rm', '--force', '--volumes', pg.container], { encoding: 'utf8', timeout: 60_000 });
}

function pgQuery(sql) {
  // psql password comes from the docker CLI environment, never from argv.
  return execFileSync('docker', [
    'exec', '-e', 'PGPASSWORD', pg.container,
    'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-Atc', sql,
  ], {
    encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: pgPassword },
  }).trim();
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
  let lastDetail = null;
  try {
    return await waitFor(async () => {
      let detail;
      try { detail = await response(call(`/api/workflows/${runId}`), 200); } catch { return null; }
      lastDetail = detail;
      if (predicate(detail)) return detail;
      return null;
    }, timeoutMs, label);
  } catch (error) {
    throw new Error(`${error.message}\nlast workflow detail=${JSON.stringify(lastDetail)?.slice(0, 3000)}`);
  }
}

const fileOf = (taskId) => join(projectA, `flowkit-${taskId}.txt`);
const FILE_CONTENT = (taskId) => `flowkit fixture ${taskId}\n`;

// ---------- Phase 0 B helpers ----------------------------------------------------

const TERMINAL = new Set(['Completed', 'Failed', 'Cancelled', 'Terminated']);
const transitionsOf = (run) => (run?.projections?.kernelState?.events ?? [])
  .filter((event) => event?.t === 'transition');
const readRunSnapshot = (runId) => {
  const raw = pgQuery(`SELECT snapshot::text FROM "${schema}".runs WHERE run_id='${runId}'`);
  return raw ? JSON.parse(raw) : null;
};

async function directWaitTerminal(client, namespace, runId, label) {
  return waitFor(async () => {
    const { run } = await client.status({ namespace, runId });
    return TERMINAL.has(run?.status) ? run : null;
  }, 30_000, label);
}

async function signalOverWire(rawClient, { namespace, runId, eventId, occurrenceId, eventType, correlation, payload }) {
  const { message } = await wireUnaryCall(
    rawClient,
    flowkitMessages.method('Signal'),
    flowkitMessages.SignalRequest,
    { namespace, runId, eventId, occurrenceId, eventType, correlation, payloadJson: JSON.stringify(payload) },
    flowkitMessages.SignalResponse,
    { timeoutMs: 15_000 },
  );
  return JSON.parse(message.runJson);
}

// password for login (kept out of argv)
let runError = null;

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
  // Default mode keeps scenario 4 BEAM-only. The explicit opt-in reproduces
  // the same durable run with an additional host restart after the sidecar
  // outage; it is labelled combined, never as the BEAM-only control.
  const combinedRestart = process.env.FLOWKIT_PROBE_COMBINED_RESTART === '1';
  if (combinedRestart) {
    await stopDeepkode(0);
    await startDeepkode({
      DEEPKODE_FLOWKIT_SOCKET: serviceSocket,
      DEEPKODE_FLOWKIT_ACTIVITY_SOCKET: activitySocket,
      DEEPKODE_FLOWKIT_ACTIVITY_TOKEN: activityToken,
    });
    await login();
  }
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
  console.log(`${combinedRestart ? 'PASS 4 (combined Deepkode restart + BEAM restart fixture)' : 'PASS 4'}: BEAM restart after plan enqueue → recovered from PostgreSQL, one join, no duplicate activity executions`);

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

  // ---------- Phase 0 B: observation route, human park, restart/signal/cancel ----------
  const probeNamespace = `phase0b-${randomUUID().slice(0, 8)}`;
  probeClient = createFlowKitClient({ socketPath: serviceSocket, timeoutMs: 120_000 });
  rawExecutor = wireConnect(serviceSocket);

  const observationDefinition = {
    id: 'phase0b-observation',
    version: 1,
    roles: ['system'],
    initialStage: 'observe',
    initialStatus: 'pending',
    stages: {
      observe: {
        entry: [
          { kind: 'system', ref: 'triage' },
          { kind: 'rule', ref: 'routeTriage' },
        ],
        actions: {
          proceed: { to: 'approved', kind: 'system' },
          reject: { to: 'rejected', kind: 'system' },
        },
      },
      approved: { final: true },
      rejected: { final: true },
    },
  };
  const humanDefinition = {
    id: 'phase0b-human-park',
    version: 1,
    roles: ['system'],
    initialStage: 'awaiting_human',
    initialStatus: 'pending',
    stages: {
      awaiting_human: {
        pendingRole: 'human-approver',
        actions: {
          approve: { to: 'approved', kind: 'human' },
          deny: { to: 'denied', kind: 'human' },
        },
      },
      approved: { final: true },
      denied: { final: true },
    },
  };
  const probeSubject = (title, description) => ({
    projectId: project.id,
    cardId: started.card_id,
    organizationId: project.id,
    workspace: projectA,
    title,
    description,
    localMode: false,
    handlerRegistryVersion: 'deepkode-v1',
    observation: { fixture: 'phase0b-observation.json' },
  });

  // Observation-dependent next action: two DIFFERENT kernel runs (not a
  // same-run resume); the scripted provider computes the route from the
  // actual persisted numbers and changing the fact after a real executor
  // restart changes the kernel's rule action.
  writeFileSync(observationFile, JSON.stringify({ invoiceTotal: 120, observedTotal: 120 }));
  const observationRun1 = `phase0b-observation-${randomUUID()}`;
  await probeClient.startKernel({
    namespace: probeNamespace,
    runId: observationRun1,
    definitionJson: JSON.stringify(observationDefinition),
    inputJson: JSON.stringify(probeSubject('Phase 0 B observation probe', 'route from persisted observation')),
  });
  const observationFinal1 = await directWaitTerminal(probeClient, probeNamespace, observationRun1, 'observation run 1 to complete');
  assert.equal(observationFinal1.status, 'Completed');
  assert.equal(observationFinal1.stage, 'approved', 'observation proceed selected the proceed action');
  const observationTransitions1 = transitionsOf(readRunSnapshot(observationRun1));
  assert.equal(observationTransitions1.length, 1);
  assert.equal(observationTransitions1[0].transition.action, 'proceed');
  assert.equal(observationTransitions1[0].transition.fromStage, 'observe');
  assert.equal(observationTransitions1[0].transition.nextStage, 'approved');

  await stopBeam();
  assert.equal(existsSync(serviceSocket), false, 'executor socket gone before the observation restart');
  await startBeam();
  writeFileSync(observationFile, JSON.stringify({ invoiceTotal: 120, observedTotal: 90 }));
  const observationRun2 = `phase0b-observation-${randomUUID()}`;
  await probeClient.startKernel({
    namespace: probeNamespace,
    runId: observationRun2,
    definitionJson: JSON.stringify(observationDefinition),
    inputJson: JSON.stringify(probeSubject('Phase 0 B observation probe', 'route from changed persisted observation')),
  });
  const observationFinal2 = await directWaitTerminal(probeClient, probeNamespace, observationRun2, 'observation run 2 to complete');
  assert.equal(observationFinal2.status, 'Completed');
  assert.equal(observationFinal2.stage, 'rejected', 'changed observation selected the reject action');
  const observationTransitions2 = transitionsOf(readRunSnapshot(observationRun2));
  assert.equal(observationTransitions2.length, 1);
  assert.equal(observationTransitions2[0].transition.action, 'reject');
  assert.equal(observationTransitions2[0].transition.nextStage, 'rejected');

  // Kernel human park: real StartKernel parks Waiting in phase human, then a
  // BEAM restart returns the same durable run/stage/pinned state.
  const humanRunId = `phase0b-human-${randomUUID()}`;
  const humanSubject = probeSubject('Phase 0 B human park probe', 'park for an explicit human decision');
  const humanStarted = await probeClient.startKernel({
    namespace: probeNamespace,
    runId: humanRunId,
    definitionJson: JSON.stringify(humanDefinition),
    inputJson: JSON.stringify(humanSubject),
  });
  assert.equal(humanStarted.run.pin.run_id, humanRunId);
  assert.equal(humanStarted.run.status, 'Waiting', 'kernel human park is Waiting');
  assert.equal(humanStarted.run.stage, 'awaiting_human');
  assert.equal(humanStarted.run.wait, null, 'a kernel human park is not a durable event wait');
  assert.equal(humanStarted.run.projections.kernelState.phase, 'human');
  assert.equal(humanStarted.run.projections.kernelState.state.pendingRole, 'human-approver');
  const humanRevision = humanStarted.run.revision;
  assert.equal(transitionsOf(readRunSnapshot(humanRunId)).length, 0);

  await stopBeam();
  assert.equal(existsSync(serviceSocket), false, 'executor socket gone while human run is parked');
  await startBeam();
  const humanAfterRestart = await probeClient.status({ namespace: probeNamespace, runId: humanRunId });
  assert.equal(humanAfterRestart.run.pin.run_id, humanRunId);
  assert.equal(humanAfterRestart.run.status, 'Waiting');
  assert.equal(humanAfterRestart.run.stage, 'awaiting_human');
  assert.equal(humanAfterRestart.run.revision, humanRevision, 'a status read does not advance the parked run');
  assert.equal(humanAfterRestart.kernelState.phase, 'human');
  assert.equal(humanAfterRestart.kernelState.state.pendingRole, 'human-approver');
  assert.deepEqual(humanAfterRestart.run.input.observation, humanSubject.observation);

  // Behavior replacement for the old missing-Update assertion: the private
  // Update RPC is present and rejects an explicit non-owner pendingRole with
  // the typed failed-precondition status, leaving the parked run untouched.
  const humanSnapshotBeforeUpdate = JSON.stringify(readRunSnapshot(humanRunId));
  let nonOwnerUpdateError = null;
  try {
    await probeClient.updateKernel({
      namespace: probeNamespace,
      runId: humanRunId,
      operationId: `phase0b-nonowner-${randomUUID()}`,
      expectedRevision: String(humanRevision),
      action: 'approve',
      projectId: project.id,
      cardId: started.card_id,
      authorization: activityToken,
    });
  } catch (error) {
    nonOwnerUpdateError = error;
  }
  assert.ok(nonOwnerUpdateError, 'Update must reject a non-owner pendingRole wait');
  assert.equal(nonOwnerUpdateError.code, 9, `non-owner Update status: ${nonOwnerUpdateError.message}`);
  assert.match(nonOwnerUpdateError.grpcMessage ?? nonOwnerUpdateError.message, /pendingRole|owner/i);
  assert.equal(JSON.stringify(readRunSnapshot(humanRunId)), humanSnapshotBeforeUpdate, 'rejected Update left the run untouched');

  // Real wire Signal: buffered applied=false on a human-parked kernel run and
  // does not resume it; replay is idempotent; a wrong-run Signal is rejected.
  const signalEventId = `phase0b-signal-${randomUUID()}`;
  const signalFields = {
    namespace: probeNamespace,
    runId: humanRunId,
    eventId: signalEventId,
    occurrenceId: 'human:awaiting_human',
    eventType: 'human.reply',
    correlation: humanRunId,
    payload: { decision: 'approve', note: 'phase0b probe' },
  };
  const signalled = await signalOverWire(rawExecutor, signalFields);
  assert.equal(signalled.status, 'Waiting', 'Signal does not resume a human-parked kernel run');
  assert.equal(signalled.stage, 'awaiting_human');
  const snapshotAfterSignal = readRunSnapshot(humanRunId);
  assert.equal(snapshotAfterSignal.status, 'Waiting');
  assert.equal(snapshotAfterSignal.stage, 'awaiting_human');
  assert.equal(snapshotAfterSignal.wait, null);
  assert.equal(transitionsOf(snapshotAfterSignal).length, 0, 'Signal caused no kernel transition');
  assert.equal(snapshotAfterSignal.signal_inbox.length, 1);
  assert.equal(snapshotAfterSignal.signal_inbox[0].event_id, signalEventId);
  assert.equal(snapshotAfterSignal.signal_inbox[0].applied, false);

  const replayedSignal = await signalOverWire(rawExecutor, signalFields);
  assert.equal(replayedSignal.status, 'Waiting');
  assert.equal(replayedSignal.stage, 'awaiting_human');
  const snapshotAfterSignalReplay = readRunSnapshot(humanRunId);
  assert.equal(snapshotAfterSignalReplay.signal_inbox.length, 1, 'replayed Signal did not append a second receipt');
  assert.equal(transitionsOf(snapshotAfterSignalReplay).length, 0);

  let wrongRunSignalError = null;
  try {
    await signalOverWire(rawExecutor, {
      ...signalFields,
      runId: `phase0b-wrong-${randomUUID()}`,
      eventId: `phase0b-wrong-signal-${randomUUID()}`,
    });
  } catch (error) {
    wrongRunSignalError = error;
  }
  assert.ok(wrongRunSignalError, 'wrong-run Signal must be rejected');
  assert.equal(wrongRunSignalError.code, 5, `wrong-run Signal status: ${wrongRunSignalError.message}`);
  const snapshotAfterWrongSignal = readRunSnapshot(humanRunId);
  assert.equal(snapshotAfterWrongSignal.status, 'Waiting');
  assert.equal(snapshotAfterWrongSignal.stage, 'awaiting_human');
  assert.equal(snapshotAfterWrongSignal.signal_inbox.length, 1);

  // Cancel the still-waiting human run; no transition or effect was invented.
  const cancelledHuman = await probeClient.cancel({ namespace: probeNamespace, runId: humanRunId });
  assert.equal(cancelledHuman.run.status, 'Cancelled');
  const humanAfterCancel = await probeClient.status({ namespace: probeNamespace, runId: humanRunId });
  assert.equal(humanAfterCancel.run.status, 'Cancelled');
  assert.equal(humanAfterCancel.run.stage, 'awaiting_human');
  const snapshotCancelled = readRunSnapshot(humanRunId);
  assert.equal(snapshotCancelled.status, 'Cancelled');
  assert.equal(transitionsOf(snapshotCancelled).length, 0);

  console.log(`PASS 7: observation-dependent kernel route derived from actual changed numbers across two different kernel runs (not same-run resume) with persisted fact + BEAM restart: ${observationRun1} -> approved (proceed), ${observationRun2} -> rejected (reject)`);
  console.log(`PASS 8: kernel human park ${humanRunId} stayed Waiting/awaiting_human across BEAM restart; private Update rejected non-owner pendingRole failed-precondition; real wire Signal ${signalEventId} buffered applied=false and did not resume; replay idempotent; wrong-run Signal NOT_FOUND`);
  console.log(`PASS 9: waiting human run ${humanRunId} cancelled -> Cancelled with zero transitions; missing-Update source assertions replaced by live Update behavior`);

  // ---------- R7: authenticated HTTP custom template owner continuation ----------
  const deepkodeFlowkitEnv = {
    DEEPKODE_FLOWKIT_SOCKET: serviceSocket,
    DEEPKODE_FLOWKIT_ACTIVITY_SOCKET: activitySocket,
    DEEPKODE_FLOWKIT_ACTIVITY_TOKEN: activityToken,
  };
  const kernelStateOf = (snapshot) => snapshot?.projections?.kernelState ?? {};
  const triageOutputsOf = (snapshot) => Object.values(kernelStateOf(snapshot).stepResults ?? {})
    .map((entry) => entry?.output?.triage)
    .filter((entry) => entry && typeof entry === 'object');
  const humanTransitionsOf = (snapshot) => transitionsOf(snapshot).filter((event) => event?.origin === 'human');
  const factFile = join(projectA, PHASE01_FACT_FILE);
  const initialFact = { invoiceTotal: 120, observedTotal: 90, clarification: null };
  const changedFact = { invoiceTotal: 120, observedTotal: 120, clarification: 'owner confirmed invoice total' };
  const writeFact = (value) => writeFileSync(factFile, JSON.stringify(value));
  const effectFileOf = (title) => join(projectA, phase01EffectPath(title));

  const savedCustom = await response(
    call('/api/workflow-definition', 'PUT', { definition: PHASE01_TEMPLATE, layout: {} }),
    200,
  );
  assert.equal(savedCustom.id, 'deepkode-engineering');
  assert.equal(savedCustom.is_default, false);
  assert.equal(savedCustom.definition.stages.awaiting_owner.pendingRole, 'owner');
  assert.equal(JSON.stringify(savedCustom).includes(activityToken), false);

  const startCustomRun = async (title, description, fact) => {
    writeFact(fact);
    const effectFile = effectFileOf(title);
    rmSync(effectFile, { force: true });
    const startIndex = requests.length;
    const started = await response(
      call(`/api/projects/${project.id}/workflows`, 'POST', { title, description, confirm_local: true }),
      202,
    );
    const waiting = await waitWorkflow(
      started.run_id,
      (detail) => detail.status === 'Waiting' && detail.stage === 'awaiting_owner' && typeof detail.waitId === 'string',
      60_000,
      `${title} to park on owner wait`,
    );
    const snapshot = readRunSnapshot(started.run_id);
    return { ...started, waiting, snapshot, effectFile, startIndex };
  };

  const main = await startCustomRun(
    PHASE01_TITLE,
    'Clarify the observed invoice mismatch before applying the resolution',
    initialFact,
  );
  assert.ok(main.run_id.startsWith('wf-'));
  assert.equal(main.waiting.run_id, main.run_id);
  assert.equal(main.waiting.card_id, main.card_id);
  assert.equal(main.waiting.project_id, project.id);
  assert.equal(main.waiting.wait_id, main.waiting.waitId);
  assert.match(main.waiting.waitId, /^wait-[0-9a-f]{40}$/);
  assert.equal(JSON.stringify(main.waiting).includes(activityToken), false);
  assert.equal(main.snapshot.status, 'Waiting');
  assert.equal(main.snapshot.stage, 'awaiting_owner');
  assert.equal(kernelStateOf(main.snapshot).phase, 'human');
  assert.equal(kernelStateOf(main.snapshot).state.pendingRole, 'owner');
  assert.equal(main.snapshot.wait, null);
  const mainRevision = main.snapshot.revision;
  const mainWaitId = main.waiting.waitId;
  const initialTransitions = transitionsOf(main.snapshot);
  assert.equal(initialTransitions.length, 1, 'initial observe decision produced one transition');
  assert.equal(initialTransitions[0].origin, 'rule');
  assert.equal(initialTransitions[0].transition.action, 'reject');
  assert.equal(initialTransitions[0].transition.fromStage, 'observe');
  assert.equal(initialTransitions[0].transition.nextStage, 'awaiting_owner');
  const waitingTriage = triageOutputsOf(main.snapshot);
  assert.equal(waitingTriage.length, 1);
  assert.equal(waitingTriage[0].route, 'reject');
  assert.match(waitingTriage[0].summary, /observed=90 invoice=120 clarification=none/);
  assert.equal(requests.length, main.startIndex + 1, 'only the initial observation activity ran before the park');

  // Restart Deepkode while the run is parked on the owner wait.
  await stopDeepkode();
  await startDeepkode(deepkodeFlowkitEnv);
  await login();
  const afterRestart = await waitWorkflow(
    main.run_id,
    (detail) => detail.status === 'Waiting' && detail.stage === 'awaiting_owner',
    30_000,
    'custom owner park after Deepkode restart',
  );
  assert.equal(afterRestart.run_id, main.run_id);
  assert.equal(afterRestart.card_id, main.card_id);
  assert.equal(afterRestart.wait_id, mainWaitId, 'waitId is stable across a host restart');
  assert.equal(afterRestart.workflow.revision, mainRevision, 'status read does not advance the parked run');
  assert.equal(afterRestart.workflow.projections.kernelState.state.pendingRole, 'owner');
  const snapshotAfterRestart = readRunSnapshot(main.run_id);
  assert.equal(snapshotAfterRestart.revision, mainRevision);
  assert.equal(snapshotAfterRestart.status, 'Waiting');
  assert.equal(snapshotAfterRestart.stage, 'awaiting_owner');
  assert.deepEqual(triageOutputsOf(snapshotAfterRestart), waitingTriage, 'same persisted observation before and after host restart');
  assert.deepEqual(transitionsOf(snapshotAfterRestart), initialTransitions);
  assert.equal(snapshotAfterRestart.signal_inbox?.length ?? 0, 0);
  assert.equal(requests.length, main.startIndex + 1, 'no activity re-execution while parked across host restart');

  // Denied replies must fail closed typed before any update receipt or state change.
  const updatePath = `/api/workflows/${main.run_id}/update`;
  const updatePayload = (overrides = {}) => ({
    action: 'clarify',
    operationId: `op-${randomUUID().slice(0, 8)}`,
    expectedRevision: String(mainRevision),
    waitId: mainWaitId,
    confirm_local: true,
    ...overrides,
  });
  const deniedBaseline = JSON.stringify(readRunSnapshot(main.run_id));

  const unauthenticated = await call(updatePath, 'POST', updatePayload({ operationId: 'op-unauth' }), null);
  assert.equal(unauthenticated.status, 401, 'unauthenticated HTTP update is rejected');

  for (const [name, extra] of [
    ['actor', { actor: 'owner' }],
    ['role', { role: 'owner' }],
    ['facts', { facts: { route: 'proceed' } }],
    ['project', { project_id: main.waiting.project_id }],
    ['card', { card_id: main.card_id }],
    ['authorization', { authorization: activityToken }],
  ]) {
    const body = await response(call(updatePath, 'POST', { ...updatePayload(), ...extra }), 400);
    assert.equal(body.code, 'FLOWKIT_INVALID_REQUEST', `forged ${name} field is rejected`);
  }

  for (const action of ['complete', 'delete_everything']) {
    const body = await response(call(updatePath, 'POST', updatePayload({ action })), 400);
    assert.equal(body.code, 'FLOWKIT_INVALID_REQUEST', `illegal/system action '${action}' is rejected`);
  }

  const staleRevisionBody = await response(
    call(updatePath, 'POST', updatePayload({ expectedRevision: String(mainRevision + 1) })),
    409,
  );
  assert.equal(staleRevisionBody.code, 'FLOWKIT_UPDATE_STALE');

  const staleWaitIdBody = await response(
    call(updatePath, 'POST', updatePayload({ waitId: 'wait-forged-identity' })),
    409,
  );
  assert.equal(staleWaitIdBody.code, 'FLOWKIT_UPDATE_STALE');

  const missingRunId = `wf-missing-${randomUUID()}`;
  const wrongRunBody = await response(
    call(`/api/workflows/${missingRunId}/update`, 'POST', updatePayload()),
    404,
  );
  assert.equal(wrongRunBody.code, 'FLOWKIT_NOT_FOUND');

  const directUpdateBase = {
    namespace: 'deepkode',
    runId: main.run_id,
    operationId: `op-direct-${randomUUID().slice(0, 8)}`,
    expectedRevision: String(mainRevision),
    action: 'clarify',
    projectId: project.id,
    cardId: main.card_id,
    authorization: activityToken,
  };
  const expectUpdateRejected = async (overrides, code, pattern, label) => {
    let error = null;
    try {
      await probeClient.updateKernel({ ...directUpdateBase, ...overrides, operationId: `op-direct-${randomUUID().slice(0, 8)}` });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, label);
    assert.equal(error.code, code, `${label}: ${error.message}`);
    if (pattern) assert.match(error.grpcMessage ?? error.message, pattern);
  };
  await expectUpdateRejected({ projectId: 'other-project' }, 7, /project_id|subject|scope/i, 'wrong project scope');
  await expectUpdateRejected({ cardId: 'other-card' }, 7, /card_id|subject|scope/i, 'wrong card scope');
  await expectUpdateRejected({ authorization: 'wrong-private-token' }, 16, /auth|token/i, 'wrong private token');
  await expectUpdateRejected({ authorization: 'wrong-private-token', runId: `wf-hidden-${randomUUID()}` }, 16, /auth|token/i, 'wrong token hides unknown run');
  await expectUpdateRejected({ runId: `wf-unknown-${randomUUID()}` }, 5, /not[_ ]found|run/i, 'correct token wrong run');

  assert.equal(JSON.stringify(readRunSnapshot(main.run_id)), deniedBaseline, 'all denied attempts left the parked snapshot byte-identical');
  assert.equal(
    pgQuery(`SELECT count(*) FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${main.run_id}' AND operation_id LIKE 'kernel-human-update:%'`),
    '0',
    'denied attempts created no update receipt',
  );
  assert.equal(requests.length, main.startIndex + 1, 'denied attempts executed no provider activity');
  console.log(`PASS 10: authenticated HTTP custom template owner park ${main.run_id} survived Deepkode restart at revision ${mainRevision}; same observation/waitId; unauth, forged scope, illegal action, stale, wrong-run and wrong-scope attempts rejected with zero receipts`);

  // Clarified choice: /update with changed fresh workspace fact drives a distinct decision.
  writeFact(changedFact);
  const updateOperationId = `op-clarify-${randomUUID().slice(0, 8)}`;
  const updateResponseBody = await response(
    call(updatePath, 'POST', {
      action: 'clarify',
      operationId: updateOperationId,
      expectedRevision: String(mainRevision),
      waitId: mainWaitId,
      confirm_local: true,
    }),
    200,
  );
  assert.equal(updateResponseBody.ok, true);
  assert.equal(updateResponseBody.run_id, main.run_id);
  assert.equal(updateResponseBody.card_id, main.card_id);
  assert.equal(updateResponseBody.project_id, project.id);
  assert.equal(updateResponseBody.stage, 'execute', 'clarified reply advanced to the execute stage');
  assert.notEqual(updateResponseBody.status, 'Waiting');
  assert.equal(JSON.stringify(updateResponseBody).includes(activityToken), false);

  const mainFinalDetail = await waitWorkflow(
    main.run_id,
    (detail) => detail.status === 'Completed' && detail.stage === 'done',
    90_000,
    'custom owner continuation run to complete',
  );
  assert.equal(mainFinalDetail.card_id, main.card_id);
  const finalSnapshot = readRunSnapshot(main.run_id);
  assert.equal(finalSnapshot.status, 'Completed');
  assert.equal(finalSnapshot.stage, 'done');
  assert.equal(JSON.stringify(finalSnapshot).includes(activityToken), false);
  assert.equal(JSON.stringify(mainFinalDetail).includes(activityToken), false);

  const finalTransitions = transitionsOf(finalSnapshot);
  assert.deepEqual(
    finalTransitions.map((event) => [
      event.transition.action,
      event.transition.fromStage,
      event.transition.nextStage,
      event.origin,
      event.command?.actorId,
    ]),
    [
      ['reject', 'observe', 'awaiting_owner', 'rule', 'system'],
      ['clarify', 'awaiting_owner', 'observe', 'human', 'owner'],
      ['proceed', 'observe', 'execute', 'rule', 'system'],
      ['complete', 'execute', 'done', 'rule', 'system'],
    ],
    'exact transition sequence for observe -> owner wait -> fresh observe -> final',
  );
  const humanTransitions = humanTransitionsOf(finalSnapshot);
  assert.equal(humanTransitions.length, 1);
  assert.equal(humanTransitions[0].operationId, updateOperationId);
  assert.deepEqual(humanTransitions[0].command, { action: 'clarify', actorId: 'owner' });
  assert.equal(humanTransitions[0].transition.fromStage, 'awaiting_owner');
  assert.equal(humanTransitions[0].transition.nextStage, 'observe');

  const finalTriage = triageOutputsOf(finalSnapshot);
  assert.equal(finalTriage.length, 2, 'two observations on the same run');
  assert.deepEqual(finalTriage.map((entry) => entry.route), ['reject', 'proceed']);
  assert.match(finalTriage[0].summary, /observed=90 invoice=120 clarification=none/);
  assert.match(finalTriage[1].summary, /observed=120 invoice=120 clarification=owner confirmed invoice total/);

  const mainRequests = requests.slice(main.startIndex);
  const countKind = (kind) => mainRequests.filter((entry) => entry.kind === kind).length;
  assert.equal(mainRequests.length, 6, `custom run made exactly six provider calls: ${JSON.stringify(mainRequests.map((entry) => entry.kind))}`);
  assert.equal(countKind('triage'), 2);
  assert.equal(countKind('plan'), 1);
  assert.equal(countKind('branch_task'), 2, 'one effect1 task made its two model calls');
  assert.equal(countKind('synthesize'), 1);
  assert.equal(mainRequests.filter((entry) => entry.kind === 'branch_task').every((entry) => entry.taskId === 'effect1'), true);

  const receiptRows = pgQuery(
    `SELECT json_build_object('operation_id', operation_id, 'fingerprint', fingerprint, 'result', result, 'snapshot', snapshot)::text FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${main.run_id}' AND operation_id='kernel-human-update:${updateOperationId}'`,
  );
  assert.ok(receiptRows, 'exact human Update receipt row persisted');
  const receipt = JSON.parse(receiptRows);
  assert.equal(receipt.operation_id, `kernel-human-update:${updateOperationId}`);
  assert.match(JSON.stringify(receipt.result), /accepted/);
  assert.equal(JSON.stringify(receipt).includes(activityToken), false, 'receipt never contains the private token');
  assert.equal(
    pgQuery(`SELECT count(*) FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${main.run_id}' AND operation_id LIKE 'kernel-human-update:%'`),
    '1',
    'exactly one human update receipt for the run',
  );
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_plans WHERE run_id='${main.run_id}'`), '1');
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_tasks WHERE run_id='${main.run_id}'`), '1');
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_joins WHERE run_id='${main.run_id}'`), '1');
  const mainEffect = readFileSync(main.effectFile, 'utf8');
  assert.equal(mainEffect, phase01EffectContent(changedFact), 'single effect reflects the changed observed fact');

  // Replay of the exact operation returns the current terminal snapshot without re-executing.
  const beforeReplay = readRunSnapshot(main.run_id);
  const replayedUpdate = await response(
    call(updatePath, 'POST', {
      action: 'clarify',
      operationId: updateOperationId,
      expectedRevision: String(mainRevision),
      waitId: mainWaitId,
      confirm_local: true,
    }),
    200,
  );
  assert.equal(replayedUpdate.ok, true);
  assert.equal(replayedUpdate.status, 'Completed', 'replay returns the current snapshot, not the old outcome');
  assert.equal(replayedUpdate.stage, 'done');
  assert.deepEqual(readRunSnapshot(main.run_id), beforeReplay, 'replay did not mutate the persisted run');
  assert.equal(transitionsOf(readRunSnapshot(main.run_id)).length, 4);
  assert.equal(requests.length, main.startIndex + 6, 'replay re-executed no provider activity');
  assert.equal(
    pgQuery(`SELECT count(*) FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${main.run_id}' AND operation_id LIKE 'kernel-human-update:%'`),
    '1',
  );
  assert.equal(readFileSync(main.effectFile, 'utf8'), mainEffect, 'replay did not duplicate the effect');

  // Conflicting content (same operation id, different action) and stale revision reject typed.
  const conflictResponse = await call(updatePath, 'POST', {
    action: 'abort',
    operationId: updateOperationId,
    expectedRevision: String(mainRevision),
    waitId: mainWaitId,
    confirm_local: true,
  });
  const conflictBody = await conflictResponse.json();
  assert.equal(conflictResponse.status, 409, `conflicting operation is rejected: ${JSON.stringify(conflictBody)}`);
  assert.equal(conflictBody.code, 'FLOWKIT_UPDATE_CONFLICT');
  assert.match(conflictBody.error ?? '', /duplicate|conflict/i, `conflicting operation identifies duplicate content: ${JSON.stringify(conflictBody)}`);

  const staleAfterFinalBody = await response(
    call(updatePath, 'POST', {
      action: 'clarify',
      operationId: `op-stale-${randomUUID().slice(0, 8)}`,
      expectedRevision: String(mainRevision),
      waitId: mainWaitId,
      confirm_local: true,
    }),
    409,
  );
  assert.equal(staleAfterFinalBody.code, 'FLOWKIT_UPDATE_STALE');
  assert.deepEqual(readRunSnapshot(main.run_id), beforeReplay, 'conflict and stale rejection left the terminal snapshot untouched');
  assert.equal(requests.length, main.startIndex + 6);
  assert.equal(readFileSync(main.effectFile, 'utf8'), mainEffect);

  console.log(`PASS 11: /update clarify ${updateOperationId} + changed observed fact -> transitions ${finalTransitions.map((event) => event.transition.action).join(' > ')}; one effect ${main.effectFile}; exact receipt persisted; replay returned current Completed snapshot; conflicting content ${conflictBody.code} and stale revision rejected without duplicate effect`);

  // ---------- R7: racing replies, cancellation and bounded budget stop ----------
  const race = await startCustomRun(
    phase01VariantTitle('race'),
    'Race two distinct owner replies from the same wait identity',
    initialFact,
  );
  assert.equal(race.snapshot.status, 'Waiting');
  assert.equal(race.snapshot.stage, 'awaiting_owner');
  const raceRevision = race.snapshot.revision;
  const raceWaitId = race.waiting.waitId;
  const raceBeforeWrongRun = JSON.stringify(readRunSnapshot(race.run_id));

  // A waitId issued for the main run cannot reply to another waiting run.
  const knownWrongRunBody = await response(
    call(`/api/workflows/${race.run_id}/update`, 'POST', {
      action: 'clarify',
      operationId: `op-wrong-run-${randomUUID().slice(0, 8)}`,
      expectedRevision: String(mainRevision),
      waitId: mainWaitId,
      confirm_local: true,
    }),
    409,
  );
  assert.equal(knownWrongRunBody.code, 'FLOWKIT_UPDATE_STALE');
  assert.equal(JSON.stringify(readRunSnapshot(race.run_id)), raceBeforeWrongRun, 'cross-run waitId rejection left the race run untouched');

  writeFact(changedFact);
  const raceAttempts = [
    { action: 'clarify', operationId: `op-race-clarify-${randomUUID().slice(0, 8)}` },
    { action: 'abort', operationId: `op-race-abort-${randomUUID().slice(0, 8)}` },
  ];
  const raceResponses = await Promise.all(raceAttempts.map((attempt) =>
    call(`/api/workflows/${race.run_id}/update`, 'POST', {
      action: attempt.action,
      operationId: attempt.operationId,
      expectedRevision: String(raceRevision),
      waitId: raceWaitId,
      confirm_local: true,
    })));
  const raceResults = await Promise.all(raceResponses.map(async (res) => ({
    status: res.status,
    body: await res.json(),
  })));
  const raceWinners = raceResults.filter((entry) => entry.status === 200);
  const raceLosers = raceResults.filter((entry) => entry.status === 409);
  assert.equal(raceWinners.length, 1, `exactly one racing reply wins: ${JSON.stringify(raceResults)}`);
  assert.equal(raceLosers.length, 1, `exactly one racing reply loses typed: ${JSON.stringify(raceResults)}`);
  assert.match(raceLosers[0].body.code ?? '', /^FLOWKIT_UPDATE_/);

  await waitWorkflow(race.run_id, (detail) => TERMINAL.has(detail.status), 60_000, 'racing reply run terminal');
  const raceSnapshot = readRunSnapshot(race.run_id);
  assert.equal(raceSnapshot.status, 'Completed');
  const raceHuman = humanTransitionsOf(raceSnapshot);
  assert.equal(raceHuman.length, 1, 'racing replies persisted exactly one human transition');
  const winningAttempt = raceAttempts.find((attempt) => attempt.operationId === raceHuman[0].operationId);
  assert.ok(winningAttempt, 'persisted human transition names the winning operation');
  assert.equal(raceHuman[0].command.action, winningAttempt.action);
  assert.equal(raceHuman[0].command.actorId, 'owner');
  assert.equal(raceSnapshot.stage, winningAttempt.action === 'abort' ? 'failed' : 'done');
  assert.equal(
    pgQuery(`SELECT count(*) FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${race.run_id}' AND operation_id LIKE 'kernel-human-update:%'`),
    '1',
    'racing replies persisted exactly one update receipt',
  );
  const raceReceiptJson = pgQuery(
    `SELECT json_build_object('operation_id', operation_id, 'result', result)::text FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${race.run_id}' AND operation_id='kernel-human-update:${winningAttempt.operationId}'`,
  );
  assert.ok(raceReceiptJson, 'winning racing receipt matches the persisted transition');
  assert.match(JSON.stringify(JSON.parse(raceReceiptJson).result), /accepted/);
  if (winningAttempt.action === 'clarify') {
    assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_plans WHERE run_id='${race.run_id}'`), '1');
    assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_tasks WHERE run_id='${race.run_id}'`), '1');
    assert.equal(readFileSync(race.effectFile, 'utf8'), phase01EffectContent(changedFact));
  } else {
    assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_plans WHERE run_id='${race.run_id}'`), '0');
    assert.equal(existsSync(race.effectFile), false, 'abort winner produced no effect');
  }
  console.log(`PASS 12: racing replies on ${race.run_id} -> one ${winningAttempt.action} winner, one typed ${raceLosers[0].body.code} loser, one transition/receipt, bound wrong-run waitId ${knownWrongRunBody.code}`);

  // Cancel while parked: no human transition, no effect, late reply rejected.
  const cancelledRun = await startCustomRun(
    phase01VariantTitle('cancel'),
    'Cancel the owner wait before any reply',
    initialFact,
  );
  assert.equal(cancelledRun.snapshot.status, 'Waiting');
  assert.equal(cancelledRun.snapshot.stage, 'awaiting_owner');
  const cancelResponseBody = await response(
    call(`/api/workflows/${cancelledRun.run_id}/cancel`, 'POST', {}),
    200,
  );
  assert.deepEqual(cancelResponseBody, { ok: true });
  const cancelledCustomDetail = await waitWorkflow(
    cancelledRun.run_id,
    (detail) => detail.status === 'Cancelled',
    30_000,
    'custom waiting owner run to cancel',
  );
  assert.equal(cancelledCustomDetail.stage, 'awaiting_owner');
  assert.equal(cancelledCustomDetail.waitId, undefined, 'cancelled run exposes no wait identity');
  const cancelledCustomSnapshot = readRunSnapshot(cancelledRun.run_id);
  assert.equal(cancelledCustomSnapshot.status, 'Cancelled');
  assert.equal(cancelledCustomSnapshot.stage, 'awaiting_owner');
  assert.equal(transitionsOf(cancelledCustomSnapshot).length, 1);
  assert.equal(humanTransitionsOf(cancelledCustomSnapshot).length, 0);
  assert.equal(existsSync(cancelledRun.effectFile), false);
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_plans WHERE run_id='${cancelledRun.run_id}'`), '0');
  assert.equal(
    pgQuery(`SELECT count(*) FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${cancelledRun.run_id}' AND operation_id LIKE 'kernel-human-update:%'`),
    '0',
  );
  const cancelledBaseline = JSON.stringify(cancelledCustomSnapshot);
  const lateCancelReply = await call(`/api/workflows/${cancelledRun.run_id}/update`, 'POST', {
    action: 'clarify',
    operationId: `op-after-cancel-${randomUUID().slice(0, 8)}`,
    expectedRevision: String(cancelledRun.snapshot.revision),
    waitId: cancelledRun.waiting.waitId,
    confirm_local: true,
  });
  const lateCancelBody = await lateCancelReply.json();
  assert.equal(lateCancelReply.status, 409, `late reply after cancel is rejected: ${JSON.stringify(lateCancelBody)}`);
  assert.match(lateCancelBody.code ?? '', /^FLOWKIT_UPDATE_/);
  assert.equal(JSON.stringify(readRunSnapshot(cancelledRun.run_id)), cancelledBaseline, 'late reply after cancel left Cancelled untouched');

  // Cancellation racing a clarified reply: persisted outcome stays consistent.
  const cancelRace = await startCustomRun(
    phase01VariantTitle('cancelrace'),
    'Race cancellation against the owner clarification reply',
    initialFact,
  );
  const cancelRaceRevision = cancelRace.snapshot.revision;
  const cancelRaceWaitId = cancelRace.waiting.waitId;
  writeFact(changedFact);
  const cancelRaceOp = `op-cancelrace-${randomUUID().slice(0, 8)}`;
  const [cancelRaceUpdateRes, cancelRaceCancelRes] = await Promise.all([
    call(`/api/workflows/${cancelRace.run_id}/update`, 'POST', {
      action: 'clarify',
      operationId: cancelRaceOp,
      expectedRevision: String(cancelRaceRevision),
      waitId: cancelRaceWaitId,
      confirm_local: true,
    }),
    call(`/api/workflows/${cancelRace.run_id}/cancel`, 'POST', {}),
  ]);
  const [cancelRaceUpdateBody, cancelRaceCancelBody] = await Promise.all([
    cancelRaceUpdateRes.json(),
    cancelRaceCancelRes.json(),
  ]);
  assert.equal(cancelRaceCancelRes.status, 200);
  assert.deepEqual(cancelRaceCancelBody, { ok: true });
  assert.ok([200, 409].includes(cancelRaceUpdateRes.status), `cancel race update status: ${cancelRaceUpdateRes.status} ${JSON.stringify(cancelRaceUpdateBody)}`);
  if (cancelRaceUpdateRes.status === 409) assert.match(cancelRaceUpdateBody.code ?? '', /^FLOWKIT_UPDATE_/);
  await waitWorkflow(cancelRace.run_id, (detail) => TERMINAL.has(detail.status), 60_000, 'cancel race terminal');
  await delay(500);
  const cancelRaceSnapshot = readRunSnapshot(cancelRace.run_id);
  assert.ok(['Completed', 'Cancelled'].includes(cancelRaceSnapshot.status), `cancel race terminal status: ${cancelRaceSnapshot.status}`);
  const cancelRaceHuman = humanTransitionsOf(cancelRaceSnapshot);
  assert.ok(cancelRaceHuman.length <= 1, 'cancel race persisted at most one human transition');
  const cancelRaceReceipts = Number(pgQuery(
    `SELECT count(*) FROM "${schema}".operations WHERE namespace='deepkode' AND run_id='${cancelRace.run_id}' AND operation_id LIKE 'kernel-human-update:%'`,
  ));
  assert.equal(cancelRaceReceipts, cancelRaceHuman.length, 'cancel race receipts match accepted transitions');
  if (cancelRaceUpdateRes.status === 409) {
    assert.equal(cancelRaceHuman.length, 0);
    assert.equal(cancelRaceSnapshot.status, 'Cancelled');
    assert.equal(existsSync(cancelRace.effectFile), false);
  } else {
    assert.equal(cancelRaceHuman.length, 1);
    assert.equal(cancelRaceHuman[0].operationId, cancelRaceOp);
    assert.equal(cancelRaceHuman[0].command.action, 'clarify');
    if (cancelRaceSnapshot.status === 'Completed') {
      assert.equal(cancelRaceSnapshot.stage, 'done');
      assert.equal(readFileSync(cancelRace.effectFile, 'utf8'), phase01EffectContent(changedFact));
    }
  }
  assert.ok(Number(pgQuery(`SELECT count(*) FROM "${schema}".branch_plans WHERE run_id='${cancelRace.run_id}'`)) <= 1);
  assert.ok(Number(pgQuery(`SELECT count(*) FROM "${schema}".branch_tasks WHERE run_id='${cancelRace.run_id}'`)) <= 1);
  assert.ok(Number(pgQuery(`SELECT count(*) FROM "${schema}".branch_joins WHERE run_id='${cancelRace.run_id}'`)) <= 1);
  console.log(`PASS 13: cancel while owner-parked -> Cancelled/awaiting_owner, zero transitions/effect, late reply ${lateCancelBody.code}; cancel-vs-reply race settled ${cancelRaceSnapshot.status} with ${cancelRaceHuman.length} human transition and ${cancelRaceReceipts} receipt`);

  // Explicit bounded budget stop: the interpreter parks the self-loop at its
  // automatic-transition budget with a terminal Failed reason and no effects.
  const savedBudget = await response(
    call('/api/workflow-definition', 'PUT', { definition: PHASE01_BUDGET_TEMPLATE, layout: {} }),
    200,
  );
  assert.equal(savedBudget.id, 'deepkode-engineering');
  assert.equal(savedBudget.definition.stages.budget.entry[0].ref, 'allTasksCompleted');
  const budgetStartIndex = requests.length;
  const budgetStarted = await response(
    call(`/api/projects/${project.id}/workflows`, 'POST', {
      title: 'Phase 0.1 bounded budget stop',
      description: 'Exhaust the automatic transition budget without looping unbounded',
      confirm_local: true,
    }),
    202,
  );
  const budgetDetail = await waitWorkflow(
    budgetStarted.run_id,
    (detail) => detail.status === 'Failed',
    30_000,
    'bounded budget stop to fail closed',
  );
  assert.equal(budgetDetail.stage, 'budget');
  const budgetSnapshot = readRunSnapshot(budgetStarted.run_id);
  assert.equal(budgetSnapshot.status, 'Failed');
  assert.equal(budgetSnapshot.stage, 'budget');
  const budgetState = kernelStateOf(budgetSnapshot);
  assert.equal(budgetState.maxAutomatic, 32);
  assert.equal(budgetState.automaticTransitions, 32);
  const budgetFailures = (budgetSnapshot.history ?? []).filter((entry) => entry?.kind === 'kernel_failed');
  assert.equal(budgetFailures.length, 1);
  assert.equal(budgetFailures[0].data?.message, 'Automatic transition limit exceeded.');
  const budgetTransitions = transitionsOf(budgetSnapshot);
  assert.ok(budgetTransitions.length > 0 && budgetTransitions.length <= 32, `bounded transition count: ${budgetTransitions.length}`);
  assert.ok(budgetTransitions.every((event) => event.transition.action === 'fail' && event.transition.nextStage === 'budget'));
  assert.equal(requests.length, budgetStartIndex, 'bounded budget stop executed no provider activity');
  assert.equal(pgQuery(`SELECT count(*) FROM "${schema}".branch_plans WHERE run_id='${budgetStarted.run_id}'`), '0');
  console.log(`PASS 14: bounded budget stop ${budgetStarted.run_id} -> Failed/budget after ${budgetTransitions.length} transitions at maxAutomatic=${budgetState.maxAutomatic} with explicit reason '${budgetFailures[0].data.message}' and no effect`);

  console.log('ALL SCENARIOS PASSED');
} catch (error) {
  console.error('--- requests ---\n' + redactSecrets(JSON.stringify(requests.map((r) => ({ kind: r.kind, taskId: r.taskId, aborted: r.aborted, round: (r.prompt.match(/Assessment round (\d+)/) ?? [])[1] })), null, 1)));
  console.error('--- beam tail ---\n' + redactSecrets(beamLogs.slice(-3000)));
  console.error('--- deepkode tail ---\n' + redactSecrets(deepkodeLogs.slice(-3000)));
  console.error('--- failing scenario error ---');
  console.error(redactSecrets(error?.stack ?? String(error)));
  runError = error;
}

const cleanupErrors = [];
const noteCleanupError = (label, error) => {
  cleanupErrors.push(`${label}: ${redactSecrets(error?.message ?? error)}`);
};

try { probeClient?.close?.(); } catch (error) { noteCleanupError('probe client close', error); }
try { if (rawExecutor) wireClose(rawExecutor); } catch (error) { noteCleanupError('raw executor close', error); }

// Order: Deepkode (stops drivers + bridge), BEAM, then the disposable PG.
try { await stopDeepkode(); } catch (error) { noteCleanupError('stop deepkode', error); }
try { await stopBeam(); } catch (error) { noteCleanupError('stop beam', error); }
if (pg) {
  try {
    stopPostgres();
    console.log(`cleanup: postgres stopped (container ${pg.container.slice(0, 12)}...)`);
  } catch (error) {
    noteCleanupError('stop postgres', error);
  }
}
if (provider) {
  try {
    provider.closeAllConnections?.();
    await new Promise((resolve) => provider.close(resolve));
    provider = null;
  } catch (error) {
    noteCleanupError('close provider', error);
  }
}

// Verify absence by the captured container ID (never by image tag or assumed
// name); a failed Docker lookup is never treated as evidence of absence.
if (pg) {
  try {
    const listed = execFileSync('docker', ['ps', '-a', '--no-trunc', '--format', '{{.ID}}'], { encoding: 'utf8' });
    const ids = listed.split('\n').map((line) => line.trim()).filter(Boolean);
    assert.equal(ids.includes(pg.container), false, `leftover postgres container: ${pg.container}`);
    console.log(`cleanup: postgres container ${pg.container.slice(0, 12)}... verified absent`);
  } catch (error) {
    noteCleanupError('postgres absence verification', error);
  }
}

try {
  assert.equal(authHash(), originalAuthHash, 'auth bytes untouched across the whole fixture');
  // The harness owns both temp dirs: everything (including the executor and
  // bridge sockets) must be gone once they are removed.
  rmSync(root, { recursive: true, force: true });
  rmSync(socketDir, { recursive: true, force: true });
  assert.equal(existsSync(root), false, 'the temp root is removed');
  assert.equal(existsSync(socketDir), false, 'the socket directory (and any sockets in it) is removed');
} catch (error) {
  noteCleanupError('fixture cleanup assertions', error);
}

if (cleanupErrors.length > 0) {
  console.error('--- cleanup failures ---');
  for (const message of cleanupErrors) console.error(message);
}
if (runError) throw runError;
if (cleanupErrors.length > 0) throw new Error(`cleanup failed: ${cleanupErrors.join('; ')}`);
