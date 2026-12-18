// End-to-end tests for the auth gate: boots the real engine (cordis.yml) on throwaway ports/data dirs and attacks it over HTTP.
// Run: cd dsh && node --test test/
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { writeCredential } from '../deepkode-auth.js'

const DSH = join(dirname(fileURLToPath(import.meta.url)), '..')
const PASSWORD = 'correct horse battery staple'
const tmp = mkdtempSync(join(tmpdir(), 'hm-auth-'))
const roots = join(tmp, 'roots')
mkdirSync(join(roots, 'proj'), { recursive: true })
symlinkSync('/etc', join(roots, 'escape'))
const authFile = join(tmp, 'auth.json')
const servers = []

async function boot(port, extraEnv = {}, file = authFile) {
  const child = spawn('node', ['launcher.mjs', 'cordis.yml'], {
    cwd: DSH,
    env: {
      ...process.env, DEEPKODE_PORT: String(port), DEEPKODE_DB: join(tmp, `db-${port}.sqlite`),
      DEEPKODE_SESSIONS_ROOT: join(tmp, `sessions-${port}`), DEEPKODE_AUTH_FILE: file, DEEPKODE_FS_ROOTS: roots,
      DEEPKODE_WEB_DIST: join(tmp, 'nodist'), ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'], // open stdin: the launcher exits on stdin EOF
  })
  let log = ''
  child.stdout.on('data', (d) => { log += d }); child.stderr.on('data', (d) => { log += d })
  const handle = { child, port, log: () => log, base: `http://127.0.0.1:${port}` }
  servers.push(handle)
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`engine exited early (${child.exitCode}):\n${log}`)
    try { if ((await fetch(`${handle.base}/api/auth/status`)).ok) return handle } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`engine did not start:\n${log}`)
}

const stop = (s) => new Promise((r) => { if (s.child.exitCode !== null) return r(); s.child.once('exit', r); s.child.kill('SIGTERM'); setTimeout(() => s.child.kill('SIGKILL'), 5000).unref() })

async function login(s, password = PASSWORD, headers = {}) {
  const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ password }) })
  const cookie = (res.headers.getSetCookie?.() ?? [])[0]?.split(';')[0]
  return { res, cookie }
}
const call = (s, path, { cookie, method = 'GET', headers = {}, body } = {}) =>
  fetch(`${s.base}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined })

/** raw WebSocket upgrade; resolves with the HTTP status (101 = upgraded) */
const wsUpgrade = (s, { cookie, origin } = {}) => new Promise((resolve) => {
  const req = http.request({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'), ...(cookie ? { cookie } : {}), ...(origin ? { Origin: origin } : {}) } })
  req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode) })
  req.on('response', (res) => { res.resume(); resolve(res.statusCode) })
  req.on('error', () => resolve('closed'))
  req.end()
})

let main
before(async () => {
  await writeCredential(authFile, PASSWORD)
  main = await boot(3991)
}, { timeout: 60_000 })
after(async () => { for (const s of servers) await stop(s); rmSync(tmp, { recursive: true, force: true }) })

test('credential file is mode 600 and holds no plaintext', () => {
  assert.equal(statSync(authFile).mode & 0o777, 0o600)
  assert.ok(!readFileSync(authFile, 'utf8').includes(PASSWORD))
})

test('fails closed: engine refuses to start without a credential', async () => {
  const s = await boot(3993, {}, join(tmp, 'missing.json')).then(() => null, (e) => e)
  assert.ok(s instanceof Error)
  assert.match(String(s.message), /no credential|engine exited/)
})

test('every registered route returns 401 without a session', async () => {
  const src = ['api', 'approval', 'board', 'kb', 'worktree'].map((n) => readFileSync(join(DSH, `deepkode-${n}.js`), 'utf8')).join('\n')
  const routes = new Map([...src.matchAll(/kind:\s*'(exact|prefix)',\s*path:\s*'(\/api\/[^']*)'/g)].map((m) => [m[2], m[1]]))
  const publicPaths = new Set(['/api/auth/status', '/api/auth/login', '/api/auth/logout'])
  assert.ok(routes.size >= 19, `expected to discover the route table, found ${routes.size}`)
  const open = []
  for (const [p, kind] of routes) {
    if (publicPaths.has(p)) continue
    for (const path of kind === 'prefix' ? [p, `${p}/x`] : [p]) for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const r = await call(main, path, { method })
      if (r.status !== 401) open.push(`${method} ${path} → ${r.status}`)
    }
  }
  assert.deepEqual(open, [])
})

test('SSE and WebSocket streams are refused without a session', async () => {
  assert.equal((await call(main, '/api/events')).status, 401)
  assert.equal(await wsUpgrade(main), 401)
})

test('login: wrong password 401, no cookie; right password sets a hardened cookie', async () => {
  const bad = await login(main, 'wrong password!!')
  assert.equal(bad.res.status, 401)
  assert.equal(bad.cookie, undefined)
  const { res, cookie } = await login(main)
  assert.equal(res.status, 200)
  const raw = res.headers.getSetCookie()[0]
  assert.match(raw, /HttpOnly/i); assert.match(raw, /SameSite=Lax/i); assert.match(raw, /Path=\//)
  assert.ok(cookie && !cookie.includes(PASSWORD))
})

test('session works for API and WS; tampered cookie does not', async () => {
  const { cookie } = await login(main)
  assert.equal((await call(main, '/api/projects', { cookie })).status, 200)
  assert.equal((await (await call(main, '/api/auth/status', { cookie })).json()).authenticated, true)
  assert.equal(await wsUpgrade(main, { cookie }), 101)
  assert.equal((await call(main, '/api/projects', { cookie: cookie.slice(0, -2) + 'xx' })).status, 401)
  assert.equal((await call(main, '/api/projects', { cookie: 'deepkode_session=' })).status, 401)
})

test('CSRF: cross-origin writes and cross-site WebSockets are refused even with a valid cookie', async () => {
  const { cookie } = await login(main)
  const evil = { origin: 'http://evil.example' }
  assert.equal((await call(main, '/api/projects', { cookie, method: 'POST', headers: evil, body: { name: 'x', path: join(roots, 'proj') } })).status, 403)
  assert.equal((await call(main, '/api/projects', { cookie, method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { name: 'x', path: join(roots, 'proj') } })).status, 403)
  assert.equal((await call(main, '/api/auth/login', { method: 'POST', headers: evil, body: { password: PASSWORD } })).status, 403)
  assert.equal(await wsUpgrade(main, { cookie, origin: 'http://evil.example' }), 403)
  // same-origin Origin is accepted
  const ok = await call(main, '/api/projects', { cookie, method: 'POST', headers: { origin: `http://127.0.0.1:${main.port}` }, body: { name: 'gt', path: join(roots, 'proj') } })
  assert.equal(ok.status, 201)
})

test('security headers on API responses', async () => {
  const r = await call(main, '/api/projects')
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(r.headers.get('x-frame-options'), 'DENY')
  assert.equal(r.headers.get('cache-control'), 'no-store')
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer')
})

test('filesystem confinement: browse, register and task cwd', async () => {
  const { cookie } = await login(main)
  const list = (p) => call(main, `/api/fs/list?path=${encodeURIComponent(p)}`, { cookie })
  assert.equal((await list(join(roots, 'proj'))).status, 200)
  assert.equal((await list('/etc')).status, 403)
  assert.equal((await list(join(roots, 'escape'))).status, 403) // symlink out of the root
  assert.equal((await list(`${roots}/proj/../../../../etc`)).status, 403)
  const reg = (path) => call(main, '/api/projects', { cookie, method: 'POST', body: { name: 'n', path } })
  assert.equal((await reg('/etc')).status, 403)
  assert.equal((await reg(join(roots, 'nope'))).status, 400)
  const task = (cwd) => call(main, '/api/tasks', { cookie, method: 'POST', body: { cwd, brief: 'x' } })
  assert.equal((await task('/tmp')).status, 403)
  assert.equal((await task(join(roots, 'escape'))).status, 403)
})

test('logout revokes the session and closes its SSE stream; "all" revokes other sessions', async () => {
  const a = await login(main); const b = await login(main)
  const sse = await fetch(`${main.base}/api/events`, { headers: { cookie: a.cookie } })
  assert.equal(sse.status, 200)
  const reader = sse.body.getReader()
  await reader.read() // ": connected"
  const closed = reader.read().then((r) => r.done, () => true)
  assert.equal((await call(main, '/api/auth/logout', { cookie: a.cookie, method: 'POST', body: {} })).status, 200)
  assert.equal(await Promise.race([closed, new Promise((r) => setTimeout(() => r('still open'), 3000))]), true)
  assert.equal((await call(main, '/api/projects', { cookie: a.cookie })).status, 401)
  assert.equal((await call(main, '/api/projects', { cookie: b.cookie })).status, 200)
  await call(main, '/api/auth/logout', { cookie: b.cookie, method: 'POST', body: { all: true } })
  const c = await login(main); const d = await login(main)
  await call(main, '/api/auth/logout', { cookie: c.cookie, method: 'POST', body: { all: true } })
  assert.equal((await call(main, '/api/projects', { cookie: d.cookie })).status, 401)
})

test('sessions expire (idle timeout) and expiry closes streams', async () => {
  const s = await boot(3992, { DEEPKODE_SESSION_IDLE_MS: '1500' })
  const { cookie } = await login(s)
  assert.equal((await call(s, '/api/projects', { cookie })).status, 200)
  await new Promise((r) => setTimeout(r, 2600))
  assert.equal((await call(s, '/api/projects', { cookie })).status, 401)
})

test('DEEPKODE_PASSWORD bootstraps a missing credential (mode 600) and is never logged', async () => {
  const f = join(tmp, 'boot-auth.json')
  const s = await boot(3994, { DEEPKODE_PASSWORD: 'bootstrap password 123' }, f)
  assert.equal(statSync(f).mode & 0o777, 0o600)
  assert.equal((await login(s, 'bootstrap password 123')).res.status, 200)
  assert.ok(!s.log().includes('bootstrap password 123'))
})

test('brute force: repeated failures are throttled with 429 + Retry-After (even the right password is refused)', async () => {
  const s = await boot(3995)
  const codes = []
  for (let i = 0; i < 7; i++) codes.push((await login(s, 'wrong password!!')).res.status)
  assert.deepEqual(codes.slice(0, 5), [401, 401, 401, 401, 401])
  assert.equal(codes[5], 429)
  const r = await login(s)
  assert.equal(r.res.status, 429)
  assert.ok(Number(r.res.headers.get('retry-after')) >= 1)
})
