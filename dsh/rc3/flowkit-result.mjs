// Workflow result assembly (Phase 1 P1-2): expose the explanations the agents
// already store, in workflow order, bounded and labelled by activity/session.
// Agent text is a statement with provenance, never a verified fact.
//
// Pure: callers pass the persisted run snapshot and its activity rows. Every
// malformed row is skipped; nothing here throws on bad input.
import { isPlainObject, safeLabel, safeSessionId } from './flowkit-evidence.js'

export const MAX_RESULT_STEPS = 32
export const MAX_RESULT_TEXT = 4000
export const MAX_RESULT_EVIDENCE = 64
const MAX_EVIDENCE_PATH_CHARS = 300
const MAX_EVIDENCE_QUOTE_CHARS = 300

const STAGE_ORDER = { investigate: 0, triage: 1, assess: 2, execute: 3 }
const PHASE_ORDER = { investigate: 0, plan: 1, branch_task: 2, synthesize: 3 }

const stripControl = (value) => {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
}

const cleanText = (value, max = MAX_RESULT_TEXT) => {
  const text = stripControl(value)
  return text.length > max ? text.slice(0, max).trim() : text
}

const boundText = (value) => {
  const text = stripControl(value)
  if (text.length > MAX_RESULT_TEXT) {
    return { text: text.slice(0, MAX_RESULT_TEXT).trim(), truncated: true }
  }
  return { text, truncated: false }
}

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
  if (!state) return null
  return { key, handler, ref, state }
}

const findingsRaw = (findings) => {
  if (typeof findings === 'string') return stripControl(findings)
  if (!Array.isArray(findings)) return ''
  return findings
    .filter((item) => typeof item === 'string')
    .map((item) => stripControl(item))
    .filter(Boolean)
    .join('; ')
}

const isInvestigateRef = (ref) => (
  ref === 'investigate_step' || ref.startsWith('investigate_step:') || ref.startsWith('investigate_step#')
)

const investigateOutput = (output) => {
  if (!isPlainObject(output)) return null
  if (isPlainObject(output.investigate)) return output.investigate
  if (output.decision !== undefined || output.observation !== undefined
    || output.question !== undefined || output.answer !== undefined) return output
  return null
}

const formatInvestigateObservation = (observation) => {
  const at = observation.indexOf(' -> ')
  if (at <= 0) return observation
  return `${observation.slice(0, at)}: ${observation.slice(at + 4)}`
}

const formatInvestigateEvidence = (item) => {
  if (!isPlainObject(item)) return ''
  const path = cleanText(item.path, MAX_EVIDENCE_PATH_CHARS)
  if (!path) return ''
  const line = Number.isInteger(item.line) && item.line > 0 ? `:${item.line}` : ''
  const quote = typeof item.quote === 'string' ? cleanText(item.quote, MAX_EVIDENCE_QUOTE_CHARS) : ''
  return quote ? `${path}${line} — ${quote}` : `${path}${line}`
}

const planRaw = (tasks) => {
  if (!Array.isArray(tasks)) return ''
  const lines = []
  for (const task of tasks) {
    if (!isPlainObject(task)) continue
    const id = safeLabel(typeof task.id === 'string' ? task.id : '', 80)
    const agent = safeLabel(typeof task.agent === 'string' ? task.agent : '', 40)
    const goal = stripControl(isPlainObject(task.input) && typeof task.input.goal === 'string' ? task.input.goal : '')
    const head = [id || '(task)', agent ? `(${agent})` : ''].filter(Boolean).join(' ')
    lines.push(goal ? `${head}: ${goal}` : head)
  }
  return lines.join('; ')
}

/**
 * Interpret one stored row as a result step (null when the row is malformed or
 * carries no stored explanation for a known activity).
 */
const stepFromRow = (row) => {
  const { handler, ref, state } = row
  const output = isPlainObject(state.output) ? state.output : null
  if (!output) return null
  const sessionId = safeSessionId(state.session_id)

  if (handler === 'kernel.system_step' && isInvestigateRef(ref)) {
    const inv = investigateOutput(output)
    if (!inv) return null
    const refMatch = /^investigate_step(?::|#)(\d+)$/.exec(ref)
    const stateStep = Number(state.step)
    const stepOrder = Number.isInteger(stateStep) && stateStep > 0
      ? stateStep
      : (refMatch ? Number(refMatch[1]) : null)
    let raw = ''
    let isInvestigateAnswer = false
    if (typeof inv.observation === 'string' && inv.observation.trim().length > 0) {
      raw = formatInvestigateObservation(inv.observation)
    } else if (typeof inv.question === 'string' && inv.question.trim().length > 0) {
      raw = `Asked: ${inv.question}`
    } else if (isPlainObject(inv.answer) && typeof inv.answer.text === 'string' && inv.answer.text.trim().length > 0) {
      raw = inv.answer.text
      isInvestigateAnswer = true
    }
    if (!raw) return null
    const { text, truncated } = boundText(raw)
    if (!text) return null
    return {
      stage: 'investigate',
      phase: 'investigate',
      activity: 'investigate_step',
      sessionId,
      text,
      truncated,
      key: row.key,
      isInvestigateAnswer,
      stepOrder: Number.isInteger(stepOrder) ? stepOrder : null,
    }
  }

  if (handler === 'kernel.system_step' && ref === 'triage') {
    const { text, truncated } = boundText(output.triage?.summary)
    if (!text) return null
    return { stage: 'triage', phase: 'plan', activity: 'triage', sessionId, text, truncated, key: row.key }
  }

  if (handler === 'kernel.system_step' && ref === 'assess_code') {
    const assess = isPlainObject(output.assess) ? output.assess : null
    if (!assess) return null
    const verdict = cleanText(assess.verdict, 40)
    const findings = findingsRaw(assess.findings)
    if (!verdict && !findings) return null
    const raw = verdict && findings
      ? `Assessment verdict: ${verdict}. Findings: ${findings}`
      : verdict
        ? `Assessment verdict: ${verdict}`
        : findings
    const { text, truncated } = boundText(raw)
    return { stage: 'assess', phase: 'plan', activity: 'assess_code', sessionId, text, truncated, key: row.key }
  }

  if (handler === 'kernel.plan') {
    const { text, truncated } = boundText(planRaw(output.tasks))
    if (!text) return null
    return { stage: 'execute', phase: 'plan', activity: 'plan', sessionId, text, truncated, key: row.key }
  }

  if (handler === 'kernel.branch_task') {
    const { text, truncated } = boundText(output.summary)
    if (!text) return null
    const taskId = safeLabel(
      typeof output.taskId === 'string' && output.taskId.length > 0 ? output.taskId : ref,
      80,
    )
    return {
      stage: 'execute',
      phase: 'branch_task',
      activity: taskId ? `branch_task:${taskId}` : 'branch_task',
      sessionId,
      text,
      truncated,
      key: row.key,
    }
  }

  if (handler === 'kernel.synthesize') {
    const nested = isPlainObject(output.output) ? output.output : null
    const { text, truncated } = boundText(nested?.summary ?? output.summary)
    if (!text) return null
    return {
      stage: 'execute',
      phase: 'synthesize',
      activity: 'synthesize',
      sessionId,
      text,
      truncated,
      key: row.key,
      isSynthesis: true,
    }
  }

  return null
}

const evidenceFromRow = (row, finalInvestigateKey = null) => {
  const { handler, ref, state } = row
  const output = isPlainObject(state.output) ? state.output : null
  if (!output) return []
  if (handler === 'kernel.system_step' && isInvestigateRef(ref)) {
    if (row.key !== finalInvestigateKey) return []
    const inv = investigateOutput(output)
    const raw = isPlainObject(inv?.answer) && Array.isArray(inv.answer.evidence) ? inv.answer.evidence : []
    return raw.map(formatInvestigateEvidence).filter(Boolean)
  }
  const raw = handler === 'kernel.branch_task'
    ? output.evidence
    : handler === 'kernel.synthesize'
      ? (isPlainObject(output.output) ? output.output.evidence : undefined) ?? output.evidence
      : null
  if (!Array.isArray(raw)) return []
  return raw.filter((item) => typeof item === 'string').map((item) => stripControl(item)).filter(Boolean)
}

const parseRows = (activityRows) => {
  if (!Array.isArray(activityRows)) return []
  return activityRows
    .filter(isPlainObject)
    .map(parseActivityRow)
    .filter(Boolean)
}

/**
 * Assemble `{ summary, steps, evidence, truncated }` from stored activity rows.
 * Steps are ordered by workflow stage, then plan / branch / synthesize, then
 * operation key; each text is bounded to MAX_RESULT_TEXT characters.
 */
export function workflowResult({ run, activityRows } = {}) {
  void run
  const rows = parseRows(activityRows)
  const ordered = rows
    .slice()
    .sort((a, b) => {
      const left = stepFromRow(a)
      const right = stepFromRow(b)
      const aStage = STAGE_ORDER[left?.stage ?? ''] ?? 99
      const bStage = STAGE_ORDER[right?.stage ?? ''] ?? 99
      if (aStage !== bStage) return aStage - bStage
      const aPhase = PHASE_ORDER[left?.phase ?? ''] ?? 99
      const bPhase = PHASE_ORDER[right?.phase ?? ''] ?? 99
      if (aPhase !== bPhase) return aPhase - bPhase
      const aOrder = Number.isInteger(left?.stepOrder) ? left.stepOrder : null
      const bOrder = Number.isInteger(right?.stepOrder) ? right.stepOrder : null
      if (aOrder !== null && bOrder !== null && aOrder !== bOrder) return aOrder - bOrder
      return a.key === b.key ? 0 : (a.key < b.key ? -1 : 1)
    })

  let truncated = false
  const steps = []
  let summary = ''
  let synthesisFound = false
  let investigateAnswerFound = false
  let investigateRowFound = false
  let finalInvestigateKey = null

  for (const row of ordered) {
    const step = stepFromRow(row)
    if (!step) continue
    if (step.stage === 'investigate') investigateRowFound = true
    if (step.isInvestigateAnswer) {
      summary = step.text
      investigateAnswerFound = true
      finalInvestigateKey = row.key
      if (step.truncated) truncated = true
    }
    if (step.isSynthesis && !synthesisFound) {
      summary = step.text
      synthesisFound = true
      if (step.truncated) truncated = true
    }
    if (steps.length >= MAX_RESULT_STEPS) {
      truncated = true
      continue
    }
    if (step.truncated) truncated = true
    steps.push({
      stage: step.stage,
      activity: step.activity,
      sessionId: step.sessionId,
      text: step.text,
    })
  }
  if (investigateRowFound && !investigateAnswerFound) summary = null

  const evidence = []
  const seenEvidence = new Set()
  for (const row of ordered) {
    for (const item of evidenceFromRow(row, finalInvestigateKey)) {
      if (item.length > MAX_RESULT_TEXT) truncated = true
      const text = cleanText(item)
      if (!text || seenEvidence.has(text)) continue
      if (evidence.length >= MAX_RESULT_EVIDENCE) {
        truncated = true
        continue
      }
      seenEvidence.add(text)
      evidence.push(text)
    }
  }

  return { summary, steps, evidence, truncated }
}
