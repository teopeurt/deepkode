// Deepkode FlowKit activity callback bridge (plan Task 4).
//
// Listens on an owner-only Unix socket and serves newline-delimited JSON
// activity requests coming from the FlowKit Elixir executor's
// `RemoteActivity` client. Protocol per spec §5:
//
//   request:  {"v":1,"token":"...","context":{...},"handler":"...","input":{}}
//   response: {"ok":true,"output":{}} | {"ok":false,"error":"...","retryable":false}
//
// One request/response pair per connection. Requests are capped at 1 MiB
// per line. The shared callback token is compared in constant time by
// hashing both sides with SHA-256 and timing-safe comparing the digests.
// Tokens are never logged.

import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, timingSafeEqual } from 'node:crypto'

const MAX_LINE_BYTES = 1024 * 1024 // 1 MiB

export function createFlowkitActivityBridge({ socketPath, token, handlers, timeoutMs = 1_800_000 }) {
  if (!socketPath || typeof socketPath !== 'string') throw new Error('socketPath is required')
  if (!token) throw new Error('token is required')
  if (timeoutMs == null || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be a positive number')

  const activityHandlers = handlers ?? {}
  const expectedTokenDigest = createHash('sha256').update(String(token)).digest()
  const connections = new Set()

  let server = null
  let running = false

  function ensurePrivateDir() {
    const dir = path.dirname(socketPath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
  }

  function sendLine(socket, payload) {
    return new Promise((resolve) => {
      socket.write(JSON.stringify(payload) + '\n', () => resolve())
    })
  }

  function closeSocket(socket) {
    // destroySoon flushes the queued response line, then closes both sides.
    socket.destroySoon()
  }

  async function handleConnection(socket) {
    connections.add(socket)
    socket.on('error', () => {}) // client resets after reading its single response
    socket.on('close', () => {
      connections.delete(socket)
    })

    let buffer = Buffer.alloc(0)
    let responded = false

    const finish = async (payload) => {
      if (responded) return
      responded = true
      await sendLine(socket, payload)
      closeSocket(socket)
    }

    socket.on('data', (chunk) => {
      if (responded) {
        // one request/response per connection: extra bytes are a protocol error
        socket.destroy()
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_LINE_BYTES) {
        void finish({ ok: false, error: 'request line exceeds the 1 MiB limit', retryable: false })
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      const line = buffer.subarray(0, newline).toString('utf8').trim()
      buffer = Buffer.alloc(0)
      void handleRequestLine(socket, line, finish)
    })
  }

  async function handleRequestLine(socket, line, finish) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      await finish({ ok: false, error: 'malformed request: invalid JSON', retryable: false })
      return
    }
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      await finish({ ok: false, error: 'malformed request: expected a JSON object', retryable: false })
      return
    }

    const actualTokenDigest = createHash('sha256').update(String(request.token ?? '')).digest()
    if (!timingSafeEqual(expectedTokenDigest, actualTokenDigest)) {
      await finish({ ok: false, error: 'unauthorized: token mismatch', retryable: false })
      return
    }
    if (request.v !== 1) {
      await finish({ ok: false, error: 'unsupported request version', retryable: false })
      return
    }

    const handlerName = request.handler
    if (typeof handlerName !== 'string' || typeof activityHandlers[handlerName] !== 'function') {
      await finish({ ok: false, error: `unknown handler: ${String(handlerName)}`, retryable: false })
      return
    }

    const deadline = setTimeout(() => {
      void finish({ ok: false, error: 'activity handler timed out', retryable: true })
    }, timeoutMs)
    deadline.unref?.()
    try {
      const result = await activityHandlers[handlerName]({ context: request.context ?? {}, input: request.input ?? {} })
      if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        await finish({ ok: false, error: 'invalid activity handler result', retryable: false })
      } else if (result.ok) {
        await finish({ ok: true, output: result.output ?? null })
      } else {
        await finish({
          ok: false,
          error: String(result.error ?? 'activity failed'),
          retryable: result.retryable !== false,
        })
      }
    } catch (error) {
      await finish({
        ok: false,
        error: error?.message ?? 'activity handler failed',
        retryable: error?.retryable !== false,
      })
    } finally {
      clearTimeout(deadline)
    }
  }

  return {
    async start() {
      if (running) throw new Error('activity bridge already started')
      ensurePrivateDir()
      // remove a stale socket file left behind by a previous process
      try {
        fs.unlinkSync(socketPath)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      const listening = new Promise((resolve, reject) => {
        const onError = (error) => reject(error)
        server = net.createServer((socket) => void handleConnection(socket))
        server.once('error', onError)
        server.listen(socketPath, () => {
          server.removeListener('error', onError)
          server.on('error', () => {}) // keep stray accept/reset errors from crashing the process
          try {
            fs.chmodSync(socketPath, 0o600)
          } catch {
            // socket already gone (server stopping); stop() will handle cleanup
          }
          resolve()
        })
      })
      await listening
      running = true
    },

    async stop() {
      if (!server) return
      running = false
      for (const socket of connections) socket.destroy()
      connections.clear()
      await new Promise((resolve) => {
        server.close(() => resolve())
      })
      server = null
      try {
        fs.unlinkSync(socketPath)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    },

    address() {
      return socketPath
    },
  }
}
