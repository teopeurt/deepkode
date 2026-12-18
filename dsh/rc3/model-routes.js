// [helmsman] RC3 authenticated model-selection routes (trial).
//
//   GET /api/models                         -> { models: [{ provider, model }] }
//   GET /api/sessions/:sid/model            -> { selected: { provider, model } | null }
//   PUT /api/sessions/:sid/model {provider,model} -> { selected: { provider, model } }
//
// Denial/auth is enforced by helmsman-auth's route gate. This plugin only answers
// for authenticated requests: it never returns credentials or provider endpoints,
// only configured provider/model identifiers from the DSH LLM catalog.
//
// Session checks are confined to projected sessions (helmsmanBoard projection).
// PUT only mutates a live agent; otherwise 409, never a silent switch report.
import { SessionId } from '@deepseek-ai/dsh-session'

export const name = 'helmsman-model-routes'
export const inject = ['webServer', 'llm', 'agents', 'helmsmanBoard', 'helmsmanTasks', 'sessionData']

const MAX_BODY = 4096
const MAX_ID_LEN = 256

const ERR_SESSION_NOT_FOUND = 'session not found'
const ERR_INVALID_REQUEST = 'invalid request'
const ERR_MODEL_NOT_CONFIGURED = 'model is not configured'
const ERR_SESSION_NOT_LIVE = 'session is not live'
const ERR_MODEL_SELECT_FAILED = 'model selection failed'
const ERR_MODELS_UNAVAILABLE = 'models unavailable'
const ERR_METHOD_NOT_ALLOWED = 'method not allowed'

function json(res, status, body, extra = {}) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', ...extra })
  res.end(JSON.stringify(body))
}

function pathOf(req) {
  try { return new URL(req.url ?? '/', 'http://x').pathname } catch { return null }
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0
    let tooBig = false
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) { tooBig = true; return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooBig || size === 0) return resolve({ ok: false })
      try {
        resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      } catch {
        resolve({ ok: false })
      }
    })
    req.on('error', () => resolve({ ok: false }))
  })
}

/** Strict selection body: exactly { provider, model } with non-empty, bounded strings. */
export function parseSelection(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  const keys = Object.keys(body)
  if (keys.length !== 2 || !keys.includes('provider') || !keys.includes('model')) return null
  const { provider, model } = body
  if (typeof provider !== 'string' || typeof model !== 'string') return null
  if (!provider || !model || provider.length > MAX_ID_LEN || model.length > MAX_ID_LEN) return null
  if (provider !== provider.trim() || model !== model.trim()) return null
  return { provider, model }
}

/** Detach the wire-safe selection (provider/model only; never adapter metadata or credentials). */
function toSelection(value) {
  if (!value || typeof value !== 'object') return null
  if (typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  if (!value.provider || !value.model) return null
  return { provider: value.provider, model: value.model }
}

function sameSelection(a, b) {
  return !!a && !!b && a.provider === b.provider && a.model === b.model
}

/** Resolve the projected container for a session; undefined when the session is not projected. */
function projectedTask(board, sid) {
  const proj = board?.projection
  if (!proj || !Object.prototype.hasOwnProperty.call(proj.sessionProject, sid)) return undefined
  const pid = proj.sessionProject[sid]
  const cardId = proj.sessionCard[sid]
  const project = proj.projects?.[pid]
  if (!project) return undefined
  return cardId ? project.cards?.[cardId]?.executions?.[sid] : project.chats?.[sid]
}

/** Parse the session id out of /api/sessions/:sid/model. */
function sessionOfPath(pathname) {
  const m = pathname.match(/^\/api\/sessions\/([^/]+)\/model$/)
  if (!m) return null
  try {
    const sid = decodeURIComponent(m[1])
    return sid && !sid.includes('/') ? sid : null
  } catch {
    return null
  }
}

/**
 * Durable selection for a projected session that is no longer live: fold the
 * persisted log the same way AgentModel does (pending selection, then last used
 * request header). Returns null when nothing was ever recorded.
 */
async function persistedSelection(ctx, sid) {
  try {
    const data = await ctx.sessionData.open(SessionId(sid), { mode: 'read' })
    const events = await data.readEvents()
    let lastUsed = null
    let pending = null
    for (const event of events) {
      if (event?.type === 'model/selection') {
        const selection = toSelection(event.data)
        if (selection) pending = selection
      } else if (event?.type === 'request/header') {
        const selection = toSelection(event.data?.header?.config)
        if (selection) {
          lastUsed = selection
          if (sameSelection(pending, selection)) pending = null
        }
      }
    }
    return pending ?? lastUsed ?? null
  } catch {
    return null
  }
}

export function apply(ctx) {
  const { webServer, llm, agents } = ctx
  const board = ctx.get('helmsmanBoard')
  const tasks = ctx.get('helmsmanTasks')

  // ---------- GET /api/models: configured DSH LLM routes/models only ----------
  webServer.register({
    kind: 'exact',
    path: '/api/models',
    handler: async (req, res) => {
      if (req.method !== 'GET') return json(res, 405, { error: ERR_METHOD_NOT_ALLOWED }, { allow: 'GET' })
      try {
        const models = []
        const seen = new Set()
        for (const provider of llm.listProviders()) {
          const providerId = provider?.id
          if (typeof providerId !== 'string' || !providerId) continue
          let catalog
          try {
            catalog = await llm.listModels(providerId)
          } catch {
            continue // one broken/unavailable provider must not expose raw errors or hide the rest
          }
          for (const entry of catalog ?? []) {
            const modelId = entry?.id
            if (typeof modelId !== 'string' || !modelId) continue
            if (entry.provider !== undefined && entry.provider !== providerId) continue
            const key = `${providerId}\u0000${modelId}`
            if (seen.has(key)) continue
            seen.add(key)
            models.push({ provider: providerId, model: modelId })
          }
        }
        return json(res, 200, { models })
      } catch {
        return json(res, 500, { error: ERR_MODELS_UNAVAILABLE })
      }
    },
  })

  // ---------- /api/sessions/:sid/model ----------
  webServer.register({
    kind: 'prefix',
    path: '/api/sessions',
    handler: async (req, res) => {
      const pathname = pathOf(req)
      const sid = pathname ? sessionOfPath(pathname) : null
      if (!sid) return json(res, 404, { error: 'not found' })

      if (req.method !== 'GET' && req.method !== 'PUT') {
        return json(res, 405, { error: ERR_METHOD_NOT_ALLOWED }, { allow: 'GET, PUT' })
      }

      // 404 unless this is a valid projected session.
      if (!projectedTask(board, sid)) return json(res, 404, { error: ERR_SESSION_NOT_FOUND })

      const live = agents.get(SessionId(sid))

      if (req.method === 'GET') {
        const selected = live ? toSelection(live.model?.current?.()) : await persistedSelection(ctx, sid)
        return json(res, 200, { selected })
      }

      // PUT: validate the body before any state or live-session decision.
      const parsed = await readJson(req)
      const selection = parsed.ok ? parseSelection(parsed.value) : null
      if (!selection) return json(res, 400, { error: ERR_INVALID_REQUEST })

      // Reject unconfigured provider/model pairs before touching a live agent.
      let configured = false
      try {
        configured = await llm.isModelInCatalog(selection.provider, selection.model)
      } catch {
        configured = false
      }
      if (!configured) return json(res, 400, { error: ERR_MODEL_NOT_CONFIGURED })

      if (!live) return json(res, 409, { error: ERR_SESSION_NOT_LIVE })

      try {
        const accepted = await tasks.selectModel(sid, selection)
        const reported = toSelection(accepted)
        // Re-read the live agent's own reader before claiming success.
        const current = toSelection(live.model?.current?.())
        if (!sameSelection(reported, selection) || !sameSelection(current, selection)) {
          return json(res, 500, { error: ERR_MODEL_SELECT_FAILED })
        }
        return json(res, 200, { selected: reported })
      } catch (error) {
        if (error?.code === 'SESSION_NOT_LIVE') return json(res, 409, { error: ERR_SESSION_NOT_LIVE })
        if (error?.code === 'MODEL_NOT_CONFIGURED') return json(res, 400, { error: ERR_MODEL_NOT_CONFIGURED })
        if (error?.code === 'MODEL_INVALID') return json(res, 400, { error: ERR_INVALID_REQUEST })
        return json(res, 500, { error: ERR_MODEL_SELECT_FAILED })
      }
    },
  })

  console.log('[helmsman-model-routes] registered: GET /api/models, GET|PUT /api/sessions/:sid/model')
}

export default { name, inject, apply }
