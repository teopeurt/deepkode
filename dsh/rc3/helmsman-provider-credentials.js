import { credentialRef } from '@deepseek-ai/dsh-credentials'

export const name = 'helmsman-provider-credentials'
export const inject = ['webServer', 'credentials']
export const KEY_PROVIDERS = Object.freeze({
  deepseek: { label: 'DeepSeek', ref: 'DEEPSEEK_API_KEY' },
  openai: { label: 'OpenAI', ref: 'OPENAI_API_KEY' },
  anthropic: { label: 'Anthropic', ref: 'ANTHROPIC_API_KEY' },
})

export function apply(ctx) {
  const { webServer, credentials } = ctx
  webServer.register({ kind: 'prefix', path: '/api/provider-credentials', async handler(req, res, peer) {
    const reply = (code, payload) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    if (peer?.principal.kind !== 'owner') return reply(403, { error: 'owner required' })
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/api/provider-credentials' && req.method === 'GET') {
      return reply(200, { providers: Object.entries(KEY_PROVIDERS).map(([id, { label }]) => ({ id, label })) })
    }
    const id = /^\/api\/provider-credentials\/([a-z]+)$/.exec(path)?.[1]
    if (!id || !Object.hasOwn(KEY_PROVIDERS, id)) return reply(404, { error: 'unknown credential provider' })
    const ref = credentialRef(KEY_PROVIDERS[id].ref)
    if (req.method !== 'GET' && req.method !== 'PUT') return reply(405, { error: 'method not allowed' })
    if (req.method === 'PUT') {
      if (!req.headers.origin || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
        return reply(400, { error: 'same-origin JSON request required' })
      }
      let body
      try {
        const parts = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size <= 4096) parts.push(chunk)
        }
        if (size > 4096) return reply(413, { error: 'request too large' })
        body = JSON.parse(Buffer.concat(parts).toString('utf8'))
      } catch { return reply(400, { error: 'invalid request' }) }
      if (!body || Object.keys(body).length !== 1 || typeof body.apiKey !== 'string' || !/^[!-~]{8,512}$/.test(body.apiKey)) {
        return reply(400, { error: 'Enter a valid API key without spaces.' })
      }
      try { await credentials.set(ref, body.apiKey) }
      catch { return reply(503, { error: 'Could not save the key.' }) }
    }
    try {
      const status = await credentials.describe(ref)
      return reply(200, { configured: status.configured === true })
    } catch { return reply(503, { error: 'Could not read credential status.' }) }
  } })
}
