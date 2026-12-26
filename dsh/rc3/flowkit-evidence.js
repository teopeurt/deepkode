// Safe, allowlisted workflow evidence helpers. Pure functions: nothing here
// reads session logs or the workspace; callers pass already persisted records
// and only bounded, typed fields leave this module.
const MAX_PATH = 512
const MAX_STAGE = 200
const MAX_EVIDENCE_TEXT = 2000

export const MAX_ARTIFACTS = 100
export const MAX_ACTIVITIES = 100
export const MAX_TRANSITIONS = 200

export const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function parseJsonObject(text) {
  if (typeof text !== 'string') return {}
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

const cleanString = (value, max) => {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max)
}

export function safeLabel(value, max = 120) {
  return cleanString(value, max)
}

export function safeSessionId(value) {
  if (typeof value !== 'string') return null
  const sid = value.trim()
  if (!/^task-[A-Za-z0-9._-]{1,80}$/.test(sid)) return null
  return sid
}

export function normalizeArtifactPath(value) {
  if (typeof value !== 'string') return null
  const path = value.trim()
  if (!path || path.length > MAX_PATH || /[\u0000-\u001f\u007f]/.test(path)) return null
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) return null
  if (path.split(/[\\/]+/).some((part) => part === '..')) return null
  return path
}

export function normalizeArtifactKind(value) {
  if (typeof value !== 'string') return null
  const kind = value.trim().toLowerCase()
  if (kind === 'created' || kind === 'modified') return kind
  return null
}

/** Merge structured tool-observed changes into a bounded path→kind list. */
export function normalizeObservedChanges(raw, { limit = MAX_ARTIFACTS } = {}) {
  const changes = []
  const byPath = new Map()
  let truncated = false
  if (!Array.isArray(raw)) return { changes, truncated }

  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const path = normalizeArtifactPath(item.path)
    const kind = normalizeArtifactKind(item.kind ?? item.operation)
    if (!path || !kind) continue
    const existing = byPath.get(path)
    if (existing) {
      if (kind === 'created') existing.kind = 'created'
      continue
    }
    if (changes.length >= limit) {
      truncated = true
      continue
    }
    const change = { path, kind }
    changes.push(change)
    byPath.set(path, change)
  }
  return { changes, truncated }
}

/** Chronological allowlisted stage transitions from the run snapshot. */
export function extractTransitions(run, { limit = MAX_TRANSITIONS } = {}) {
  const events = Array.isArray(run?.projections?.kernelState?.events)
    ? run.projections.kernelState.events
    : (Array.isArray(run?.transitions) ? run.transitions : [])
  const fallbackShape = !Array.isArray(run?.projections?.kernelState?.events)

  const collected = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!isPlainObject(event)) continue
    const isTransition = event.t === 'transition' || event.type === 'transition' || event.kind === 'transition'
    if (!isTransition && !fallbackShape) continue
    const transition = isPlainObject(event.transition) ? event.transition : event
    const from = cleanString(transition.fromStage ?? transition.from ?? event.fromStage ?? event.from, MAX_STAGE)
    const to = cleanString(transition.nextStage ?? transition.to ?? event.nextStage ?? event.to, MAX_STAGE)
    const action = cleanString(transition.action ?? event.action, MAX_STAGE)
    if (!from || !to) continue
    const rawSequence = Number(event.sequence ?? event.seq ?? transition.sequence)
    const sequence = Number.isFinite(rawSequence) ? rawSequence : collected.length + 1
    collected.push({ sequence, from, to, action, _index: index })
  }

  collected.sort((a, b) => (a.sequence === b.sequence ? a._index - b._index : a.sequence - b.sequence))
  const transitions = collected.slice(0, limit).map(({ _index, ...entry }) => entry)
  return { transitions, truncated: collected.length > limit }
}

/** Model-reported artifact claims extracted from legacy/mixed evidence strings. */
export function parseReportedArtifacts(evidence, { limit = MAX_ARTIFACTS } = {}) {
  const reported = []
  const byPath = new Map()
  let truncated = false
  if (!Array.isArray(evidence)) return { reported, truncated }

  for (const item of evidence) {
    if (typeof item !== 'string' || item.length > MAX_EVIDENCE_TEXT) continue
    const match = /^(created|modified)\s+(.+)$/i.exec(item.trim())
    if (!match) continue
    // Legacy evidence strings mix prose with appended change markers; only a
    // single path token is treated as a reported artifact claim.
    if (/\s/.test(match[2])) continue
    const path = normalizeArtifactPath(match[2])
    if (!path) continue
    const kind = match[1].toLowerCase()
    if (byPath.has(path)) continue
    if (reported.length >= limit) {
      truncated = true
      continue
    }
    const artifact = { path, kind, provenance: 'model-reported' }
    reported.push(artifact)
    byPath.set(path, artifact)
  }
  return { reported, truncated }
}

const resultText = (value) => {
  if (typeof value === 'string') return value.slice(0, 1024)
  if (!Array.isArray(value)) return ''
  return value
    .filter((part) => isPlainObject(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .slice(0, 1024)
}

const parseArguments = (value) => {
  if (isPlainObject(value)) return value
  if (typeof value !== 'string' || value.length > 4 * 1024 * 1024) return null
  try {
    const parsed = JSON.parse(value)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Prove tool-observed writes from one run-owned session's event stream. Only
 * `write_workspace_text` call paths paired with a matching successful tool
 * result are accepted; message bodies and tool text are never returned.
 */
export function extractSessionToolChanges(events, { limit = MAX_ARTIFACTS } = {}) {
  const changes = []
  const byPath = new Map()
  let truncated = false
  if (!Array.isArray(events)) return { changes, truncated }

  const pendingCalls = new Map()
  for (const event of events) {
    if (!isPlainObject(event)) continue
    const type = event.type ?? event.t
    const data = isPlainObject(event.data) ? event.data : event

    if (type === 'tool/call' || type === 'tool_call') {
      if (data.name !== 'write_workspace_text') continue
      const callId = data.callId ?? data.toolCallId ?? data.id
      if (typeof callId !== 'string' || !callId) continue
      const args = parseArguments(data.arguments ?? data.input)
      const path = normalizeArtifactPath(args?.path)
      if (path) pendingCalls.set(callId, path)
      continue
    }

    if (type === 'tool/result' || type === 'tool_result') {
      const message = isPlainObject(data.message) ? data.message : data
      const callId = data.toolCallId ?? message.toolCallId ?? message.source?.callId
      if (!pendingCalls.has(callId)) continue
      if (message.isError === true || data.isError === true) continue
      const path = pendingCalls.get(callId)
      pendingCalls.delete(callId)
      const match = /^(Created|Updated)\s+(.+)$/.exec(resultText(message.content ?? data.content).trim())
      if (!match || normalizeArtifactPath(match[2]) !== path) continue
      const kind = match[1] === 'Created' ? 'created' : 'modified'
      const existing = byPath.get(path)
      if (existing) {
        if (kind === 'created') existing.kind = 'created'
        continue
      }
      if (changes.length >= limit) {
        truncated = true
        continue
      }
      const change = { path, kind }
      changes.push(change)
      byPath.set(path, change)
    }
  }
  return { changes, truncated }
}
