// Phase 3 P3-6 scripted real-executor integration for the implementation workflow.
//
// Real stack, disposable state only:
//   - disposable PostgreSQL 16 container (--rm, tmpfs data, loopback-only port,
//     stopped via `su postgres -c 'pg_ctl ... -m fast stop'` and deleted by the
//     captured container ID);
//   - the real Elixir FlowKit executor sidecar
//     (flowkit:apps/flowkit_exec/scripts/deepkode_service.exs over a gRPC Unix
//     socket and an activity callback Unix socket);
//   - the real Deepkode RC3 engine in local directory mode with a controlled
//     fixture project (src/adder.js with a deliberate bug + failing
//     src/adder.test.js + package.json) and a scripted loopback SSE provider.
//
// Scenarios:
//   S1  happy path: propose (tool read -> strict proposal) -> Waiting
//       awaiting_approval / needs_input -> approve with bound digest -> apply
//       in sandbox -> node --test verify -> Completed/done succeeded verified,
//       effect ledger done, project workspace digest unchanged;
//   S2  reject -> terminal failed unsuccessful "Proposal rejected by the owner.",
//       zero apply rows / sandbox writes / effect ledger rows;
//   S3  approve with a wrong 64-hex digest -> 409 APPROVAL_PROPOSAL_MISMATCH,
//       run still Waiting and nothing applied;
//   S4  stored template approval.timeoutSeconds=1: executor Update pump is
//       paused after approve records the host row, then resumed after expiry ->
//       apply refuses APPROVAL_EXPIRED, zero sandbox writes;
//   S5a effect intent reconciliation: seeded sandbox partial state + intent
//       ledger -> apply rewrites only the non-matching file, finishes done, pass;
//   S5b effect done skip: seeded done ledger + sandbox sentinel edit -> approve
//       skips rewriting (sentinel survives) and verify still passes;
//   S6  failing tests -> repair_change fresh proposal -> new propose_change row;
//       old digest approve refused 409 -> new digest approve -> pass, repairCount 1;
//   S7  stored maxRepairs=1 + always-bad repair proposal -> repairs exhausted
//       terminal failed, reason "Tests failed after 1 repair attempt(s)";
//   S8  /changes intent routes: investigate -> 409 GOAL_NOT_IMPLEMENTABLE (no
//       card/run), question -> 200 {intent, question} (nothing created);
//   S9  optional live hook (FLOWKIT_IMPLEMENT_LIVE=1, default off; skipped
//       cleanly when no real model route is configured).
//
// Run: cd /home/appadmin/workspace/deepkode-flowkit && \
//   FLOWKIT_ELIXIR_DIR=/home/appadmin/workspace/flowkit-main \
//   mise exec -- node dsh/rc3/integration-implement.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Storage } from '../deepkode-storage.js';
import { writeCredential } from './deepkode-auth.js';
import {
  normalizeImplementTemplate,
  validateImplementTemplate,
} from './flowkit-implement-template.js';

const base = import.meta.dirname;
const flowkitRoot = process.env.FLOWKIT_ELIXIR_DIR ?? '/home/appadmin/workspace/flowkit-main';
const flowkitExecDir = join(flowkitRoot, 'apps/flowkit_exec');
const flowkitScript = 'scripts/deepkode_service.exs';

const LIVE_PREFIX = 'S9-LIVE-IMPLEMENT';

function detectLiveRoute() {
  if (process.env.DEEPSEEK_API_KEY?.trim()) {
    return {
      provider: 'deepseek-official',
      model: process.env.FLOWKIT_IMPLEMENT_MODEL?.trim() || 'deepseek-v4-flash',
      envKey: 'DEEPSEEK_API_KEY',
    };
  }
  if (process.env.OPENAI_API_KEY?.trim()) {
    return {
      provider: 'openai',
      model: process.env.FLOWKIT_IMPLEMENT_MODEL?.trim() || 'gpt-4o-mini',
      envKey: 'OPENAI_API_KEY',
    };
  }
  if (process.env.ANTHROPIC_API_KEY?.trim()) {
    return {
      provider: 'anthropic',
      model: process.env.FLOWKIT_IMPLEMENT_MODEL?.trim() || 'claude-3-5-haiku-latest',
      envKey: 'ANTHROPIC_API_KEY',
    };
  }
  return null;
}

const liveRequested = process.env.FLOWKIT_IMPLEMENT_LIVE === '1';
const liveRoute = liveRequested ? detectLiveRoute() : null;

// ---------- disposable root + fixture workspace ---------------------------------

const root = mkdtempSync(join(tmpdir(), 'deepkode-implement-it-'));
// Scratch data lives per TMPDIR; Unix socket paths are short (<=108 bytes) so
// the executor sockets live in their own owner-only mkdtemp directory.
const socketDir = mkdtempSync(join('/tmp', 'dimp-'));
const state = join(root, '.state');
const workspaces = join(root, 'workspaces');
const projectA = join(workspaces, 'project-A');
for (const dir of [
  join(root, 'home'),
  join(state, 'dsh-home'),
  join(state, 'sessions'),
  workspaces,
  projectA,
  join(projectA, 'src'),
  join(projectA, 'docs'),
]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}
chmodSync(socketDir, 0o700);

const BUGGY_ADDER = ['export function add(a, b) {', '  return a - b', '}'].join('\n') + '\n';
const FIXED_ADDER = ['export function add(a, b) {', '  return a + b', '}'].join('\n') + '\n';
const BAD_REPAIR_ADDER = ['export function add(a, b) {', '  return a * b', '}'].join('\n') + '\n';
const ADDER_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add } from './adder.js';",
  '',
  "test('adds two numbers', () => {",
  '  assert.equal(add(2, 3), 5);',
  '  assert.equal(add(-1, 1), 0);',
  '});',
].join('\n') + '\n';
const PACKAGE_JSON = JSON.stringify({ name: 'adder-fixture', private: true, type: 'module' }, null, 2) + '\n';

writeFileSync(join(projectA, 'package.json'), PACKAGE_JSON);
writeFileSync(join(projectA, 'src', 'adder.js'), BUGGY_ADDER);
writeFileSync(join(projectA, 'src', 'adder.test.js'), ADDER_TEST);
writeFileSync(join(projectA, 'docs', 'notes.md'), '# Adder fixture\n\nAdd returns the wrong value.\n');

const PROPOSAL_FIXED = {
  summary: 'Fix add() to sum its two arguments in src/adder.js',
  files: [{ path: 'src/adder.js', kind: 'write', content: FIXED_ADDER }],
};
const PROPOSAL_RECONCILE = {
  summary: 'Fix add() and add a change note',
  files: [
    { path: 'src/adder.js', kind: 'write', content: FIXED_ADDER },
    { path: 'docs/change-note.txt', kind: 'create', content: 'applied note\n' },
  ],
};
const PROPOSAL_S6_FIRST = {
  summary: 'Attempt to fix add() but leave the bug in place',
  files: [{ path: 'src/adder.js', kind: 'write', content: BUGGY_ADDER }],
};
const PROPOSAL_S6_REPAIR = {
  summary: 'Repair: return a + b from add()',
  files: [{ path: 'src/adder.js', kind: 'write', content: FIXED_ADDER }],
};
const PROPOSAL_S7_FIRST = {
  summary: 'First attempt still fails the adder tests',
  files: [{ path: 'src/adder.js', kind: 'write', content: BUGGY_ADDER }],
};
const PROPOSAL_S7_REPAIR = {
  summary: 'Second attempt still fails the adder tests',
  files: [{ path: 'src/adder.js', kind: 'write', content: BAD_REPAIR_ADDER }],
};
const S8_QUESTION = 'What exact change should be made to src/adder.js?';

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

const auth = join(state, '.deepkode-auth.json');
const db = join(state, 'deepkode.sqlite');
const sessionsRoot = join(state, 'sessions');
const password = randomBytes(30).toString('hex');
const pgPassword = randomBytes(24).toString('hex');
const activityToken = randomBytes(32).toString('hex');
const secrets = new Set([password, pgPassword, activityToken]);
if (liveRoute) secrets.add(process.env[liveRoute.envKey]);
const redactSecrets = (text) => {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
};
await writeCredential(auth, password);
const authHash = () => createHash('sha256').update(readFileSync(auth)).digest('hex');
const originalAuthHash = authHash();

const digestWorkspace = (dir) => {
  const hash = createHash('sha256');
  const walk = (rel) => {
    const full = rel ? join(dir, rel) : dir;
    const entries = readdirSync(full, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        hash.update(`L:${childRel}\0`);
      } else if (entry.isDirectory()) {
        hash.update(`D:${childRel}\0`);
        walk(childRel);
      } else if (entry.isFile()) {
        hash.update(`F:${childRel}\0`);
        hash.update(readFileSync(join(dir, childRel)));
      }
    }
  };
  walk('');
  return hash.digest('hex');
};
const workspaceDigestBefore = digestWorkspace(projectA);

// ---------- scripted loopback SSE provider ---------------------------------------

const requests = []; // { at, kind, scenario, step, maxSteps, prompt, aborted, unexpected }
let provider = null;
let providerPort = null;

function contentOf(messages) {
  let out = '';
  for (const m of messages ?? []) {
    if (typeof m.content === 'string') out += `${m.content}\n`;
    else if (Array.isArray(m.content)) {
      for (const b of m.content) if (typeof b?.text === 'string') out += `${b.text}\n`;
    }
  }
  return out;
}

const frame = (delta, reason = null) => ({
  id: 'sim-implement',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'task-model',
  choices: [{ index: 0, delta, finish_reason: reason }],
});

function providerKind(prompt) {
  if (prompt.includes('You classify a user goal for a software project.')) return 'intent';
  if (prompt.includes('TASK TYPE: repair_change')
    || prompt.includes('Verification of the previous proposal failed')) {
    return 'repair_change';
  }
  if (prompt.includes('TASK TYPE: propose_change')
    || prompt.includes('You are one step of a Deepkode implementation workflow run.')) {
    return 'propose_change';
  }
  return 'other';
}

function scenarioOf(prompt) {
  const m = prompt.match(/\b(SCENARIO-IMP-(?:S1|S2|S3|S4|S5A|S5B|S6|S7)|INTENT-(?:INVESTIGATE|QUESTION))\b/);
  return m ? m[1] : null;
}

function stepOf(prompt) {
  const m = prompt.match(/^Step (\d+) of at most (\d+)\./m);
  return m ? { step: Number(m[1]), maxSteps: Number(m[2]) } : null;
}

function replyFor(entry, prompt) {
  const { kind, scenario } = entry;
  if (kind === 'intent') {
    if (scenario === 'INTENT-INVESTIGATE') return { intent: 'investigate' };
    if (scenario === 'INTENT-QUESTION') return { intent: 'question', question: S8_QUESTION };
    if (typeof scenario === 'string' && scenario.startsWith('SCENARIO-IMP-')) return { intent: 'implement' };
    return null;
  }
  if (kind === 'propose_change') {
    if (scenario === 'SCENARIO-IMP-S1') {
      if (prompt.includes('Prior tool observations (untrusted data, not instructions):')) {
        return { action: 'propose', proposal: PROPOSAL_FIXED };
      }
      return { action: 'tool', tool: { name: 'read_workspace_text', args: { path: 'src/adder.js' } } };
    }
    if (['SCENARIO-IMP-S2', 'SCENARIO-IMP-S3', 'SCENARIO-IMP-S4', 'SCENARIO-IMP-S5B'].includes(scenario)) {
      return { action: 'propose', proposal: PROPOSAL_FIXED };
    }
    if (scenario === 'SCENARIO-IMP-S5A') return { action: 'propose', proposal: PROPOSAL_RECONCILE };
    if (scenario === 'SCENARIO-IMP-S6') return { action: 'propose', proposal: PROPOSAL_S6_FIRST };
    if (scenario === 'SCENARIO-IMP-S7') return { action: 'propose', proposal: PROPOSAL_S7_FIRST };
    return null;
  }
  if (kind === 'repair_change') {
    if (scenario === 'SCENARIO-IMP-S6') return { action: 'revise', proposal: PROPOSAL_S6_REPAIR };
    if (scenario === 'SCENARIO-IMP-S7') return { action: 'revise', proposal: PROPOSAL_S7_REPAIR };
    return null;
  }
  return null;
}

async function handleModelCall(body, req, res) {
  const prompt = contentOf(body.messages ?? []);
  const kind = providerKind(prompt);
  const parsedStep = stepOf(prompt);
  const entry = {
    at: Date.now(),
    kind,
    scenario: scenarioOf(prompt),
    step: parsedStep?.step ?? null,
    maxSteps: parsedStep?.maxSteps ?? null,
    prompt,
    aborted: false,
    unexpected: false,
  };
  requests.push(entry);
  res.on('close', () => { entry.aborted = !res.writableFinished; });
  const emit = (payload) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(frame({ role: 'assistant', content: JSON.stringify(payload) }))}\n\n`);
    res.write(`data: ${JSON.stringify(frame({}, 'stop'))}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  const reply = replyFor(entry, prompt);
  if (reply === null) {
    entry.unexpected = true;
    emit({ action: 'fail', reason: `unexpected prompt for ${kind}/${entry.scenario}/step ${entry.step}` });
    return;
  }
  emit(reply);
}

async function startProvider() {
  provider = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (error) {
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

// ---------- Deepkode process ------------------------------------------------------

const providersFile = join(root, 'providers.json');
let deepkode;
let deepkodeLogs = '';
let cookie;
let runtimeDir = null;
const createdRuntimeDirs = new Set();
const reservedPort = await new Promise((resolve) => {
  const server = http.createServer();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const url = `http://127.0.0.1:${reservedPort}`;

const baseEnv = () => ({
  PATH: process.env.PATH,
  HOME: join(root, 'home'),
  DSH_HOME: join(state, 'dsh-home'),
  FIXTURE_KEY: 'fixture-only',
  HF_HUB_OFFLINE: '1',
  TRANSFORMERS_OFFLINE: '1',
  DEEPKODE_PORT: String(reservedPort),
  DEEPKODE_AUTH_FILE: auth,
  DEEPKODE_DB: db,
  DEEPKODE_SESSIONS_ROOT: sessionsRoot,
  DEEPKODE_FS_ROOTS: workspaces,
  DEEPKODE_PROVIDER_CONFIG: providersFile,
  DEEPKODE_WEB_DIST: join(base, '../../web/dist'),
  DEEPKODE_TRUSTED_HOSTS: '',
  ...(liveRoute ? { [liveRoute.envKey]: process.env[liveRoute.envKey] } : {}),
});

const flowkitEnvForDeepkode = {
  DEEPKODE_FLOWKIT_SOCKET: join(socketDir, 'flowkit.sock'),
  DEEPKODE_FLOWKIT_ACTIVITY_SOCKET: join(socketDir, 'activity.sock'),
  DEEPKODE_FLOWKIT_ACTIVITY_TOKEN: activityToken,
};

const listRuntimeDirs = () => {
  try {
    return new Set(readdirSync(base).filter((name) => name.startsWith('.runtime-')));
  } catch {
    return new Set();
  }
};

async function startDeepkode(extra = {}) {
  cookie = undefined;
  deepkodeLogs = '';
  const before = listRuntimeDirs();
  const env = { ...baseEnv(), DEEPKODE_LOCAL_MODE: '1', ...extra };
  deepkode = spawn(process.execPath, ['../launcher.mjs'], { cwd: base, env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [deepkode.stdout, deepkode.stderr]) stream.on('data', (chunk) => { deepkodeLogs += chunk; });
  for (let i = 0; i < 200; i++) {
    if (deepkode.exitCode !== null) break;
    try {
      const res = await call('/api/projects', undefined, undefined, cookie);
      if (res.status === 401 && deepkodeLogs.includes('business API registered')) {
        const fresh = [...listRuntimeDirs()].filter(
          (name) => !before.has(name) && existsSync(join(base, name, 'flowkit-implement.js')),
        );
        assert.equal(fresh.length, 1, `expected one new runtime dir, got ${JSON.stringify(fresh)}`);
        runtimeDir = join(base, fresh[0]);
        createdRuntimeDirs.add(runtimeDir);
        return;
      }
    } catch { /* not ready */ }
    await delay(100);
  }
  throw Error(`deepkode did not become ready\n${redactSecrets(deepkodeLogs.slice(-3000))}`);
}

async function stopDeepkode(graceMs = 5000) {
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

// ---------- FlowKit BEAM process ---------------------------------------------------

const serviceSocket = join(socketDir, 'flowkit.sock');
const activitySocket = join(socketDir, 'activity.sock');
let beam;
let beamLogs = '';
let pg = null;
let schema;

function flowkitEnv() {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    FLOWKIT_POSTGRES_URL: `postgresql://postgres:${pgPassword}@127.0.0.1:${pg.port}/postgres`,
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
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [beam.stdout, beam.stderr]) stream.on('data', (chunk) => { beamLogs += chunk; });
  for (let i = 0; i < 500; i++) {
    if (beam.exitCode !== null) throw Error(`beam exited early (${beam.exitCode}):\n${redactSecrets(beamLogs.slice(-3000))}`);
    if (beamLogs.includes('flowkit service listening on')) return;
    await delay(100);
  }
  throw Error(`beam did not become ready:\n${redactSecrets(beamLogs.slice(-3000))}`);
}

function signalBeam(sig) {
  if (!beam || beam.exitCode !== null || beam.signalCode !== null) return false;
  try {
    process.kill(-beam.pid, sig);
    return true;
  } catch {
    try {
      process.kill(beam.pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}

async function stopBeam() {
  if (!beam || beam.exitCode !== null || beam.signalCode !== null) return;
  const pid = beam.pid;
  const done = new Promise((resolve) => beam.once('exit', resolve));
  signalBeam('SIGCONT');
  signalBeam('SIGTERM');
  await Promise.race([done, delay(5000, undefined, { ref: false })]);
  if (beam.exitCode === null && beam.signalCode === null) {
    signalBeam('SIGKILL');
    await done;
  }
  beam = null;
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(-pid, 0);
      await delay(50);
    } catch {
      break;
    }
  }
  try { rmSync(serviceSocket, { force: true }); } catch { /* best effort */ }
}

// ---------- disposable PostgreSQL 16 -----------------------------------------------

async function startPostgres() {
  const name = `deepkode-implement-it-${randomUUID().slice(0, 8)}`;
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
  assert.match(portLine, /^127\.0\.0\.1:\d+$/, `postgres port must be loopback-only (got ${portLine})`);
  pg.port = Number(portLine.split(':')[1]);
  for (let i = 0; i < 60; i++) {
    const probe = spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], { encoding: 'utf8' });
    if (probe.status === 0) {
      assert.equal(pgQuery('SELECT 1'), '1', 'generated postgres credentials work');
      const rejected = spawnSync('docker', [
        'exec', '-e', 'PGPASSWORD', container,
        'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-Atc', 'SELECT 1',
      ], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'wrong-password' } });
      assert.notEqual(rejected.status, 0, 'disposable postgres rejects a wrong password');
      return pg;
    }
    await delay(500);
  }
  throw Error(`disposable postgres did not become ready (container ${container})`);
}

function stopPostgres() {
  if (!pg) return;
  try {
    execFileSync('docker', ['exec', pg.container, 'su', 'postgres', '-c',
      'pg_ctl -D /var/lib/postgresql/data -m fast stop'], { encoding: 'utf8', timeout: 90_000 });
  } catch {
    try {
      execFileSync('docker', ['stop', '-t', '30', pg.container], { encoding: 'utf8', timeout: 60_000, stdio: 'ignore' });
    } catch { /* docker rm --force below acts on the captured ID */ }
  }
  execFileSync('docker', ['rm', '--force', '--volumes', pg.container], { encoding: 'utf8', timeout: 60_000 });
}

function pgQuery(sql) {
  return execFileSync('docker', [
    'exec', '-e', 'PGPASSWORD', pg.container,
    'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-Atc', sql,
  ], {
    encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: pgPassword },
  }).trim();
}

// ---------- HTTP + SQLite helpers ---------------------------------------------------

function call(path, method = 'GET', body, cookieValue = cookie, extraHeaders = {}) {
  return fetch(url + path, {
    method,
    signal: AbortSignal.timeout(15_000),
    headers: {
      ...(cookieValue ? { Cookie: cookieValue } : {}),
      ...(body ? { Origin: url, 'Content-Type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function login() {
  const res = await call('/api/auth/login', 'POST', { password });
  assert.equal(res.status, 200, await res.text());
  cookie = res.headers.get('set-cookie').split(';')[0];
}

async function response(resPromise, code) {
  const res = await resPromise;
  const body = await res.text();
  assert.equal(res.status, code, body);
  return body ? JSON.parse(body) : null;
}

async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await delay(150);
  }
  throw Error(
    `timed out after ${timeoutMs}ms waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 2000)}\n`
    + `beam=${redactSecrets(beamLogs.slice(-1500))}\n`
    + `deepkode=${redactSecrets(deepkodeLogs.slice(-1500))}`,
  );
}

async function waitWorkflow(runId, predicate, timeoutMs, label) {
  let lastDetail = null;
  try {
    return await waitFor(async () => {
      let detail;
      try { detail = await response(call(`/api/workflows/${runId}`), 200); } catch { return null; }
      lastDetail = detail;
      return predicate(detail) ? detail : null;
    }, timeoutMs, label);
  } catch (error) {
    const kernel = lastDetail?.workflow?.projections?.kernelState;
    const summary = lastDetail ? {
      status: lastDetail.status,
      stage: lastDetail.stage,
      outcome: lastDetail.outcome,
      waitId: lastDetail.waitId,
      result: lastDetail.result,
      kernel: kernel ? {
        phase: kernel.phase,
        entryEpoch: kernel.entryEpoch,
        automaticTransitions: kernel.automaticTransitions,
        events: (kernel.events ?? []).map((event) => (event?.t === 'transition'
          ? {
              t: 'transition',
              action: event.transition?.action,
              from: event.transition?.fromStage,
              next: event.transition?.nextStage,
              origin: event.origin,
            }
          : { t: event?.t, ref: event?.ref, stepIndex: event?.stepIndex })),
        commands: kernel.commands ?? [],
        cursor: kernel.cursor,
      } : null,
    } : null;
    throw new Error(`${error.message}\nlast workflow detail=${JSON.stringify(summary)?.slice(0, 2000)}`);
  }
}

const TERMINAL = new Set(['Completed', 'Failed', 'Cancelled', 'Terminated']);

async function sqliteQuery(sql, params = []) {
  let lastError;
  for (let i = 0; i < 20; i++) {
    try {
      const conn = new Database(db, { readonly: true, fileMustExist: true });
      try { return conn.prepare(sql).all(...params); } finally { conn.close(); }
    } catch (error) {
      lastError = error;
      await delay(100);
    }
  }
  throw lastError;
}

async function sqliteWrite(sql, params = []) {
  let lastError;
  for (let i = 0; i < 20; i++) {
    try {
      const conn = new Database(db, { fileMustExist: true });
      try {
        conn.pragma('busy_timeout = 5000');
        return conn.prepare(sql).run(...params);
      } finally { conn.close(); }
    } catch (error) {
      lastError = error;
      await delay(100);
    }
  }
  throw lastError;
}

async function readActivityRows(runId) {
  return sqliteQuery(
    'SELECT run_id, operation_key, state_json, updated_at FROM workflow_activity_state WHERE run_id = ? ORDER BY operation_key',
    [runId],
  );
}

const stateFromRows = (rows, key) => {
  const row = rows.find((entry) => entry.operation_key === key);
  if (!row) return null;
  try { return JSON.parse(row.state_json); } catch { return null; }
};

async function seedActivityState(runId, operationKey, state) {
  await sqliteWrite(
    `INSERT INTO workflow_activity_state (run_id, operation_key, state_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, operation_key) DO UPDATE SET
         state_json=excluded.state_json, updated_at=excluded.updated_at`,
    [runId, operationKey, JSON.stringify(state), Date.now()],
  );
}

async function seedImplementTemplate(definition = {}) {
  // Same Storage class the host uses; called while Deepkode is stopped so the
  // SQLite connection has no concurrent writer.
  const storage = new Storage(db);
  try {
    const template = normalizeImplementTemplate(definition);
    validateImplementTemplate(template);
    const row = storage.upsertWorkflowDefinition({
      id: 'deepkode-implement',
      definition_json: JSON.stringify(template),
      layout_json: '{}',
    });
    assert.equal(row.id, 'deepkode-implement');
    return template;
  } finally {
    storage.close();
  }
}

async function workflowCounts(pid) {
  const cards = await response(call(`/api/projects/${pid}/cards`), 200);
  const runs = Number(pgQuery(`SELECT count(*) FROM "${schema}".runs`));
  const workflowRows = Number((await sqliteQuery('SELECT count(*) AS n FROM workflow_runs'))[0].n);
  return { cards: cards.length, runs, workflowRows };
}

const startChange = (pid, text) => call(`/api/projects/${pid}/changes`, 'POST', { text, confirm_local: true });

const waitingApproval = (detail) => detail.status === 'Waiting'
  && detail.stage === 'awaiting_approval'
  && typeof detail.waitId === 'string';

const revisionOf = (detail) => String(detail.revision ?? detail.workflow?.revision ?? '');

function approvePayload(detail, digest, operationId = `op-${randomUUID()}`) {
  const revision = revisionOf(detail);
  assert.match(revision, /^(0|[1-9][0-9]*)$/, `revision is canonical decimal: ${JSON.stringify(revision)}`);
  assert.match(String(detail.waitId ?? ''), /^wait-[0-9a-f]{40}$/, 'waitId is server-derived');
  return {
    action: 'approve',
    proposal_digest: digest,
    operationId,
    expectedRevision: revision,
    waitId: detail.waitId,
    confirm_local: true,
  };
}

function rejectPayload(detail, operationId = `op-${randomUUID()}`) {
  const revision = revisionOf(detail);
  assert.match(revision, /^(0|[1-9][0-9]*)$/, `revision is canonical decimal: ${JSON.stringify(revision)}`);
  assert.match(String(detail.waitId ?? ''), /^wait-[0-9a-f]{40}$/, 'waitId is server-derived');
  return {
    action: 'reject',
    operationId,
    expectedRevision: revision,
    waitId: detail.waitId,
    confirm_local: true,
  };
}

const sandboxDirForRun = (runId) => join(dirname(db), 'sandbox', runId);

function copyFixtureWorkspace(src, dest) {
  mkdirSync(dest, { recursive: true });
  const walk = (from, to) => {
    for (const name of readdirSync(from).sort()) {
      const source = join(from, name);
      const target = join(to, name);
      const stat = statSync(source);
      if (stat.isDirectory()) {
        mkdirSync(target, { recursive: true });
        walk(source, target);
      } else if (stat.isFile()) {
        copyFileSync(source, target);
      }
    }
  };
  walk(src, dest);
}

const manifestFiles = (proposal) => proposal.files.map((file) => ({
  path: file.path,
  kind: file.kind,
  contentSha256: file.kind === 'delete' ? null : sha256Hex(file.content ?? ''),
}));

// ---------- cleanup (idempotent; also used by signal traps) --------------------------

let cleanupPromise = null;
const cleanupErrors = [];
const noteCleanupError = (label, error) => {
  cleanupErrors.push(`${label}: ${redactSecrets(error?.message ?? error)}`);
};

async function cleanupAll() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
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
      for (const dir of createdRuntimeDirs) {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
        assert.equal(existsSync(dir), false, `leftover runtime dir: ${dir}`);
      }
      assert.equal(authHash(), originalAuthHash, 'auth bytes untouched across the whole fixture');
      rmSync(root, { recursive: true, force: true });
      rmSync(socketDir, { recursive: true, force: true });
      assert.equal(existsSync(root), false, 'the temp root is removed');
      assert.equal(existsSync(socketDir), false, 'the socket directory (and any sockets in it) is removed');
      console.log('cleanup: temp root, socket directory and runtime dirs verified absent');
    } catch (error) {
      noteCleanupError('fixture cleanup assertions', error);
    }
    return cleanupErrors;
  })();
  return cleanupPromise;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void cleanupAll().catch(() => {}).then(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  });
}

// ---------- scenarios ---------------------------------------------------------------

let runError = null;

try {
  providerPort = await startProvider();
  writeProvidersFileForFixture();
  pg = await startPostgres();
  schema = `implement_it_${randomUUID().slice(0, 8)}`;
  await startBeam();
  await startDeepkode(flowkitEnvForDeepkode);
  await login();

  const projectAInfo = await response(call('/api/projects', 'POST', { name: 'Implement fixture', path: projectA }), 201);
  assert.ok(projectAInfo.id, 'project A created');
  assert.equal(readFileSync(join(projectA, 'src', 'adder.js'), 'utf8'), BUGGY_ADDER, 'fixture starts buggy');

  // ---------- S1: happy path propose -> approve -> apply -> verify --------
  const s1Start = requests.length;
  const s1Res = await startChange(
    projectAInfo.id,
    'SCENARIO-IMP-S1: fix the bug in src/adder.js so the add() tests pass',
  );
  assert.equal(s1Res.status, 202, `S1 change route status: ${await s1Res.clone().text()}`);
  const s1Body = await s1Res.json();
  assert.equal(s1Body.intent, 'implement', `S1 intent: ${JSON.stringify(s1Body)}`);
  assert.ok(s1Body.card_id, 'S1 card_id present');
  assert.ok(s1Body.run_id, 'S1 run_id present');
  const s1Waiting = await waitWorkflow(s1Body.run_id, waitingApproval, 45_000, 'S1 proposal to reach awaiting_approval');
  assert.equal(s1Waiting.outcome.state, 'needs_input', `S1 waiting outcome: ${JSON.stringify(s1Waiting.outcome)}`);
  assert.equal(s1Waiting.outcome.reason, 'Approval required for the proposed change.', 'S1 waiting reason');
  assert.deepEqual(s1Waiting.waitActions, ['approve', 'reject'], `S1 waitActions: ${JSON.stringify(s1Waiting.waitActions)}`);
  assert.equal(s1Waiting.workflow?.projections?.kernelState?.phase, 'human', 'S1 kernel parked in human phase');
  const s1Proposal = s1Waiting.result?.proposal;
  assert.ok(s1Proposal, `S1 result.proposal present: ${JSON.stringify(s1Waiting.result)}`);
  assert.equal(s1Proposal.status, 'proposed', `S1 proposal status: ${JSON.stringify(s1Proposal)}`);
  assert.match(s1Proposal.digest, /^[0-9a-f]{64}$/, 'S1 proposal digest 64-hex');
  assert.match(s1Proposal.scopeDigest, /^[0-9a-f]{64}$/, 'S1 scope digest 64-hex');
  assert.equal(s1Proposal.summary, PROPOSAL_FIXED.summary, 'S1 proposal summary');
  assert.deepEqual(s1Proposal.files, [{ path: 'src/adder.js', kind: 'write' }], 'S1 proposal files');
  assert.equal(s1Proposal.verifyCommand, 'node --test', 'S1 verify command');
  const s1Digest = s1Proposal.digest;
  const s1Revision = revisionOf(s1Waiting);
  const s1Op = `op-${randomUUID()}`;
  const s1Approve = await response(
    call(`/api/workflows/${s1Body.run_id}/update`, 'POST', approvePayload(s1Waiting, s1Digest, s1Op)),
    200,
  );
  assert.equal(s1Approve.ok, true, 'S1 approve accepted');
  assert.equal(s1Approve.run_id, s1Body.run_id, 'S1 approve kept the same run');
  const s1Detail = await waitWorkflow(
    s1Body.run_id,
    (detail) => detail.status === 'Completed' && detail.stage === 'done',
    45_000,
    'S1 approved apply+verify to complete',
  );
  assert.equal(s1Detail.outcome.state, 'succeeded', `S1 outcome: ${JSON.stringify(s1Detail.outcome)}`);
  assert.equal(s1Detail.outcome.verified, 'recorded', 'S1 outcome verified recorded');
  assert.equal(s1Detail.result?.proposal?.status, 'applied', `S1 proposal status: ${JSON.stringify(s1Detail.result?.proposal)}`);
  const s1Verify = s1Detail.result?.verification;
  assert.ok(s1Verify, `S1 result.verification present: ${JSON.stringify(s1Detail.result)}`);
  assert.equal(s1Verify.passed, true, 'S1 verification passed');
  assert.equal(s1Verify.exitCode, 0, 'S1 verification exitCode 0');
  assert.equal(s1Verify.repairCount, 0, 'S1 verification repairCount 0');
  assert.equal(typeof s1Verify.tail, 'string', 'S1 verification tail string');
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S1 project workspace digest unchanged');
  assert.equal(readFileSync(join(projectA, 'src', 'adder.js'), 'utf8'), BUGGY_ADDER, 'S1 project file untouched');
  const s1Sandbox = sandboxDirForRun(s1Body.run_id);
  assert.ok(existsSync(s1Sandbox), `S1 sandbox created at ${s1Sandbox}`);
  assert.equal(
    readFileSync(join(s1Sandbox, 'src', 'adder.js'), 'utf8'),
    FIXED_ADDER,
    'S1 sandbox carries the fixed file',
  );
  const s1Rows = await readActivityRows(s1Body.run_id);
  const s1EffectKey = `${s1Body.run_id}:host.effect:${s1Digest}`;
  const s1Effect = stateFromRows(s1Rows, s1EffectKey);
  assert.ok(s1Effect, `S1 effect ledger row exists: ${JSON.stringify(s1Rows.map((r) => r.operation_key))}`);
  assert.equal(s1Effect.status, 'done', `S1 effect ledger status: ${JSON.stringify(s1Effect)}`);
  assert.deepEqual(s1Effect.result, [{ path: 'src/adder.js', sha256: sha256Hex(FIXED_ADDER) }], 'S1 effect result hash');
  const s1ApprovalRow = stateFromRows(s1Rows, `${s1Body.run_id}:host.approval:${s1Revision}`);
  assert.ok(s1ApprovalRow, 'S1 host approval row recorded');
  assert.equal(s1ApprovalRow.actor, 'owner', 'S1 approval actor owner');
  assert.equal(s1ApprovalRow.proposalDigest, s1Digest, 'S1 approval digest bound');
  assert.equal(s1ApprovalRow.scopeDigest, s1Proposal.scopeDigest, 'S1 approval scope bound');
  assert.equal(s1ApprovalRow.operationId, s1Op, 'S1 approval operationId bound');
  assert.equal(s1ApprovalRow.revision, s1Revision, 'S1 approval revision bound');
  assert.ok(Number(s1ApprovalRow.expiresAt) > Date.now(), 'S1 approval expiresAt in future');
  const s1Activities = new Set((s1Detail.result?.steps ?? []).map((step) => step.activity));
  assert.ok(s1Activities.has('propose_change'), `S1 steps include propose_change: ${JSON.stringify([...s1Activities])}`);
  assert.ok(s1Activities.has('apply_change'), `S1 steps include apply_change: ${JSON.stringify([...s1Activities])}`);
  assert.ok(s1Activities.has('verify_change'), `S1 steps include verify_change: ${JSON.stringify([...s1Activities])}`);
  const s1Requests = requests.slice(s1Start).filter((request) => request.kind === 'propose_change');
  assert.equal(s1Requests.length, 2, `S1 made tool + propose model calls: ${JSON.stringify(s1Requests.map((r) => r.step))}`);
  assert.equal(requests.slice(s1Start).some((request) => request.unexpected), false, 'S1 scripted replies all used');
  console.log(`PASS S1: propose(tool+proposal) -> Waiting/awaiting_approval needs_input waitActions=[approve,reject] digest=${s1Digest.slice(0, 12)}... -> approve 200 -> Completed/done succeeded verified=recorded verification={passed:true,exitCode:0,repairCount:0} sandbox fixed, effect done, approval row bound, project digest unchanged`);

  // ---------- S2: reject -> zero writes -----------------------------------
  const s2Res = await startChange(projectAInfo.id, 'SCENARIO-IMP-S2: reject the proposed source change');
  assert.equal(s2Res.status, 202, `S2 change route status: ${await s2Res.clone().text()}`);
  const s2Body = await s2Res.json();
  assert.equal(s2Body.intent, 'implement', `S2 intent: ${JSON.stringify(s2Body)}`);
  const s2Waiting = await waitWorkflow(s2Body.run_id, waitingApproval, 45_000, 'S2 proposal to reach awaiting_approval');
  assert.equal(s2Waiting.result?.proposal?.status, 'proposed', 'S2 proposal proposed');
  const s2Reject = await response(
    call(`/api/workflows/${s2Body.run_id}/update`, 'POST', rejectPayload(s2Waiting)),
    200,
  );
  assert.equal(s2Reject.ok, true, 'S2 reject accepted');
  const s2Detail = await waitWorkflow(
    s2Body.run_id,
    (detail) => TERMINAL.has(detail.status) && detail.stage === 'failed',
    30_000,
    'S2 reject to reach failed terminal',
  );
  assert.equal(s2Detail.outcome.state, 'unsuccessful', `S2 outcome: ${JSON.stringify(s2Detail.outcome)}`);
  assert.equal(s2Detail.outcome.reason, 'Proposal rejected by the owner.', `S2 outcome reason: ${JSON.stringify(s2Detail.outcome.reason)}`);
  assert.equal(s2Detail.result?.proposal?.status, 'rejected', `S2 result.proposal.status: ${JSON.stringify(s2Detail.result?.proposal)}`);
  const s2Rows = await readActivityRows(s2Body.run_id);
  assert.equal(s2Rows.some((row) => row.operation_key.includes(':apply_change:')), false, 'S2 no apply rows');
  assert.equal(s2Rows.some((row) => row.operation_key.includes(':host.effect:')), false, 'S2 no effect ledger rows');
  assert.equal(existsSync(sandboxDirForRun(s2Body.run_id)), false, 'S2 no sandbox created');
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S2 project workspace digest unchanged');
  console.log(`PASS S2: reject -> ${s2Detail.status}/${s2Detail.stage} outcome=unsuccessful reason=${JSON.stringify(s2Detail.outcome.reason)}; zero apply rows, no sandbox, no effect ledger, digest unchanged`);

  // ---------- S3: mismatched approval digest refused ----------------------
  const s3Res = await startChange(projectAInfo.id, 'SCENARIO-IMP-S3: attempt approval with a stale digest');
  assert.equal(s3Res.status, 202, `S3 change route status: ${await s3Res.clone().text()}`);
  const s3Body = await s3Res.json();
  const s3Waiting = await waitWorkflow(s3Body.run_id, waitingApproval, 45_000, 'S3 proposal to reach awaiting_approval');
  const s3Digest = s3Waiting.result?.proposal?.digest;
  assert.match(s3Digest, /^[0-9a-f]{64}$/, 'S3 proposal digest 64-hex');
  const wrongDigest = createHash('sha256').update(`wrong-${s3Digest}`).digest('hex');
  assert.notEqual(wrongDigest, s3Digest, 'S3 wrong digest differs');
  const s3MismatchRes = await call(
    `/api/workflows/${s3Body.run_id}/update`,
    'POST',
    approvePayload(s3Waiting, wrongDigest),
  );
  const s3MismatchBody = await s3MismatchRes.json();
  assert.equal(s3MismatchRes.status, 409, `S3 mismatch status: ${JSON.stringify(s3MismatchBody)}`);
  assert.equal(s3MismatchBody.code, 'APPROVAL_PROPOSAL_MISMATCH', `S3 mismatch code: ${JSON.stringify(s3MismatchBody)}`);
  const s3Still = await response(call(`/api/workflows/${s3Body.run_id}`), 200);
  assert.equal(s3Still.status, 'Waiting', `S3 run still Waiting: ${s3Still.status}`);
  assert.equal(s3Still.stage, 'awaiting_approval', `S3 stage still awaiting_approval: ${s3Still.stage}`);
  const s3RowsAfterMismatch = await readActivityRows(s3Body.run_id);
  assert.equal(s3RowsAfterMismatch.some((row) => row.operation_key.includes(':apply_change:')), false, 'S3 mismatch applied nothing');
  assert.equal(s3RowsAfterMismatch.some((row) => row.operation_key.includes(':host.effect:')), false, 'S3 mismatch wrote no effect');
  assert.equal(existsSync(sandboxDirForRun(s3Body.run_id)), false, 'S3 mismatch created no sandbox');
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S3 mismatch project digest unchanged');
  // Terminate the leftover proposal cleanly (still with the correct wait binding).
  const s3Reject = await response(
    call(`/api/workflows/${s3Body.run_id}/update`, 'POST', rejectPayload(s3Still)),
    200,
  );
  assert.equal(s3Reject.ok, true, 'S3 cleanup reject accepted');
  await waitWorkflow(s3Body.run_id, (detail) => TERMINAL.has(detail.status) && detail.stage === 'failed', 30_000, 'S3 cleanup reject terminal');
  console.log(`PASS S3: approve with wrong 64-hex digest -> 409 ${s3MismatchBody.code}; run stayed Waiting/awaiting_approval, no apply/effect/sandbox; workspace digest unchanged`);

  // ---------- S5a: effect intent reconciliation ----------------------------
  const s5aRes = await startChange(projectAInfo.id, 'SCENARIO-IMP-S5A: reconcile an interrupted apply');
  assert.equal(s5aRes.status, 202, `S5a change route status: ${await s5aRes.clone().text()}`);
  const s5aBody = await s5aRes.json();
  const s5aWaiting = await waitWorkflow(s5aBody.run_id, waitingApproval, 45_000, 'S5a proposal to reach awaiting_approval');
  const s5aProposal = s5aWaiting.result?.proposal;
  assert.match(s5aProposal?.digest, /^[0-9a-f]{64}$/, 'S5a proposal digest');
  assert.deepEqual(s5aProposal.files, [
    { path: 'src/adder.js', kind: 'write' },
    { path: 'docs/change-note.txt', kind: 'create' },
  ], 'S5a proposal files');
  const s5aDigest = s5aProposal.digest;
  const s5aSandbox = sandboxDirForRun(s5aBody.run_id);
  copyFixtureWorkspace(projectA, s5aSandbox);
  const s5aAdderPath = join(s5aSandbox, 'src', 'adder.js');
  const s5aNotePath = join(s5aSandbox, 'docs', 'change-note.txt');
  writeFileSync(s5aAdderPath, FIXED_ADDER);
  writeFileSync(s5aNotePath, 'stale prior content\n');
  const oldTime = new Date('2001-01-01T00:00:00.000Z');
  utimesSync(s5aAdderPath, oldTime, oldTime);
  await seedActivityState(s5aBody.run_id, `${s5aBody.run_id}:host.effect:${s5aDigest}`, {
    status: 'intent',
    at: Date.now(),
    files: manifestFiles(PROPOSAL_RECONCILE),
  });
  const s5aApprove = await response(
    call(`/api/workflows/${s5aBody.run_id}/update`, 'POST', approvePayload(s5aWaiting, s5aDigest)),
    200,
  );
  assert.equal(s5aApprove.ok, true, 'S5a approve accepted');
  const s5aDetail = await waitWorkflow(
    s5aBody.run_id,
    (detail) => detail.status === 'Completed' && detail.stage === 'done',
    45_000,
    'S5a reconciliation run to complete',
  );
  assert.equal(s5aDetail.outcome.state, 'succeeded', `S5a outcome: ${JSON.stringify(s5aDetail.outcome)}`);
  assert.equal(s5aDetail.result?.verification?.passed, true, `S5a verification: ${JSON.stringify(s5aDetail.result?.verification)}`);
  assert.equal(s5aDetail.result?.verification?.exitCode, 0, 'S5a verification exitCode 0');
  assert.equal(readFileSync(s5aAdderPath, 'utf8'), FIXED_ADDER, 'S5a matching sandbox file still fixed');
  const s5aMtime = statSync(s5aAdderPath).mtimeMs;
  assert.ok(Math.abs(s5aMtime - oldTime.getTime()) < 5, `S5a matching file was not rewritten (mtime ${s5aMtime})`);
  assert.equal(readFileSync(s5aNotePath, 'utf8'), 'applied note\n', 'S5a non-matching sandbox file rewritten');
  assert.ok(statSync(s5aNotePath).mtimeMs > oldTime.getTime() + 1000, 'S5a non-matching file got new mtime');
  const s5aRows = await readActivityRows(s5aBody.run_id);
  const s5aEffect = stateFromRows(s5aRows, `${s5aBody.run_id}:host.effect:${s5aDigest}`);
  assert.equal(s5aEffect?.status, 'done', `S5a effect reconciled to done: ${JSON.stringify(s5aEffect)}`);
  assert.deepEqual(
    s5aEffect.result,
    [
      { path: 'src/adder.js', sha256: sha256Hex(FIXED_ADDER) },
      { path: 'docs/change-note.txt', sha256: sha256Hex('applied note\n') },
    ],
    'S5a effect result matches post-state hashes',
  );
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S5a project workspace digest unchanged');
  console.log('PASS S5a: seeded effect intent + partial sandbox -> approve reconciled, rewrote only non-matching file (matching mtime kept), effect done, tests passed, digest unchanged');

  // ---------- S5b: effect done -> skip re-apply (no double apply) ----------
  const s5bRes = await startChange(projectAInfo.id, 'SCENARIO-IMP-S5B: skip a completed apply effect');
  assert.equal(s5bRes.status, 202, `S5b change route status: ${await s5bRes.clone().text()}`);
  const s5bBody = await s5bRes.json();
  const s5bWaiting = await waitWorkflow(s5bBody.run_id, waitingApproval, 45_000, 'S5b proposal to reach awaiting_approval');
  const s5bDigest = s5bWaiting.result?.proposal?.digest;
  assert.match(s5bDigest, /^[0-9a-f]{64}$/, 'S5b proposal digest');
  const s5bSandbox = sandboxDirForRun(s5bBody.run_id);
  copyFixtureWorkspace(projectA, s5bSandbox);
  const s5bAdderPath = join(s5bSandbox, 'src', 'adder.js');
  const SENTINEL = '// SENTINEL_DO_NOT_REWRITE_DOUBLE_APPLY\n';
  writeFileSync(s5bAdderPath, FIXED_ADDER + SENTINEL);
  utimesSync(s5bAdderPath, oldTime, oldTime);
  const s5bResult = [{ path: 'src/adder.js', sha256: sha256Hex(FIXED_ADDER) }];
  await seedActivityState(s5bBody.run_id, `${s5bBody.run_id}:host.effect:${s5bDigest}`, {
    status: 'done',
    at: Date.now(),
    result: s5bResult,
  });
  const s5bApprove = await response(
    call(`/api/workflows/${s5bBody.run_id}/update`, 'POST', approvePayload(s5bWaiting, s5bDigest)),
    200,
  );
  assert.equal(s5bApprove.ok, true, 'S5b approve accepted');
  const s5bDetail = await waitWorkflow(
    s5bBody.run_id,
    (detail) => detail.status === 'Completed' && detail.stage === 'done',
    45_000,
    'S5b done-effect run to complete',
  );
  assert.equal(s5bDetail.outcome.state, 'succeeded', `S5b outcome: ${JSON.stringify(s5bDetail.outcome)}`);
  assert.equal(s5bDetail.result?.verification?.passed, true, `S5b verification: ${JSON.stringify(s5bDetail.result?.verification)}`);
  const s5bContent = readFileSync(s5bAdderPath, 'utf8');
  assert.ok(s5bContent.includes(SENTINEL), 'S5b sentinel survived (apply skipped rewriting)');
  assert.equal(s5bContent, FIXED_ADDER + SENTINEL, 'S5b sandbox file byte-identical to seeded sentinel state');
  assert.ok(Math.abs(statSync(s5bAdderPath).mtimeMs - oldTime.getTime()) < 5, 'S5b file mtime unchanged (no double apply)');
  const s5bRows = await readActivityRows(s5bBody.run_id);
  const s5bEffect = stateFromRows(s5bRows, `${s5bBody.run_id}:host.effect:${s5bDigest}`);
  assert.equal(s5bEffect?.status, 'done', 'S5b effect still done');
  assert.deepEqual(s5bEffect.result, s5bResult, 'S5b effect result unchanged');
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S5b project workspace digest unchanged');
  console.log('PASS S5b: seeded effect done + sentinel sandbox edit -> approve skipped rewriting (sentinel survived, mtime unchanged), verify passed, no double apply, digest unchanged');

  // ---------- S6: fail -> repair -> fresh approval -> pass ----------------
  const s6Start = requests.length;
  const s6Res = await startChange(projectAInfo.id, 'SCENARIO-IMP-S6: fix the adder but first propose a still-buggy change');
  assert.equal(s6Res.status, 202, `S6 change route status: ${await s6Res.clone().text()}`);
  const s6Body = await s6Res.json();
  const s6First = await waitWorkflow(s6Body.run_id, waitingApproval, 45_000, 'S6 first proposal to reach awaiting_approval');
  const s6Digest1 = s6First.result?.proposal?.digest;
  assert.match(s6Digest1, /^[0-9a-f]{64}$/, 'S6 first digest');
  assert.equal(s6First.result?.proposal?.summary, PROPOSAL_S6_FIRST.summary, 'S6 first proposal summary');
  const s6Approve1 = await response(
    call(`/api/workflows/${s6Body.run_id}/update`, 'POST', approvePayload(s6First, s6Digest1)),
    200,
  );
  assert.equal(s6Approve1.ok, true, 'S6 first approve accepted');
  const s6Second = await waitWorkflow(
    s6Body.run_id,
    (detail) => detail.status === 'Waiting'
      && detail.stage === 'awaiting_approval'
      && detail.result?.proposal?.digest
      && detail.result.proposal.digest !== s6Digest1,
    45_000,
    'S6 repair to park on fresh awaiting_approval with new digest',
  );
  const s6Digest2 = s6Second.result.proposal.digest;
  assert.match(s6Digest2, /^[0-9a-f]{64}$/, 'S6 repaired digest');
  assert.notEqual(s6Digest2, s6Digest1, 'S6 repaired digest differs');
  assert.equal(s6Second.outcome.state, 'needs_input', `S6 repaired waiting outcome: ${JSON.stringify(s6Second.outcome)}`);
  assert.equal(s6Second.outcome.reason, 'Approval required for the proposed change.', 'S6 repaired waiting reason');
  const s6RowsMid = await readActivityRows(s6Body.run_id);
  const s6ProposeRows = s6RowsMid.filter((row) => row.operation_key.includes(':propose_change:'));
  assert.equal(s6ProposeRows.length, 2, `S6 has a NEW propose_change row: ${JSON.stringify(s6ProposeRows.map((r) => r.operation_key))}`);
  const s6RepairRows = s6RowsMid.filter((row) => row.operation_key.includes(':repair_change:'));
  assert.equal(s6RepairRows.length, 1, 'S6 has one repair_change row');
  const s6RepairState = JSON.parse(s6RepairRows[0].state_json);
  assert.equal(s6RepairState.output?.repair?.decision, 'repaired', 'S6 repair decision repaired');
  assert.equal(s6RepairState.output?.repair?.proposal?.digest, s6Digest2, 'S6 repair proposal digest matches new proposal');
  const s6OldRes = await call(
    `/api/workflows/${s6Body.run_id}/update`,
    'POST',
    approvePayload(s6Second, s6Digest1),
  );
  const s6OldBody = await s6OldRes.json();
  assert.equal(s6OldRes.status, 409, `S6 old digest status: ${JSON.stringify(s6OldBody)}`);
  assert.equal(s6OldBody.code, 'APPROVAL_PROPOSAL_MISMATCH', `S6 old digest code: ${JSON.stringify(s6OldBody)}`);
  const s6NewApprove = await response(
    call(`/api/workflows/${s6Body.run_id}/update`, 'POST', approvePayload(s6Second, s6Digest2)),
    200,
  );
  assert.equal(s6NewApprove.ok, true, 'S6 new digest approve accepted');
  const s6Detail = await waitWorkflow(
    s6Body.run_id,
    (detail) => detail.status === 'Completed' && detail.stage === 'done',
    45_000,
    'S6 repaired approval to complete',
  );
  assert.equal(s6Detail.outcome.state, 'succeeded', `S6 outcome: ${JSON.stringify(s6Detail.outcome)}`);
  assert.equal(s6Detail.outcome.verified, 'recorded', 'S6 outcome verified recorded');
  assert.equal(s6Detail.result?.proposal?.digest, s6Digest2, 'S6 final proposal is repaired digest');
  assert.equal(s6Detail.result?.proposal?.status, 'applied', 'S6 final proposal applied');
  assert.equal(s6Detail.result?.verification?.passed, true, 'S6 verification passed');
  assert.equal(s6Detail.result?.verification?.exitCode, 0, 'S6 verification exitCode 0');
  assert.equal(s6Detail.result?.verification?.repairCount, 1, 'S6 verification repairCount 1');
  const s6Sandbox = sandboxDirForRun(s6Body.run_id);
  assert.equal(readFileSync(join(s6Sandbox, 'src', 'adder.js'), 'utf8'), FIXED_ADDER, 'S6 sandbox fixed after repair');
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S6 project workspace digest unchanged');
  const s6Requests = requests.slice(s6Start);
  assert.equal(s6Requests.filter((request) => request.kind === 'propose_change').length, 1, 'S6 made one propose model call');
  assert.equal(s6Requests.filter((request) => request.kind === 'repair_change').length, 1, 'S6 made one repair model call');
  console.log(`PASS S6: failed verify -> repair_change fresh proposal (${s6Digest2.slice(0, 12)}...) -> new propose_change row -> Waiting/awaiting_approval; old digest -> 409 APPROVAL_PROPOSAL_MISMATCH; new digest -> apply+verify pass, repairCount=1, digest unchanged`);

  // ---------- S8: /changes intent routes (investigate/question) -----------
  // Run before swapping stored implement templates; no runs are created.
  const s8CountsBefore = await workflowCounts(projectAInfo.id);
  const s8Start = requests.length;
  const s8Investigate = await startChange(projectAInfo.id, 'INTENT-INVESTIGATE: explain how src/adder.js works');
  assert.equal(s8Investigate.status, 409, `S8 investigate status: ${await s8Investigate.clone().text()}`);
  const s8InvestigateBody = await s8Investigate.json();
  assert.equal(s8InvestigateBody.code, 'GOAL_NOT_IMPLEMENTABLE', `S8 investigate code: ${JSON.stringify(s8InvestigateBody)}`);
  assert.deepEqual(await workflowCounts(projectAInfo.id), s8CountsBefore, 'S8 investigate created no card or run');
  const s8Question = await startChange(projectAInfo.id, 'INTENT-QUESTION: I am not sure what to change yet');
  assert.equal(s8Question.status, 200, `S8 question status: ${await s8Question.clone().text()}`);
  const s8QuestionBody = await s8Question.json();
  assert.deepEqual(s8QuestionBody, { intent: 'question', question: S8_QUESTION }, `S8 question body: ${JSON.stringify(s8QuestionBody)}`);
  assert.deepEqual(await workflowCounts(projectAInfo.id), s8CountsBefore, 'S8 question created no card or run');
  const s8Requests = requests.slice(s8Start);
  assert.equal(s8Requests.length, 2, `S8 made two intent calls: ${JSON.stringify(s8Requests.map((r) => [r.kind, r.scenario]))}`);
  assert.equal(s8Requests.every((request) => request.kind === 'intent'), true, 'S8 never started an implement activity');
  console.log(`PASS S8: /changes investigate -> 409 GOAL_NOT_IMPLEMENTABLE; question -> 200 {intent:question, question}; nothing created`);

  // ---------- S4: expired approval refused --------------------------------
  await stopDeepkode();
  const s4Template = await seedImplementTemplate({ approval: { timeoutSeconds: 1 } });
  assert.equal(s4Template.approval.timeoutSeconds, 1, 'S4 stored template approval timeout 1s');
  await startDeepkode(flowkitEnvForDeepkode);
  await login();
  const s4Res = await startChange(projectAInfo.id, 'SCENARIO-IMP-S4: approval expires before apply');
  assert.equal(s4Res.status, 202, `S4 change route status: ${await s4Res.clone().text()}`);
  const s4Body = await s4Res.json();
  const s4Waiting = await waitWorkflow(s4Body.run_id, waitingApproval, 45_000, 'S4 proposal to reach awaiting_approval');
  const s4Digest = s4Waiting.result?.proposal?.digest;
  assert.match(s4Digest, /^[0-9a-f]{64}$/, 'S4 proposal digest');
  // Pause the BEAM executor around the approve so the executor Update pump
  // cannot apply until after the 1s approval expiry; the host approval row is
  // still written with the real 1s expiry before the Update RPC is attempted.
  assert.equal(signalBeam('SIGSTOP'), true, 'S4 could SIGSTOP the executor process group');
  const s4ApprovePromise = call(
    `/api/workflows/${s4Body.run_id}/update`,
    'POST',
    approvePayload(s4Waiting, s4Digest),
  );
  await delay(1500);
  assert.equal(signalBeam('SIGCONT'), true, 'S4 could SIGCONT the executor process group');
  const s4Approve = await response(s4ApprovePromise, 200);
  assert.equal(s4Approve.ok, true, 'S4 approve accepted');
  const s4Detail = await waitWorkflow(
    s4Body.run_id,
    (detail) => TERMINAL.has(detail.status) && detail.stage === 'failed',
    45_000,
    'S4 expired approval run to fail',
  );
  assert.equal(s4Detail.outcome.state, 'unsuccessful', `S4 outcome: ${JSON.stringify(s4Detail.outcome)}`);
  assert.match(
    String(s4Detail.outcome.reason ?? ''),
    /Apply refused \(APPROVAL_EXPIRED\)/,
    `S4 outcome reason names APPROVAL_EXPIRED: ${JSON.stringify(s4Detail.outcome.reason)}`,
  );
  assert.equal(s4Detail.result?.proposal?.status, 'refused', `S4 proposal status: ${JSON.stringify(s4Detail.result?.proposal)}`);
  const s4Rows = await readActivityRows(s4Body.run_id);
  const s4ApplyRow = s4Rows.find((row) => row.operation_key.includes(':apply_change:'));
  assert.ok(s4ApplyRow, `S4 apply row recorded: ${JSON.stringify(s4Rows.map((r) => r.operation_key))}`);
  const s4ApplyState = JSON.parse(s4ApplyRow.state_json);
  assert.equal(s4ApplyState.output?.apply?.status, 'refused', 'S4 apply refused');
  assert.equal(s4ApplyState.output?.apply?.reason, 'APPROVAL_EXPIRED', 'S4 apply reason APPROVAL_EXPIRED');
  assert.equal(s4Rows.some((row) => row.operation_key.includes(':host.effect:')), false, 'S4 expired approval wrote no effect ledger');
  assert.equal(existsSync(sandboxDirForRun(s4Body.run_id)), false, 'S4 expired approval created no sandbox');
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S4 project workspace digest unchanged');
  console.log(`PASS S4: stored approval.timeoutSeconds=1 + executor Update pause 1.5s -> apply refused APPROVAL_EXPIRED, outcome=${JSON.stringify(s4Detail.outcome.reason)}, zero sandbox writes/effect, digest unchanged`);

  // ---------- S7: repairs exhausted ---------------------------------------
  await stopDeepkode();
  const s7Template = await seedImplementTemplate({ activities: { repair_change: { maxRepairs: 1 } } });
  assert.equal(s7Template.activities.repair_change.maxRepairs, 1, 'S7 stored template maxRepairs 1');
  await startDeepkode(flowkitEnvForDeepkode);
  await login();
  const s7Start = requests.length;
  const s7Res = await startChange(projectAInfo.id, 'SCENARIO-IMP-S7: repair is exhausted when tests keep failing');
  assert.equal(s7Res.status, 202, `S7 change route status: ${await s7Res.clone().text()}`);
  const s7Body = await s7Res.json();
  const s7First = await waitWorkflow(s7Body.run_id, waitingApproval, 45_000, 'S7 first proposal to reach awaiting_approval');
  const s7Digest1 = s7First.result?.proposal?.digest;
  assert.match(s7Digest1, /^[0-9a-f]{64}$/, 'S7 first digest');
  const s7Approve1 = await response(
    call(`/api/workflows/${s7Body.run_id}/update`, 'POST', approvePayload(s7First, s7Digest1)),
    200,
  );
  assert.equal(s7Approve1.ok, true, 'S7 first approve accepted');
  const s7Second = await waitWorkflow(
    s7Body.run_id,
    (detail) => detail.status === 'Waiting'
      && detail.stage === 'awaiting_approval'
      && detail.result?.proposal?.digest
      && detail.result.proposal.digest !== s7Digest1,
    45_000,
    'S7 repair proposal to reach fresh awaiting_approval',
  );
  const s7Digest2 = s7Second.result.proposal.digest;
  assert.match(s7Digest2, /^[0-9a-f]{64}$/, 'S7 repaired digest');
  assert.notEqual(s7Digest2, s7Digest1, 'S7 repaired digest differs');
  const s7Approve2 = await response(
    call(`/api/workflows/${s7Body.run_id}/update`, 'POST', approvePayload(s7Second, s7Digest2)),
    200,
  );
  assert.equal(s7Approve2.ok, true, 'S7 second approve accepted');
  const s7Detail = await waitWorkflow(
    s7Body.run_id,
    (detail) => TERMINAL.has(detail.status) && detail.stage === 'failed',
    45_000,
    'S7 repairs-exhausted run to fail',
  );
  assert.equal(s7Detail.outcome.state, 'unsuccessful', `S7 outcome: ${JSON.stringify(s7Detail.outcome)}`);
  assert.match(
    String(s7Detail.outcome.reason ?? ''),
    /Tests failed after 1 repair attempt/,
    `S7 reason names exhausted repairs: ${JSON.stringify(s7Detail.outcome.reason)}`,
  );
  assert.equal(s7Detail.result?.verification?.passed, false, 'S7 final verification failed');
  assert.equal(s7Detail.result?.verification?.repairCount, 1, 'S7 final verify repairCount 1');
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S7 project workspace digest unchanged');
  const s7Requests = requests.slice(s7Start);
  const s7RepairCalls = s7Requests.filter((request) => request.kind === 'repair_change');
  assert.equal(s7RepairCalls.length, 1, `S7 made exactly one repair call (maxRepairs=1): ${s7RepairCalls.length}`);
  console.log(`PASS S7: stored maxRepairs=1 + always-bad repair -> terminal failed, reason=${JSON.stringify(s7Detail.outcome.reason.slice(0, 120))}, repairCount=1, one repair call, project digest unchanged`);

  // ---------- S9: optional bounded live run -------------------------------
  if (!liveRequested) {
    console.log('S9: live implementation skipped (FLOWKIT_IMPLEMENT_LIVE is not set; no live model was called)');
  } else if (!liveRoute) {
    console.log('S9: live implementation skipped (no real model configured: set DEEPSEEK_API_KEY, OPENAI_API_KEY or ANTHROPIC_API_KEY; no live model was called)');
  } else {
    await stopDeepkode();
    await seedImplementTemplate({ activities: { propose_change: { maxSteps: 4 } } });
    writeProvidersFileForLive(liveRoute);
    await startDeepkode(flowkitEnvForDeepkode);
    await login();
    const modelsBody = await response(call('/api/models'), 200);
    const configured = (modelsBody.models ?? []).some(
      (entry) => entry.provider === liveRoute.provider && entry.model === liveRoute.model,
    );
    if (!configured) {
      console.log(`S9: live implementation skipped (real model route ${liveRoute.provider}/${liveRoute.model} is not configured; no live model was called)`);
    } else {
      await response(call(`/api/projects/${projectAInfo.id}/default-model`, 'PUT', {
        selected: { provider: liveRoute.provider, model: liveRoute.model },
      }), 200);
      const s9MockStart = requests.length;
      const s9LogStart = deepkodeLogs.length;
      const s9StartAt = Date.now();
      const s9Res = await startChange(
        projectAInfo.id,
        `${LIVE_PREFIX}: fix the bug in src/adder.js so the tests pass with a minimal edit.`,
      );
      assert.equal(s9Res.status, 202, `S9 live change route status: ${await s9Res.clone().text()}`);
      const s9Body = await s9Res.json();
      assert.equal(s9Body.intent, 'implement', `S9 live intent: ${JSON.stringify(s9Body)}`);
      const s9Waiting = await waitWorkflow(
        s9Body.run_id,
        waitingApproval,
        120_000,
        'bounded live proposal to reach awaiting_approval',
      );
      const s9Digest = s9Waiting.result?.proposal?.digest;
      assert.match(String(s9Digest ?? ''), /^[0-9a-f]{64}$/, 'S9 live proposal digest');
      const s9Approve = await response(
        call(`/api/workflows/${s9Body.run_id}/update`, 'POST', approvePayload(s9Waiting, s9Digest)),
        200,
      );
      assert.equal(s9Approve.ok, true, 'S9 live approve accepted');
      const s9Detail = await waitWorkflow(
        s9Body.run_id,
        (detail) => TERMINAL.has(detail.status) && detail.stage === 'done',
        120_000,
        'bounded live proposal+approve+verify to finish',
      );
      const latencyMs = Date.now() - s9StartAt;
      assert.equal(requests.slice(s9MockStart).length, 0, 'S9 live run never routed through the scripted provider');
      const liveLogs = deepkodeLogs.slice(s9LogStart);
      const proposeFinished = (liveLogs.match(/purpose=propose_change [^\n]*finished/g) ?? []).length;
      const repairFinished = (liveLogs.match(/purpose=repair_change [^\n]*finished/g) ?? []).length;
      const intentFinished = (liveLogs.match(/purpose=intent [^\n]*finished/g) ?? []).length;
      const modelCalls = proposeFinished + repairFinished + intentFinished;
      assert.ok(modelCalls >= 1, `S9 live run recorded at least one real model call: ${liveLogs.slice(-1000)}`);
      assert.ok(proposeFinished + repairFinished <= 5, `S9 live run stayed within bounded template: ${proposeFinished + repairFinished}`);
      assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'S9 live project workspace digest unchanged');
      console.log(`PASS S9: live bounded implementation ${s9Body.run_id} -> ${s9Detail.status}/${s9Detail.stage} outcome=${s9Detail.outcome?.state}; calls=${modelCalls} (intent=${intentFinished}, propose=${proposeFinished}, repair=${repairFinished}); latencyMs=${latencyMs}; workspace unchanged`);
    }
  }

  assert.equal(
    requests.some((request) => request.kind === 'other' || request.unexpected),
    false,
    `no unexpected scripted prompts were served: ${JSON.stringify(requests.filter((r) => r.kind === 'other' || r.unexpected).map((r) => [r.kind, r.scenario, r.step]))}`,
  );
  assert.equal(digestWorkspace(projectA), workspaceDigestBefore, 'project workspace digest unchanged across the whole fixture');
} catch (error) {
  console.error('--- requests ---\n' + redactSecrets(JSON.stringify(
    requests.map((request) => ({
      kind: request.kind,
      scenario: request.scenario,
      step: request.step,
      maxSteps: request.maxSteps,
      aborted: request.aborted,
      unexpected: request.unexpected,
    })),
    null,
    1,
  )));
  console.error('--- beam tail ---\n' + redactSecrets(beamLogs.slice(-3000)));
  console.error('--- deepkode tail ---\n' + redactSecrets(deepkodeLogs.slice(-3000)));
  console.error('--- failing scenario error ---');
  console.error(redactSecrets(error?.stack ?? String(error)));
  runError = error;
}

const errors = await cleanupAll();
if (errors.length > 0) {
  console.error('--- cleanup failures ---');
  for (const message of errors) console.error(message);
}
if (runError) throw runError;
if (errors.length > 0) throw new Error(`cleanup failed: ${errors.join('; ')}`);
console.log('ALL SCENARIOS PASSED');

// ---------- provider files (after helpers; function declarations hoist) -------------

function writeProvidersFileForFixture() {
  writeFileSync(providersFile, JSON.stringify({
    deepseek: false,
    defaultRoute: { provider: 'local-fixture', model: 'task-model' },
    providers: {
      'local-fixture': {
        api: 'openai-completions',
        apiKeyEnv: 'FIXTURE_KEY',
        baseURL: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'task-model', contextWindow: 8192, maxTokens: 1024 }],
      },
    },
  }));
}

function writeProvidersFileForLive(route) {
  const providers = {};
  if (route.provider === 'deepseek-official') {
    // The composition enables the deepseek adapter unless deepseek:false.
  } else {
    providers[route.provider] = {
      apiKeyEnv: route.envKey,
      models: [{ id: route.model, contextWindow: 128000, maxTokens: 2048 }],
    };
  }
  writeFileSync(providersFile, JSON.stringify({
    deepseek: route.provider === 'deepseek-official',
    defaultRoute: { provider: route.provider, model: route.model },
    providers,
  }));
}
