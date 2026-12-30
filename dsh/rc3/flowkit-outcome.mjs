// Goal outcome model (Phase 1 P1-1): separates engine completion (`status` /
// `stage`) from goal success so a Completed run parked on a final failure stage
// is reported as `unsuccessful`, not as done.
//
// Pure: callers pass the persisted run snapshot and its activity rows. The
// reason is either a bounded stored agent statement (with its provenance in
// `source`) or a stable engine explanation. Never throws on malformed rows.
import {
  extractTransitions,
  isPlainObject,
  normalizeObservedChanges,
  parseReportedArtifacts,
} from './flowkit-evidence.js'

export const GOAL_OUTCOME_STATES = Object.freeze([
  'in_progress',
  'needs_input',
  'succeeded',
  'unsuccessful',
  'cancelled',
  'execution_error',
])

export const TRANSITION_LIMIT_TEXT = 'Automatic transition limit exceeded.'
export const MAX_OUTCOME_REASON = 500

const VERIFIED_STATES = new Set(['none', 'reported', 'recorded', 'unavailable'])

const cleanText = (value, max = MAX_OUTCOME_REASON) => {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max)
    .trim()
}

const boundedReason = (value, fallback = 'No explanation was recorded.') => {
  const text = cleanText(value, MAX_OUTCOME_REASON)
  return text.length > 0 ? text : fallback
}

/** Persisted activity rows: run-scoped operation key `<runId>:<handler>:<ref>`. */
const parseActivityRow = (row) => {
  if (!isPlainObject(row)) return null
  const key = typeof row.operation_key === 'string' ? row.operation_key : ''
  const parts = key.split(':')
  if (parts.length < 3) return null
  const handler = parts[1]
  const ref = parts.slice(2).join(':')
  if (!handler || !ref) return null
  let state = null
  if (typeof row.state_json === 'string') {
    try {
      const parsed = JSON.parse(row.state_json)
      state = isPlainObject(parsed) ? parsed : null
    } catch {
      state = null
    }
  }
  return {
    key,
    handler,
    ref,
    state,
    malformed: state === null,
    updatedAt: Number(row.updated_at) || 0,
  }
}

const orderedRows = (activityRows) => {
  if (!Array.isArray(activityRows)) return []
  return activityRows
    .filter(isPlainObject)
    .map(parseActivityRow)
    .filter(Boolean)
    .sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt
      return a.key === b.key ? 0 : (a.key < b.key ? -1 : 1)
    })
}

const findingsText = (findings) => {
  if (typeof findings === 'string') return cleanText(findings, 2000)
  if (!Array.isArray(findings)) return ''
  return findings
    .filter((item) => typeof item === 'string')
    .map((item) => cleanText(item, 1000))
    .filter(Boolean)
    .join('; ')
}

const triageExplanation = (rows) => {
  let text = ''
  for (const row of rows) {
    if (row.malformed || row.handler !== 'kernel.system_step' || row.ref !== 'triage') continue
    const summary = row.state.output?.triage?.summary
    if (typeof summary === 'string' && summary.trim()) text = cleanText(summary, MAX_OUTCOME_REASON)
  }
  return text
}

const assessExplanation = (rows) => {
  let text = ''
  for (const row of rows) {
    if (row.malformed || row.handler !== 'kernel.system_step' || row.ref !== 'assess_code') continue
    const assess = isPlainObject(row.state.output?.assess) ? row.state.output.assess : null
    if (!assess) continue
    const verdict = cleanText(assess.verdict, 40)
    const findings = findingsText(assess.findings)
    if (!verdict && !findings) continue
    if (verdict && findings) text = `Assessment verdict '${verdict}': ${findings}`
    else if (verdict) text = `Assessment verdict '${verdict}'.`
    else text = findings
  }
  return text
}

const branchEntries = (rows) => {
  const out = []
  for (const row of rows) {
    if (row.malformed || row.handler !== 'kernel.branch_task') continue
    const output = isPlainObject(row.state.output) ? row.state.output : null
    if (!output) continue
    const summary = cleanText(output.summary, MAX_OUTCOME_REASON)
    if (!summary) continue
    const taskId = typeof output.taskId === 'string' && output.taskId.length > 0 ? output.taskId : row.ref
    out.push({ taskId, summary })
  }
  return out
}

const isInvestigateRef = (ref) => (
  ref === 'investigate_step' || ref.startsWith('investigate_step:') || ref.startsWith('investigate_step#')
)

const investigateEntries = (rows) => {
  const out = []
  let order = 0
  for (const row of rows) {
    if (row.malformed || row.handler !== 'kernel.system_step' || !isInvestigateRef(row.ref)) continue
    const output = isPlainObject(row.state.output) ? row.state.output : null
    if (!output) continue
    const inv = isPlainObject(output.investigate)
      ? output.investigate
      : ((output.decision !== undefined || output.observation !== undefined
        || output.question !== undefined || output.answer !== undefined) ? output : null)
    if (!inv) continue
    const refMatch = /^investigate_step(?::|#)(\d+)$/.exec(row.ref)
    const stateStep = Number(row.state.step)
    const step = Number.isInteger(stateStep) && stateStep > 0 ? stateStep : (refMatch ? Number(refMatch[1]) : null)
    out.push({ step: Number.isInteger(step) ? step : null, order: order++, inv })
  }
  out.sort((a, b) => {
    const aStep = a.step ?? Number.MAX_SAFE_INTEGER
    const bStep = b.step ?? Number.MAX_SAFE_INTEGER
    if (aStep !== bStep) return aStep - bStep
    return a.order - b.order
  })
  return out
}

const investigateQuestion = (rows) => {
  const entries = investigateEntries(rows)
  for (let i = entries.length - 1; i >= 0; i--) {
    const question = entries[i].inv.question
    if (typeof question === 'string' && question.trim()) return cleanText(question, MAX_OUTCOME_REASON)
  }
  return ''
}

const investigateAnswerText = (rows) => {
  const entries = investigateEntries(rows)
  for (let i = entries.length - 1; i >= 0; i--) {
    const answer = entries[i].inv.answer
    if (isPlainObject(answer) && typeof answer.text === 'string' && answer.text.trim()) {
      return cleanText(answer.text, MAX_OUTCOME_REASON)
    }
  }
  return ''
}

const investigateBudgetText = (rows) => {
  const entries = investigateEntries(rows)
  for (let i = entries.length - 1; i >= 0; i--) {
    const inv = entries[i].inv
    if (inv.budgetExhausted !== true) continue
    const answer = isPlainObject(inv.answer) && typeof inv.answer.text === 'string'
      ? cleanText(inv.answer.text, MAX_OUTCOME_REASON)
      : ''
    return answer.length > 0 ? answer : 'Investigation step budget reached.'
  }
  return ''
}

const investigateLastText = (rows) => {
  const entries = investigateEntries(rows)
  for (let i = entries.length - 1; i >= 0; i--) {
    const inv = entries[i].inv
    if (isPlainObject(inv.answer) && typeof inv.answer.text === 'string' && inv.answer.text.trim()) {
      return cleanText(inv.answer.text, MAX_OUTCOME_REASON)
    }
    if (typeof inv.observation === 'string' && inv.observation.trim()) {
      return cleanText(inv.observation, MAX_OUTCOME_REASON)
    }
  }
  return ''
}

const synthesisSummary = (rows) => {
  let text = ''
  for (const row of rows) {
    if (row.malformed || row.handler !== 'kernel.synthesize') continue
    const output = isPlainObject(row.state.output) ? row.state.output : null
    const nested = isPlainObject(output?.output) ? output.output : null
    const summary = nested?.summary ?? output?.summary
    if (typeof summary === 'string' && summary.trim()) text = cleanText(summary, MAX_OUTCOME_REASON)
  }
  return text
}

const TASK_STATUS = {
  Pending: 'pending',
  Retrying: 'retrying',
  Succeeded: 'completed',
  Failed: 'failed',
  Cancelled: 'cancelled',
  Running: 'running',
  Completed: 'completed',
  Done: 'completed',
}

const normalizeTaskStatus = (value) => {
  if (typeof value !== 'string') return ''
  const status = value.trim()
  if (!status) return ''
  return TASK_STATUS[status] ?? TASK_STATUS[status.toLowerCase()] ?? status.toLowerCase()
}

const collectTasks = (run) => {
  const out = []
  const add = (list) => {
    if (!Array.isArray(list)) return
    for (const task of list) {
      if (!isPlainObject(task)) continue
      const id = typeof task.id === 'string' ? task.id : (typeof task.task_id === 'string' ? task.task_id : null)
      if (id) out.push({ id, status: normalizeTaskStatus(task.status) })
    }
  }
  if (!isPlainObject(run)) return out
  add(run.tasks)
  if (isPlainObject(run.branches)) {
    for (const branch of Object.values(run.branches)) {
      if (!isPlainObject(branch)) continue
      if (isPlainObject(branch.outcomes)) {
        for (const outcome of Object.values(branch.outcomes)) {
          if (!isPlainObject(outcome)) continue
          const id = typeof outcome.task_id === 'string' ? outcome.task_id : null
          if (id) out.push({ id, status: normalizeTaskStatus(outcome.status) })
        }
      }
      add(branch.tasks)
      if (isPlainObject(branch.plan)) add(branch.plan.tasks)
    }
  }
  const stepResults = run.projections?.kernelState?.stepResults
  if (isPlainObject(stepResults)) {
    for (const result of Object.values(stepResults)) {
      if (isPlainObject(result)) add(result.tasks)
    }
  }
  return out
}

const executeExplanation = (rows, run) => {
  const statuses = new Map()
  for (const task of collectTasks(run)) statuses.set(task.id, task.status)
  const branches = branchEntries(rows)
  const failedBranches = branches.filter((entry) => statuses.get(entry.taskId) === 'failed')
  if (failedBranches.length > 0) {
    return { text: failedBranches.map((entry) => entry.summary).join('; '), source: 'branch' }
  }
  const synthesis = synthesisSummary(rows)
  if (synthesis) return { text: synthesis, source: 'synthesize' }
  if (branches.length > 0) return { text: branches[branches.length - 1].summary, source: 'branch' }
  return { text: '', source: '' }
}

const valueText = (value) => {
  if (typeof value === 'string') return cleanText(value, MAX_OUTCOME_REASON)
  if (isPlainObject(value)) {
    for (const key of ['message', 'error', 'reason', 'detail', 'output', 'summary']) {
      const text = valueText(value[key])
      if (text) return text
    }
  }
  return ''
}

/** Collect kernel/stall error texts persisted on the run snapshot. */
const failureTexts = (run) => {
  const texts = []
  const push = (value) => {
    const text = valueText(value)
    if (text) texts.push(text)
  }
  push(run?.error)
  push(run?.terminal_output)
  if (Array.isArray(run?.history)) {
    for (const entry of run.history) {
      if (!isPlainObject(entry)) continue
      const kind = typeof entry.kind === 'string' ? entry.kind : ''
      if (!/fail|error|stall/i.test(kind)) continue
      push(entry.data?.message)
      push(entry.data?.error)
      push(entry.data?.reason)
    }
  }
  const kernelState = isPlainObject(run?.projections?.kernelState) ? run.projections.kernelState : null
  if (kernelState) {
    push(kernelState.error)
    push(kernelState.errorMessage)
    push(kernelState.terminalError)
  }
  return texts
}

const isTransitionLimit = (text) => /automatic transition limit exceeded/i.test(text)

const canonicalStatus = (value) => {
  const lower = String(value ?? '').trim().toLowerCase()
  if (!lower) return ''
  if (lower === 'cancelled' || lower === 'canceled') return 'Cancelled'
  if (lower === 'waiting') return 'Waiting'
  if (lower === 'running' || lower === 'starting' || lower === 'pending') return 'Running'
  if (lower === 'completed') return 'Completed'
  if (lower === 'failed') return 'Failed'
  if (lower === 'terminated') return 'Terminated'
  return String(value).trim()
}

const resolveVerified = (activityRows, override) => {
  if (typeof override === 'string' && VERIFIED_STATES.has(override)) return override
  let malformed = false
  let reported = false
  let recorded = false
  const rows = Array.isArray(activityRows) ? activityRows.filter(isPlainObject) : []
  for (const raw of rows) {
    const row = parseActivityRow(raw)
    if (!row || row.malformed) {
      malformed = true
      continue
    }
    if (row.handler !== 'kernel.branch_task') continue
    if (Array.isArray(row.state.observed_changes)) {
      const observed = normalizeObservedChanges(row.state.observed_changes)
      if (observed.changes.length > 0) recorded = true
    }
    const claims = parseReportedArtifacts(row.state.output?.evidence)
    if (claims.reported.length > 0) reported = true
  }
  if (recorded) return 'recorded'
  if (reported) return 'reported'
  if (malformed) return 'unavailable'
  return 'none'
}

const transitionsFor = (run, transitions) => {
  if (Array.isArray(transitions)) return transitions.filter(isPlainObject)
  return extractTransitions(run).transitions
}

/**
 * Map a persisted run snapshot to a goal outcome:
 * `{ state, reason, source, verified }`.
 *
 * Optional `transitions` reuses detail's already-computed transition list;
 * optional `artifactsStatus` mirrors `detail.diagnostics.artifacts_status`.
 */
export function goalOutcome({ status, stage, run, activityRows, transitions, artifactsStatus } = {}) {
  const snapshot = isPlainObject(run) ? run : {}
  const rawStatus = typeof status === 'string' && status.trim() ? status : snapshot.status
  const rawStage = typeof stage === 'string' && stage.trim() ? stage : snapshot.stage
  const statusName = canonicalStatus(rawStatus)
  const stageName = cleanText(typeof rawStage === 'string' ? rawStage : '', 120)
  const rows = orderedRows(activityRows)
  const verified = resolveVerified(activityRows, artifactsStatus)

  if (statusName === 'Cancelled') {
    return { state: 'cancelled', reason: 'Workflow run was cancelled.', source: 'engine', verified }
  }

  if (statusName === 'Waiting') {
    const kernelState = isPlainObject(snapshot.projections?.kernelState) ? snapshot.projections.kernelState : {}
    if (kernelState.phase === 'human') {
      const question = investigateQuestion(rows)
      if (question) {
        return {
          state: 'needs_input',
          reason: boundedReason(question),
          source: 'investigate',
          verified,
        }
      }
      const role = cleanText(kernelState.state?.pendingRole, 60)
      return {
        state: 'needs_input',
        reason: role ? `Waiting for ${role} input.` : 'Waiting for human input.',
        source: 'human_wait',
        verified,
      }
    }
    return {
      state: 'in_progress',
      reason: stageName ? `Waiting at stage '${stageName}'.` : 'Waiting.',
      source: 'engine',
      verified,
    }
  }

  if (statusName === 'Completed') {
    if (stageName === 'done') {
      const answerText = investigateAnswerText(rows)
      if (answerText) {
        return { state: 'succeeded', reason: boundedReason(answerText, 'Completed'), source: 'investigate', verified }
      }
      const synthesis = synthesisSummary(rows)
      if (synthesis) {
        return { state: 'succeeded', reason: boundedReason(synthesis, 'Completed'), source: 'synthesize', verified }
      }
      return { state: 'succeeded', reason: 'Completed', source: 'engine', verified }
    }

    const budgetText = investigateBudgetText(rows)
    if (budgetText) {
      return { state: 'unsuccessful', reason: boundedReason(budgetText), source: 'investigate', verified }
    }

    const texts = failureTexts(snapshot)
    const limitText = texts.find(isTransitionLimit)
    if (limitText) {
      return { state: 'unsuccessful', reason: TRANSITION_LIMIT_TEXT, source: 'transition_limit', verified }
    }

    const list = transitionsFor(snapshot, transitions)
    const intoFinal = list.filter((entry) => typeof entry.to === 'string' && entry.to === rawStage)
    const last = intoFinal.length > 0 ? intoFinal[intoFinal.length - 1] : null
    const fromStage = typeof last?.from === 'string' ? last.from : ''

    if (fromStage === 'investigate') {
      const text = investigateLastText(rows)
      if (text) return { state: 'unsuccessful', reason: boundedReason(text), source: 'investigate', verified }
    } else if (fromStage === 'triage') {
      const text = triageExplanation(rows)
      if (text) return { state: 'unsuccessful', reason: boundedReason(text), source: 'triage', verified }
    } else if (fromStage === 'assess') {
      const text = assessExplanation(rows)
      if (text) return { state: 'unsuccessful', reason: boundedReason(text), source: 'assess', verified }
    } else if (fromStage === 'execute') {
      const explanation = executeExplanation(rows, snapshot)
      if (explanation.text) {
        return {
          state: 'unsuccessful',
          reason: boundedReason(explanation.text),
          source: explanation.source || 'execute',
          verified,
        }
      }
    }

    // No recognised transition source: fall back to the last stored agent
    // explanation in reverse workflow order.
    const fallbacks = [
      { text: investigateLastText(rows), source: 'investigate' },
      { text: synthesisSummary(rows), source: 'synthesize' },
      { text: assessExplanation(rows), source: 'assess' },
      { text: triageExplanation(rows), source: 'triage' },
      { text: branchEntries(rows).at(-1)?.summary ?? '', source: 'branch' },
    ]
    for (const entry of fallbacks) {
      if (entry.text) return { state: 'unsuccessful', reason: boundedReason(entry.text), source: entry.source, verified }
    }
    return {
      state: 'unsuccessful',
      reason: stageName
        ? `Workflow ended at stage '${stageName}' without a stored explanation.`
        : 'Workflow ended without a stored explanation.',
      source: 'engine',
      verified,
    }
  }

  if (statusName === 'Failed' || statusName === 'Terminated') {
    const text = failureTexts(snapshot).find((entry) => entry.length > 0) ?? ''
    if (text) {
      if (isTransitionLimit(text)) {
        return { state: 'execution_error', reason: TRANSITION_LIMIT_TEXT, source: 'transition_limit', verified }
      }
      const reason = boundedReason(text, statusName === 'Terminated' ? 'Workflow run was terminated.' : 'Workflow run failed.')
      return {
        state: 'execution_error',
        reason,
        source: /stall/i.test(reason) ? 'stall' : 'kernel',
        verified,
      }
    }
    return {
      state: 'execution_error',
      reason: statusName === 'Terminated' ? 'Workflow run was terminated.' : 'Workflow run failed.',
      source: 'engine',
      verified,
    }
  }

  return {
    state: 'in_progress',
    reason: stageName ? `In progress at stage '${stageName}'.` : 'Workflow is in progress.',
    source: 'engine',
    verified,
  }
}
