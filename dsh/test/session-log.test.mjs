// Tests for the Session Log diagnostics on TaskState (projection fold + persisted replay + authenticated REST).
// Run: cd dsh && node --test test/*.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { newTaskState, foldTask, newProjection, ensureProject, ensureCard, registerSession, foldSession } from '../deepkode-projection.js'
import { writeCredential } from '../deepkode-auth.js'

const DSH = join(dirname(fileURLToPath(import.meta.url)), '..')
const PASSWORD = 'correct horse battery staple'

const RAW_SECRET = 'sk-SYNTHETIC_AUTH_SECRET_MARKER_7f9a'
const RAW_MESSAGE_MARKER = 'synthetic-provider-message-marker'
const RAW_MODEL_MARKER = 'synthetic-model-marker'
const RAW_CODE_MARKER = 'synthetic-code-marker'
const RAW_PROVIDER_MARKER = 'synthetic-provider-marker'
const GENERIC_MESSAGE = 'The task failed during this turn.'
const AUTH_MESSAGE = 'DeepSeek rejected the configured API key'

const ev = (seq, time, type, data) => ({ seq, time, type, data })

const secretBlob = [RAW_SECRET, RAW_MESSAGE_MARKER, RAW_MODEL_MARKER, RAW_CODE_MARKER, RAW_PROVIDER_MARKER]

function assertNoSecrets(value, label = 'diagnostics') {
  const text = JSON.stringify(value)
  for (const marker of secretBlob) {
    assert.ok(!text.includes(marker), `${label} leaked ${marker}`)
  }
}

test('projection: canonical turn events only, AUTH mapping for DeepSeek, duplicate seq/terminal dedup', () => {
  const t = newTaskState('s-auth')
  assert.deepEqual(t.diagnostics, { entries: [], truncated: false })

  foldTask(t, ev(1, 1000, 'request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash', contextWindow: 128000 }))
  foldTask(t, ev(2, 1100, 'turn/start', { turn: 1 }))
  // Finish/error chunks carrying raw provider payloads must not become diagnostic rows.
  foldTask(t, ev(3, 1150, 'assistant/chunk', {
    turn: 1,
    step: 1,
    chunk: { type: 'finish', reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } } },
  }))
  const end = ev(4, 1200, 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } },
  })
  foldTask(t, end)
  foldTask(t, end) // identical replay (same seq)
  // Duplicated terminal with a different seq for the same turn must not produce a second failure row.
  foldTask(t, ev(5, 1250, 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } },
  }))

  assert.equal(t.diagnostics.truncated, false)
  assert.deepEqual(t.diagnostics.entries, [
    { seq: 2, at: 1100, turn: 1, kind: 'started' },
    { seq: 4, at: 1200, turn: 1, kind: 'failed', message: AUTH_MESSAGE, status: 401, code: 'AUTH' },
  ])
  assertNoSecrets(t.diagnostics)
  assert.ok(!JSON.stringify(t.diagnostics).includes('deepseek-official'))
  assert.ok(!JSON.stringify(t.diagnostics).includes('deepseek-v4-flash'))
})

test('projection: retries stay distinct turns; cancelled/completed map cleanly; sessions stay isolated', () => {
  const t1 = newTaskState('s-retries')
  foldTask(t1, ev(1, 10, 'request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash' }))
  foldTask(t1, ev(2, 20, 'turn/start', { turn: 1 }))
  foldTask(t1, ev(3, 30, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: RAW_MESSAGE_MARKER } } }))
  foldTask(t1, ev(4, 40, 'turn/start', { turn: 2 }))
  foldTask(t1, ev(5, 50, 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: RAW_MESSAGE_MARKER } } }))
  foldTask(t1, ev(6, 60, 'turn/start', { turn: 3 }))
  foldTask(t1, ev(7, 70, 'turn/end', { turn: 3, reason: { kind: 'completed' } }))
  foldTask(t1, ev(8, 80, 'turn/start', { turn: 4 }))
  foldTask(t1, ev(9, 90, 'turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } }))

  assert.deepEqual(t1.diagnostics.entries.map((e) => [e.turn, e.kind]), [
    [1, 'started'], [1, 'failed'], [2, 'started'], [2, 'failed'], [3, 'started'], [3, 'completed'], [4, 'started'], [4, 'cancelled'],
  ])
  const latestFailure = [...t1.diagnostics.entries].reverse().find((e) => e.kind === 'failed')
  assert.equal(latestFailure.turn, 2)
  assert.equal(latestFailure.message, AUTH_MESSAGE)
  assertNoSecrets(t1.diagnostics)

  const t2 = newTaskState('s-other')
  foldTask(t2, ev(1, 10, 'request/context', { provider: RAW_PROVIDER_MARKER, model: RAW_MODEL_MARKER }))
  foldTask(t2, ev(2, 20, 'turn/start', { turn: 1 }))
  foldTask(t2, ev(3, 30, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  assert.deepEqual(t2.diagnostics.entries.map((e) => e.kind), ['started', 'completed'])
  assert.equal(t2.id !== undefined, true)
  assertNoSecrets(t2.diagnostics)
  // Nothing from t2 leaks into t1 and vice versa.
  assert.equal(t1.diagnostics.entries.length, 8)
  assert.equal(t2.diagnostics.entries.length, 2)
})

test('projection: unknown provider/failure uses generic safe fallback; status bounded; code allowlisted', () => {
  const t = newTaskState('s-generic')
  foldTask(t, ev(1, 10, 'request/context', { provider: RAW_PROVIDER_MARKER, model: RAW_MODEL_MARKER }))
  foldTask(t, ev(2, 20, 'turn/start', { turn: 1 }))
  // AUTH/401 is only mapped to the DeepSeek explanation when the observed provider is deepseek-official.
  foldTask(t, ev(3, 30, 'turn/end', {
    turn: 1,
    reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } },
  }))
  foldTask(t, ev(4, 40, 'turn/start', { turn: 2 }))
  foldTask(t, ev(5, 50, 'turn/end', {
    turn: 2,
    reason: { kind: 'error', error: { code: `${RAW_CODE_MARKER}_${RAW_SECRET}`, status: 999, message: RAW_MESSAGE_MARKER } },
  }))
  foldTask(t, ev(6, 60, 'turn/start', { turn: 3 }))
  foldTask(t, ev(7, 70, 'turn/end', {
    turn: 3,
    reason: { kind: 'error', error: { code: 'SERVER', status: 503, message: `${RAW_MESSAGE_MARKER} Bearer ${RAW_SECRET}` } },
  }))
  foldTask(t, ev(8, 80, 'turn/start', { turn: 4 }))
  foldTask(t, ev(9, 90, 'turn/end', { turn: 4, reason: { kind: 'blocked' } }))

  const failures = t.diagnostics.entries.filter((e) => e.kind === 'failed')
  assert.equal(failures.length, 4)
  assert.deepEqual(failures[0], { seq: 3, at: 30, turn: 1, kind: 'failed', message: GENERIC_MESSAGE, status: 401, code: 'AUTH' })
  assert.deepEqual(failures[1], { seq: 5, at: 50, turn: 2, kind: 'failed', message: GENERIC_MESSAGE, code: 'UNKNOWN' })
  assert.equal('status' in failures[1], false)
  assert.deepEqual(failures[2], { seq: 7, at: 70, turn: 3, kind: 'failed', message: GENERIC_MESSAGE, status: 503, code: 'SERVER' })
  assert.deepEqual(failures[3], { seq: 9, at: 90, turn: 4, kind: 'failed', message: GENERIC_MESSAGE })
  assertNoSecrets(t.diagnostics)
  assert.ok(!JSON.stringify(t.diagnostics).includes(RAW_PROVIDER_MARKER))
  assert.ok(!JSON.stringify(t.diagnostics).includes(RAW_MODEL_MARKER))
})

test('projection: entries are bounded to latest 100 and truncation is reported; replay is deterministic', () => {
  const events = []
  let seq = 1
  for (let turn = 1; turn <= 60; turn++) {
    events.push(ev(seq++, 1000 + turn * 10, 'turn/start', { turn }))
    events.push(ev(seq++, 1001 + turn * 10, 'turn/end', { turn, reason: { kind: 'completed' } }))
  }
  const t1 = newTaskState('s-cap')
  for (const e of events) foldTask(t1, e)
  assert.equal(t1.diagnostics.entries.length, 100)
  assert.equal(t1.diagnostics.truncated, true)
  assert.equal(t1.diagnostics.entries[0].seq, events[events.length - 100].seq)
  assert.equal(t1.diagnostics.entries.at(-1).seq, events.at(-1).seq)

  const t2 = newTaskState('s-replay')
  for (const e of events) foldTask(t2, e)
  assert.deepEqual(t2.diagnostics, t1.diagnostics)

  const t3 = newTaskState('s-exact-100')
  for (const e of events.slice(0, 100)) foldTask(t3, e)
  assert.equal(t3.diagnostics.entries.length, 100)
  assert.equal(t3.diagnostics.truncated, false)
})

test('projection: provider hint survives replay merge but is never JSON-serialized', () => {
  const src = newTaskState('s-merge')
  foldTask(src, ev(1, 10, 'request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash' }))
  foldTask(src, ev(2, 20, 'turn/start', { turn: 1 }))
  const dst = newTaskState('s-merge')
  Object.assign(dst, src) // mirrors deepkode-persist startup merge
  foldTask(dst, ev(3, 30, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: RAW_MESSAGE_MARKER } } }))
  assert.equal(dst.diagnostics.entries.at(-1).message, AUTH_MESSAGE)
  assert.ok(!JSON.stringify(dst).includes('deepseek-official'))
})

test('projection: foldSession rebuilds diagnostics for registered sessions', () => {
  const p = newProjection()
  ensureProject(p, 'proj', 'Project', '/tmp/proj')
  ensureCard(p, 'proj', { id: 'card', title: 'c', description: '', kind: 'task', milestone: null, criteria: null, deps: [], created_at: 1 })
  registerSession(p, 's-fold', 'proj', 'card')
  foldSession(p, 's-fold', ev(1, 10, 'request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash' }))
  foldSession(p, 's-fold', ev(2, 20, 'turn/start', { turn: 1 }))
  foldSession(p, 's-fold', ev(3, 30, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: RAW_MESSAGE_MARKER } } }))
  const t = p.projects.proj.cards.card.executions['s-fold']
  assert.deepEqual(t.diagnostics.entries, [
    { seq: 2, at: 20, turn: 1, kind: 'started' },
    { seq: 3, at: 30, turn: 1, kind: 'failed', message: AUTH_MESSAGE, status: 401, code: 'AUTH' },
  ])
  assertNoSecrets(t.diagnostics)
})

// ---------- Persisted replay + authenticated REST ----------

const tmp = mkdtempSync(join(tmpdir(), 'hm-sessionlog-'))
const roots = join(tmp, 'roots')
const projDir = join(roots, 'proj')
const sessionsRoot = join(tmp, 'sessions')
const authFile = join(tmp, 'auth.json')
const handles = []

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function writeSessionJsonl(sid, cwd, createdAt, events) {
  const dir = join(sessionsRoot, sid)
  mkdirSync(dir, { recursive: true })
  const lines = [{ id: sid, cwd, createdAt }, ...events].map((v) => JSON.stringify(v))
  writeFileSync(join(dir, 'session.jsonl'), lines.join('\n') + '\n')
}

async function boot(port) {
  // The replay fixtures below use the legacy JSONL format. RC3 replay is covered by rc3/integration-rc3.mjs.
  const child = spawn('node', ['launcher.mjs', '--legacy'], {
    cwd: DSH,
    env: {
      ...process.env,
      DEEPKODE_PORT: String(port),
      DEEPKODE_DB: join(tmp, `db-${port}.sqlite`),
      DEEPKODE_SESSIONS_ROOT: sessionsRoot,
      DEEPKODE_AUTH_FILE: authFile,
      DEEPKODE_FS_ROOTS: roots,
      DEEPKODE_WEB_DIST: join(tmp, 'nodist'),
    },
    stdio: ['pipe', 'pipe', 'pipe'], // open stdin: the launcher exits on stdin EOF
  })
  let log = ''
  child.stdout.on('data', (d) => { log += d })
  child.stderr.on('data', (d) => { log += d })
  const handle = { child, port, log: () => log, base: `http://127.0.0.1:${port}` }
  handles.push(handle)
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`engine exited early (${child.exitCode}):\n${log}`)
    try { if ((await fetch(`${handle.base}/api/auth/status`)).ok) return handle } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`engine did not start:\n${log}`)
}

const stop = (s) => new Promise((r) => {
  if (s.child.exitCode !== null) return r()
  s.child.once('exit', r)
  s.child.kill('SIGTERM')
  setTimeout(() => s.child.kill('SIGKILL'), 5000).unref()
})

async function login(s) {
  const res = await fetch(`${s.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  })
  const cookie = (res.headers.getSetCookie?.() ?? [])[0]?.split(';')[0]
  assert.equal(res.status, 200)
  assert.ok(cookie)
  return cookie
}

const call = (s, path, cookie) => fetch(`${s.base}${path}`, { headers: cookie ? { cookie } : {} })

let main
let sidA
let sidB

before(async () => {
  mkdirSync(projDir, { recursive: true })
  mkdirSync(sessionsRoot, { recursive: true })
  await writeCredential(authFile, PASSWORD)
  sidA = 'session-auth-retries'
  sidB = 'session-generic-failure'

  const authEvents = [
    ev(1, 1000, 'request/context', { provider: 'deepseek-official', model: 'deepseek-v4-flash', contextWindow: 128000 }),
    ev(2, 1100, 'turn/start', { turn: 1 }),
    ev(3, 1200, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `401 Unauthorized ${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } } }),
    // Duplicate durable terminal row (same seq) must be ignored on replay.
    ev(3, 1200, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `401 Unauthorized ${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } } }),
    ev(4, 1300, 'turn/start', { turn: 2 }),
    // A streamed finish chunk carrying the raw payload must not become a diagnostic row.
    ev(5, 1350, 'assistant/chunk', {
      turn: 2,
      step: 1,
      chunk: { type: 'finish', reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } } },
    }),
    ev(6, 1400, 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: `401 Unauthorized ${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } } }),
    ev(7, 1500, 'turn/start', { turn: 3 }),
    ev(8, 1550, 'assistant/message', { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'done' }] } }),
    ev(9, 1600, 'turn/end', { turn: 3, reason: { kind: 'completed' } }),
  ]
  writeSessionJsonl(sidA, projDir, 100, authEvents)

  const genericEvents = [
    ev(1, 100, 'request/context', { provider: RAW_PROVIDER_MARKER, model: RAW_MODEL_MARKER }),
    ev(2, 110, 'turn/start', { turn: 1 }),
    ev(3, 120, 'turn/end', {
      turn: 1,
      reason: { kind: 'error', error: { code: `${RAW_CODE_MARKER}_${RAW_SECRET}`, status: 999, message: `${RAW_MESSAGE_MARKER} ${RAW_SECRET}` } },
    }),
  ]
  writeSessionJsonl(sidB, projDir, 200, genericEvents)

  const port = await freePort()
  main = await boot(port)
}, { timeout: 60_000 })

after(async () => {
  for (const s of handles) await stop(s)
  rmSync(tmp, { recursive: true, force: true })
})

test('persisted replay: authenticated REST TaskState includes safe diagnostics; signed-out reads stay 401', async () => {
  assert.equal((await call(main, `/api/tasks/${sidA}`)).status, 401)
  assert.equal((await call(main, `/api/chats/${sidA}`)).status, 401)
  assert.equal((await call(main, '/api/projects')).status, 401)

  const cookie = await login(main)
  const res = await call(main, `/api/tasks/${sidA}`, cookie)
  assert.equal(res.status, 200)
  const body = await res.json()

  assert.equal(body.id, sidA)
  assert.equal(body.recovered, true)
  assert.equal(body.status, 'Failed')
  assert.deepEqual(body.diagnostics, {
    entries: [
      { seq: 2, at: 1100, turn: 1, kind: 'started' },
      { seq: 3, at: 1200, turn: 1, kind: 'failed', message: AUTH_MESSAGE, status: 401, code: 'AUTH' },
      { seq: 4, at: 1300, turn: 2, kind: 'started' },
      { seq: 6, at: 1400, turn: 2, kind: 'failed', message: AUTH_MESSAGE, status: 401, code: 'AUTH' },
      { seq: 7, at: 1500, turn: 3, kind: 'started' },
      { seq: 9, at: 1600, turn: 3, kind: 'completed' },
    ],
    truncated: false,
  })
  assertNoSecrets(body.diagnostics)
  assert.ok(!JSON.stringify(body.diagnostics).includes('deepseek-official'))
  assert.ok(!JSON.stringify(body.diagnostics).includes('deepseek-v4-flash'))

  // Generic fallback session: no raw provider/model/error payload leaks.
  const genericBody = await (await call(main, `/api/tasks/${sidB}`, cookie)).json()
  assert.deepEqual(genericBody.diagnostics.entries, [
    { seq: 2, at: 110, turn: 1, kind: 'started' },
    { seq: 3, at: 120, turn: 1, kind: 'failed', message: GENERIC_MESSAGE, code: 'UNKNOWN' },
  ])
  assertNoSecrets(genericBody.diagnostics)
  assert.equal(genericBody.diagnostics.truncated, false)
})

test('persisted replay: project/card REST payload serializes the same diagnostics snapshot', async () => {
  const cookie = await login(main)
  const projects = await (await call(main, '/api/projects', cookie)).json()
  const project = projects.find((p) => p.path === projDir)
  assert.ok(project, 'project created from replayed session header cwd')
  const detail = await (await call(main, `/api/projects/${encodeURIComponent(project.id)}`, cookie)).json()
  const cards = Object.values(detail.cards)
  const cardA = cards.find((c) => c.executions?.[sidA])
  assert.ok(cardA, 'replayed session is serialized as a card execution')
  const t = cardA.executions[sidA]
  assert.deepEqual(t.diagnostics.entries.map((e) => [e.seq, e.turn, e.kind]), [
    [2, 1, 'started'], [3, 1, 'failed'], [4, 2, 'started'], [6, 2, 'failed'], [7, 3, 'started'], [9, 3, 'completed'],
  ])
  assertNoSecrets(t.diagnostics)
  assert.equal(basename(projDir), project.id)
})
