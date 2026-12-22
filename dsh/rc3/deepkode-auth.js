// [deepkode] Authentication gate for the engine's HTTP/WS/SSE surface.
//
// The dsh webserver has no auth of its own (route owners are expected to enforce policy), so this plugin wraps the
// webserver's route lookup (`match`), upgrade lookup (`upgrades.get`) and fallback seat. Every route registered by ANY
// plugin — before or after this one — is therefore gated; there is no per-handler opt-in to forget.
//
//   Credential : one owner password, stored as a scrypt hash in a mode-600 file (DEEPKODE_AUTH_FILE, default ./.deepkode-auth.json).
//                Create it with `node auth-setup.mjs`. No credential → the engine refuses to start (fail closed).
//   Session    : random 256-bit token in an HttpOnly cookie; only its SHA-256 is kept server-side (in memory).
//                Idle + absolute timeouts; logout (optionally "everywhere") closes that session's live WS/SSE streams.
//   CSRF       : state-changing requests and WS upgrades must be same-origin (Origin host == Host) or allow-listed
//                (DEEPKODE_ALLOWED_ORIGINS, comma separated); Sec-Fetch-Site: cross-site is rejected.
//   Brute force: exponential backoff per client address and globally. Behind the Vite proxy every request arrives from
//                loopback, so X-Forwarded-For is honoured ONLY when the TCP peer is loopback (last entry = our proxy's view).
import { scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, statSync, chmodSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

export const name = 'deepkode-auth'
export const inject = ['webServer', 'connection', 'connection.authentication']

const scryptAsync = promisify(scrypt)
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keylen: 64 }
const MIN_PASSWORD_LENGTH = 12
const COOKIE = 'deepkode_session'
const PUBLIC_PATHS = new Set(['/api/health', '/api/auth/login', '/api/auth/status', '/api/auth/logout'])
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

// ---------- credential store ----------

export function authFilePath() {
  return resolve(process.env.DEEPKODE_AUTH_FILE ?? resolve(process.cwd(), '.deepkode-auth.json'))
}

async function derive(password, salt, p) {
  return scryptAsync(password, salt, p.keylen, { N: p.N, r: p.r, p: p.p, maxmem: 128 * p.N * p.r * 2 })
}

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `password must be at least ${MIN_PASSWORD_LENGTH} characters`
  }
  if (password.length > 1024) return 'password too long'
  return null
}

/** Hash + write the credential file with mode 0600. Overwrites an existing credential (this is the "reset password" path). */
export async function writeCredential(file, password) {
  const bad = validatePassword(password)
  if (bad) throw new Error(bad)
  const salt = randomBytes(16)
  const hash = await derive(password, salt, SCRYPT)
  mkdirSync(dirname(file), { recursive: true })
  const body = JSON.stringify({ v: 1, algo: 'scrypt', ...SCRYPT, salt: salt.toString('base64'), hash: hash.toString('base64') })
  writeFileSync(file, body, { mode: 0o600 })
  chmodSync(file, 0o600) // writeFileSync's mode is ignored when the file already existed
}

function readCredential(file) {
  const mode = statSync(file).mode & 0o777
  if (mode & 0o077) {
    console.warn(`[deepkode-auth] ${file} was mode ${mode.toString(8)}; tightening to 600`)
    chmodSync(file, 0o600)
  }
  const c = JSON.parse(readFileSync(file, 'utf8'))
  if (c?.v !== 1 || c.algo !== 'scrypt' || !c.salt || !c.hash) throw new Error(`unreadable credential file ${file}`)
  return c
}

export async function verifyPassword(cred, password) {
  if (typeof password !== 'string' || password.length > 1024) return false
  const expected = Buffer.from(cred.hash, 'base64')
  const actual = await derive(password, Buffer.from(cred.salt, 'base64'), cred)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

// ---------- small helpers ----------

const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const isLoopback = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'

function parseCookies(header) {
  const out = {}
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

function clientIp(req) {
  const peer = req.socket?.remoteAddress ?? ''
  if (isLoopback(peer)) {
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    if (xff.length) return xff[xff.length - 1]
  }
  return peer || 'unknown'
}

function isSecureRequest(req) {
  if (req.socket?.encrypted) return true
  return isLoopback(req.socket?.remoteAddress ?? '') && req.headers['x-forwarded-proto'] === 'https'
}

function setSecurityHeaders(res, pathname) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  if (pathname.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store')
}

function sendJson(res, code, body, extra = {}) {
  if (res.headersSent) return
  res.writeHead(code, { 'content-type': 'application/json', ...extra })
  res.end(JSON.stringify(body))
}

function readJsonBody(req, limit = 4096) {
  return new Promise((resolveBody, reject) => {
    let buf = ''
    req.on('data', (c) => { buf += c; if (buf.length > limit) { reject(new Error('body too large')); req.destroy() } })
    req.on('end', () => { try { resolveBody(buf ? JSON.parse(buf) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
}

// ---------- plugin ----------

export async function apply(ctx, { localMode = false } = {}) {
  const { webServer } = ctx
  const isLoopback = (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  const localOnlyOk = (req) => {
    if (!isLoopback(req.socket?.remoteAddress)) return false
    if (['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'].some((name) => req.headers?.[name] !== undefined)) return false
    const host = req.headers?.host
    if (typeof host !== 'string') return false
    let parsed
    try { parsed = new URL(`http://${host}`) } catch { return false }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return false
    const port = parsed.port ? Number(parsed.port) : 80
    return Number.isInteger(port) && port === req.socket?.localPort
  }

  // Credential: fail closed. DEEPKODE_PASSWORD may bootstrap a missing file, and is scrubbed from the environment either way
  // so agent tasks (which run bash and inherit our env) never see it.
  const file = authFilePath()
  const bootstrapPassword = process.env.DEEPKODE_PASSWORD
  delete process.env.DEEPKODE_PASSWORD
  if (!existsSync(file)) {
    if (!bootstrapPassword) {
      throw new Error(`[deepkode-auth] no credential at ${file}. Run \`node auth-setup.mjs\` in dsh/ (or set DEEPKODE_AUTH_FILE), then start the engine again.`)
    }
    await writeCredential(file, bootstrapPassword)
    console.log(`[deepkode-auth] credential created at ${file} from DEEPKODE_PASSWORD`)
  } else if (bootstrapPassword) {
    console.warn('[deepkode-auth] DEEPKODE_PASSWORD ignored: a credential file already exists (re-run auth-setup.mjs to change it)')
  }
  const cred = readCredential(file)

  const IDLE_MS = Number(process.env.DEEPKODE_SESSION_IDLE_MS ?? 12 * 3600_000)
  const ABS_MS = Number(process.env.DEEPKODE_SESSION_MAX_MS ?? 7 * 24 * 3600_000)
  const allowedOrigins = new Set(String(process.env.DEEPKODE_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean))

  /** key(sha256 of token) → { created, last, streams:Set<() => void> } */
  const sessions = new Map()

  const closeStreams = (s) => { for (const close of [...s.streams]) { try { close() } catch { /* ignore */ } } s.streams.clear() }
  const revoke = (key) => { const s = sessions.get(key); if (s) { sessions.delete(key); closeStreams(s); void s.peer?.dispose().catch(() => undefined) } }
  const expired = (s, now) => now - s.last > IDLE_MS || now - s.created > ABS_MS

  function sessionOf(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE]
    if (!token || token.length > 128) return null
    const key = sha256(token)
    const s = sessions.get(key)
    if (!s) return null
    const now = Date.now()
    if (expired(s, now)) { revoke(key); return null }
    s.last = now
    return { key, s }
  }

  ctx.effect(() => ctx.connection.authentication.register({
    authenticate(request) {
      const cookie = request.headers instanceof Headers ? request.headers.get('cookie') : request.headers.cookie
      const session = typeof cookie === 'string' ? sessionOf({ headers: { cookie } }) : null
      if (!session) return undefined
      return session.s.peer ??= ctx.connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' })
    },
  }), 'deepkode-auth.rc3-provider')

  const sweeper = setInterval(() => {
    const now = Date.now()
    for (const [key, s] of sessions) if (expired(s, now)) revoke(key)
  }, Math.min(30_000, Math.max(250, IDLE_MS / 4)))
  sweeper.unref?.()
  ctx.effect(() => () => { clearInterval(sweeper); for (const k of [...sessions.keys()]) revoke(k) }, 'deepkode-auth.sessions')

  // Login throttling: exponential backoff after 5 failures, tracked per client address and globally.
  const buckets = new Map()
  const DECAY_MS = 15 * 60_000
  function bucket(key) {
    const now = Date.now()
    let b = buckets.get(key)
    if (!b || now - b.last > DECAY_MS) { b = { fails: 0, until: 0, last: now }; buckets.set(key, b) }
    if (buckets.size > 10_000) for (const [k, v] of buckets) if (now - v.last > DECAY_MS) buckets.delete(k)
    return b
  }
  const retryAfterMs = (ip) => {
    const now = Date.now()
    return Math.max(bucket(`ip:${ip}`).until - now, bucket('global').until - now, 0)
  }
  function recordFailure(ip) {
    const now = Date.now()
    for (const [key, threshold] of [[`ip:${ip}`, 5], ['global', 25]]) {
      const b = bucket(key)
      b.fails += 1
      b.last = now
      if (b.fails >= threshold) b.until = now + Math.min(DECAY_MS, 2000 * 2 ** (b.fails - threshold))
    }
  }

  /** Same-origin (Origin host == Host) or allow-listed. Missing Origin = non-browser client, which can't carry a victim's cookie. */
  function originOk(req) {
    const origin = req.headers.origin
    if (origin === undefined) return req.headers['sec-fetch-site'] !== 'cross-site'
    if (allowedOrigins.has(origin)) return true
    if (req.headers['sec-fetch-site'] === 'cross-site') return false
    try { return new URL(origin).host === req.headers.host } catch { return false }
  }

  const pathOf = (req) => new URL(req.url ?? '/', 'http://x').pathname
  // RC3 can reject a request before its route handler runs. Apply headers
  // outside admission as well, so signed-out responses get the same protections.
  ctx.on('webserver/request', (req, res, next) => {
    setSecurityHeaders(res, pathOf(req))
    if (localMode && !localOnlyOk(req)) return sendJson(res, 403, { error: 'local mode accepts direct loopback requests only' })
    return next()
  })

  // ---------- gate: HTTP routes ----------
  const wrapped = new WeakMap()
  const gate = (route) => {
    let w = wrapped.get(route)
    if (w) return w
    w = {
      ...route,
      auth: PUBLIC_PATHS.has(route.path) && route.kind === 'exact' ? 'anonymous' : 'required',
      handler: async (req, res, peer) => {
        const pathname = pathOf(req)
        setSecurityHeaders(res, pathname)
        if (localMode && !localOnlyOk(req)) return sendJson(res, 403, { error: 'local mode accepts direct loopback requests only' })
        const unsafe = !SAFE_METHODS.has(req.method ?? 'GET')
        if (unsafe && !originOk(req)) return sendJson(res, 403, { error: 'cross-origin request refused' })
        if (!PUBLIC_PATHS.has(pathname)) {
          const sess = sessionOf(req)
          if (!sess) return sendJson(res, 401, { error: 'authentication required' })
          if (pathname === '/api/events') { // SSE: tie the stream's lifetime to the session
            const close = () => res.destroy()
            sess.s.streams.add(close)
            res.on('close', () => sess.s.streams.delete(close))
          }
        }
        return route.handler(req, res, peer)
      },
    }
    wrapped.set(route, w)
    return w
  }
  const origMatch = webServer.match.bind(webServer)
  webServer.match = (pathname) => { const r = origMatch(pathname); return r === undefined ? r : gate(r) }

  // ---------- gate: WebSocket upgrades ----------
  const wrappedUp = new WeakMap()
  const origUpGet = webServer.upgrades.get.bind(webServer.upgrades)
  const reject = (socket, code, text) => {
    try { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) } catch { /* ignore */ }
    socket.destroy()
  }
  webServer.upgrades.get = (p) => {
    const route = origUpGet(p)
    if (route === undefined) return route
    let w = wrappedUp.get(route)
    if (!w) {
      w = {
        ...route,
        handler: (req, socket, head, peer) => {
          if (localMode && !localOnlyOk(req)) return reject(socket, 403, 'Forbidden')
          if (!originOk(req)) return reject(socket, 403, 'Forbidden')
          const sess = sessionOf(req)
          if (!sess) return reject(socket, 401, 'Unauthorized')
          const close = () => socket.destroy()
          sess.s.streams.add(close)
          socket.once('close', () => sess.s.streams.delete(close))
          return route.handler(req, socket, head, peer)
        },
      }
      wrappedUp.set(route, w)
    }
    return w
  }

  // ---------- fallback seat (static SPA): public assets, but still gets security headers ----------
  let fallback = webServer.fallback
  Object.defineProperty(webServer, 'fallback', {
    configurable: true,
    get: () => fallback && ({ ...fallback, auth: 'anonymous', handler: (req, res) => { setSecurityHeaders(res, pathOf(req)); if (localMode && !localOnlyOk(req)) return sendJson(res, 403, { error: 'local mode accepts direct loopback requests only' }); return fallback.handler(req, res) } }),
    set: (v) => { fallback = v },
  })

  // ---------- auth routes ----------
  const cookieHeader = (req, token, maxAgeS) => [
    `${COOKIE}=${token}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${maxAgeS}`,
    ...(isSecureRequest(req) ? ['Secure'] : []),
  ].join('; ')

  webServer.register({
    kind: 'exact',
    path: '/api/auth/status',
    handler: (req, res) => sendJson(res, 200, { authenticated: sessionOf(req) !== null }),
  })

  // Authenticated capability metadata; no filesystem paths or server details.
  webServer.register({
    kind: 'exact',
    path: '/api/local-mode',
    handler: (_req, res) => sendJson(res, 200, { enabled: localMode }),
  })

  webServer.register({
    kind: 'exact',
    path: '/api/auth/login',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
      const ip = clientIp(req)
      const wait = retryAfterMs(ip)
      if (wait > 0) {
        console.warn(`[deepkode-auth] login throttled ip=${ip}`)
        return sendJson(res, 429, { error: 'too many attempts' }, { 'retry-after': String(Math.ceil(wait / 1000)) })
      }
      let body
      try { body = await readJsonBody(req) } catch { return sendJson(res, 400, { error: 'invalid body' }) }
      if (await verifyPassword(cred, body?.password)) {
        bucket(`ip:${ip}`).fails = 0
        const token = randomBytes(32).toString('base64url')
        const now = Date.now()
        sessions.set(sha256(token), { created: now, last: now, streams: new Set() })
        console.log(`[deepkode-auth] login ok ip=${ip}`)
        return sendJson(res, 200, { ok: true }, { 'set-cookie': cookieHeader(req, token, Math.floor(ABS_MS / 1000)) })
      }
      recordFailure(ip)
      console.warn(`[deepkode-auth] login failed ip=${ip}`)
      return sendJson(res, 401, { error: 'invalid credentials' })
    },
  })

  webServer.register({
    kind: 'exact',
    path: '/api/auth/logout',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
      let body = {}
      try { body = await readJsonBody(req) } catch { /* treat as plain logout */ }
      const sess = sessionOf(req)
      if (sess) {
        if (body?.all === true) for (const k of [...sessions.keys()]) revoke(k)
        else revoke(sess.key)
      }
      return sendJson(res, 200, { ok: true }, { 'set-cookie': cookieHeader(req, '', 0) })
    },
  })

  console.log(`[deepkode-auth] gate active: all routes require a session except ${[...PUBLIC_PATHS].join(' ')}`)
}

export default { name, inject, apply }
