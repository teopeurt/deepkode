// Per-card file tools and the single-writer lease for local directory mode.
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const MAX_PATHS = 100
const MAX_DIFF = 16 * 1024
const MAX_TOTAL = 64 * 1024

const codeError = (message, code) => Object.assign(new Error(message), { code })

export class LocalRunState {
  constructor({ storage, getBoard }) {
    this.storage = storage
    this.getBoard = getBoard
    this.active = new Map()
    this.tokens = new Map()
  }

  acquire(workspace, sid) {
    this.assertAvailable(workspace)
    const token = Symbol('local-workspace-lease')
    this.active.set(workspace, { sid, token })
    this.tokens.set(sid, token)
    return token
  }

  assertAvailable(workspace) {
    for (const [path, holder] of this.active) {
      if (path === workspace || path.startsWith(workspace + '/') || workspace.startsWith(path + '/')) {
        throw codeError(`Workspace is busy with ${holder.sid.slice(0, 24)}; wait for it to finish`, 'LOCAL_WORKSPACE_BUSY')
      }
    }
  }

  release(workspace, sid, token) {
    const holder = this.active.get(workspace)
    if (holder?.sid === sid && holder.token === token) this.active.delete(workspace)
    if (this.tokens.get(sid) === token) this.tokens.delete(sid)
  }

  assertWriter(sid, workspace) {
    const holder = this.active.get(workspace)
    if (!holder || holder.sid !== sid || this.tokens.get(sid) !== holder.token) {
      throw codeError('This run no longer owns the local workspace. Start a new confirmed run.', 'LOCAL_WORKSPACE_BUSY')
    }
  }

  recordChange(sid, workspace, relativePath, operation, before, after) {
    const prior = this.loadEvidence(sid) ?? {
      path: workspace,
      changes: [],
      truncated: false,
    }
    const change = { path: relativePath, kind: operation === 'created' ? 'created' : 'modified' }
    if (existsSync(join(workspace, '.git'))) change.diff = boundedDiff(relativePath, before, after)
    const at = prior.changes.findIndex((c) => c.path === relativePath)
    if (at >= 0) {
      const old = prior.changes[at]
      // Once a created file is edited, it is still created relative to the pre-run file.
      prior.changes[at] = { ...change, kind: old.kind }
    } else if (prior.changes.length < MAX_PATHS) {
      prior.changes.push(change)
    } else {
      prior.truncated = true
    }
    let total = JSON.stringify(prior.changes).length
    if (total > MAX_TOTAL) {
      for (let i = 0; i < prior.changes.length && total > MAX_TOTAL; i++) {
        const c = prior.changes[i]
        if (!c.diff) continue
        const excess = total - MAX_TOTAL
        c.diff = c.diff.slice(0, Math.max(0, c.diff.length - excess - 80)) + '\n[truncated]\n'
        prior.truncated = true
        total = JSON.stringify(prior.changes).length
      }
      if (total > MAX_TOTAL) {
        prior.truncated = true
        while (JSON.stringify(prior.changes).length > MAX_TOTAL && prior.changes.length) prior.changes.pop()
      }
    }
    this.storage?.setLocalEvidence?.(sid, prior)
    const board = this.getBoard?.()
    const pid = board?.projection?.sessionProject?.[sid]
    const cardId = board?.projection?.sessionCard?.[sid]
    const task = cardId ? board?.projection?.projects?.[pid]?.cards?.[cardId]?.executions?.[sid] : board?.projection?.projects?.[pid]?.chats?.[sid]
    if (task) task.local_workspace = prior
    return prior
  }

  loadEvidence(sid) {
    try { return this.storage?.getLocalEvidence?.(sid) ?? null } catch { return null }
  }

  static closeAdapter(adapter) {
    try { adapter?.close() } catch { /* best effort */ }
  }
}

function boundedDiff(path, before, after) {
  const a = before === null ? '' : String(before)
  const b = after === null ? '' : String(after)
  const aLines = a.split('\n')
  const bLines = b.split('\n')
  const header = `--- ${before === null ? '/dev/null' : `a/${path}`}\n+++ b/${path}\n`
  const body = `@@ -1,${aLines.length} +1,${bLines.length} @@\n${aLines.map((l) => `-${l}`).join('\n')}\n${bLines.map((l) => `+${l}`).join('\n')}`
  return (header + body).slice(0, MAX_DIFF) + ((header + body).length > MAX_DIFF ? '\n[truncated]\n' : '')
}
