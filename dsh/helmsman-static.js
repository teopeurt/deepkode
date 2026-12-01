// [helmsman] Static SPA host: serves the built web/dist from the engine (same origin as /api, so session cookies work without a
// dev proxy). Takes the webserver's single fallback seat; unmatched /api/* is a JSON 404, never the SPA shell.
// The files are public by design — the gate in helmsman-auth.js protects /api. Skipped when web/dist does not exist (dev uses Vite).
import { existsSync, realpathSync, statSync, createReadStream } from 'node:fs'
import { extname, resolve, sep } from 'node:path'

export const name = 'helmsman-static'
export const inject = ['webServer']

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json',
}
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"

export function apply(ctx) {
  const { webServer } = ctx
  const dist = resolve(process.env.HELMSMAN_WEB_DIST ?? resolve(import.meta.dirname, '../web/dist'))
  if (!existsSync(resolve(dist, 'index.html'))) {
    console.log(`[helmsman-static] ${dist} not built (run \`pnpm build\` in web/) — static hosting skipped`)
    return
  }
  const root = realpathSync(dist)

  webServer.registerFallback((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end('{"error":"not found"}')
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end() }

    let target
    try { target = decodeURIComponent(pathname) } catch { res.writeHead(400); return res.end() }
    if (target.includes('\0')) { res.writeHead(400); return res.end() }

    let file = resolve(root, '.' + target)
    let isIndex = false
    try {
      file = realpathSync(file)
      if (!(file === root || file.startsWith(root + sep)) || !statSync(file).isFile()) throw new Error('outside')
    } catch {
      // SPA route (no such file, or escape attempt) → index.html
      file = resolve(root, 'index.html')
      isIndex = true
    }
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
    const headers = { 'content-type': type, 'content-length': statSync(file).size }
    if (isIndex || file.endsWith('index.html')) { headers['cache-control'] = 'no-cache'; headers['content-security-policy'] = CSP }
    else if (target.startsWith('/assets/')) headers['cache-control'] = 'public, max-age=31536000, immutable'
    res.writeHead(200, headers)
    if (req.method === 'HEAD') return res.end()
    createReadStream(file).pipe(res)
  })
  console.log(`[helmsman-static] serving ${root}`)
}

export default { name, inject, apply }
