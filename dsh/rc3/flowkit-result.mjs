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

const STAGE_ORDER = { investigate: 0, triage: 1, assess: 2, execute: 3, propose: 4, apply: 5, verify: 6, repair: 7, plan: 8, coordinate: 9, synth: 10 }
const PHASE_ORDER = { investigate: 0, plan: 1, branch_task: 2, synthesize: 3, propose: 4, apply: 5, verify: 6, repair: 7, coordinate: 8, synth: 9 }
const IMPLEMENT_REFS = ['propose_change', 'repair_change', 'apply_change', 'verify_change']
const COORD_REFS = ['coordinator_plan', 'coordinate_step', 'coordinator_synth']

const coordRefBase = (ref) => {
  for (const base of COORD_REFS) {
    if (ref === base || ref.startsWith(`${base}:`) || ref.startsWith(`${base}#`)) return base
  }
  return null
}

const coordRefIndex = (ref) => {
  for (const base of COORD_REFS) {
    if (ref === base) return 1
    const match = new RegExp(`^${base}(?::|#)(\\d+)$`).exec(String(ref))
    if (match) return Number(match[1])
  }
  return null
}

const coordOutput = (base, state) => {
  const output = isPlainObject(state?.output) ? state.output : null
  if (!output) return null
  if (base === 'coordinator_plan') {
    if (isPlainObject(output.plan)) return output.plan
    if (isPlainObject(output.coordinator_plan)) return output.coordinator_plan
    if (typeof output.decision === 'string' && (Object.prototype.hasOwnProperty.call(output, 'plan') || Object.prototype.hasOwnProperty.call(output, 'reason'))) return output
    return null
  }
  if (base === 'coordinate_step') {
    if (isPlainObject(output.coordinate)) return output.coordinate
    if (isPlainObject(output.coordination) && typeof output.coordination.decision === 'string') return output.coordination
    if (typeof output.decision === 'string') return output
    return null
  }
  if (isPlainObject(output.coordinator)) return output.coordinator
  if (isPlainObject(output.coordinator_synth)) return output.coordinator_synth
  if (isPlainObject(output.coordination) && typeof output.coordination.decision === 'string') return output.coordination
  if (typeof output.decision === 'string' && (Object.prototype.hasOwnProperty.call(output, 'answer') || Object.prototype.hasOwnProperty.call(output, 'reason'))) return output
  return null
}

const coordAnswerText = (value) => {
  if (typeof value === 'string') return value
  if (isPlainObject(value) && typeof value.text === 'string') return value.text
  return ''
}

const isCoordinationRun = (rows, templateId) => {
  if (templateId === 'deepkode-coordination') return true
  return rows.some((row) => row.handler === 'kernel.system_step' && coordRefBase(row.ref) !== null)
}

const buildCoordinationTasks = (rows) => {
  let planTasks = null
  for (const row of rows) {
    if (row.handler !== 'kernel.system_step' || coordRefBase(row.ref) !== 'coordinator_plan') continue
    const out = coordOutput('coordinator_plan', row.state)
    if (out?.decision === 'dispatch' && isPlainObject(out.plan) && Array.isArray(out.plan.tasks)) {
      planTasks = out.plan.tasks
        .filter((task) => isPlainObject(task) && typeof task.id === 'string')
        .map((task) => ({
          id: task.id,
          role: typeof task.role === 'string' ? task.role : '',
          dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.filter((dep) => typeof dep === 'string') : [],
        }))
    }
  }
  if (!planTasks) return []
  const resolved = new Map()
  for (const row of rows) {
    if (row.handler !== 'kernel.system_step' || coordRefBase(row.ref) !== 'coordinate_step') continue
    const out = coordOutput('coordinate_step', row.state)
    if (!isPlainObject(out) || !isPlainObject(out.taskResult)) continue
    const taskId = typeof out.taskResult.taskId === 'string' && out.taskResult.taskId
      ? out.taskResult.taskId
      : (typeof out.taskId === 'string' ? out.taskId : '')
    if (taskId) resolved.set(taskId, coordAnswerText(out.taskResult.answer))
  }
  return planTasks.map((task) => {
    const done = resolved.has(task.id)
    const summary = done ? cleanText(resolved.get(task.id)) : ''
    return {
      id: task.id,
      role: task.role,
      dependsOn: task.dependsOn,
      status: done ? 'done' : 'pending',
      ...(summary ? { summary } : {}),
    }
  })
}

const implementRefBase = (ref) => {
  for (const base of IMPLEMENT_REFS) {
    if (ref === base || ref.startsWith(`${base}:`) || ref.startsWith(`${base}#`)) return base
  }
  return null
}

const implementRefIndex = (ref) => {
  for (const base of IMPLEMENT_REFS) {
    const match = new RegExp(`^${base}(?::|#)(\\d+)$`).exec(String(ref))
    if (match) return Number(match[1])
  }
  return null
}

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

  if (handler === 'kernel.system_step' && coordRefBase(ref)) {
    const base = coordRefBase(ref)
    const out = coordOutput(base, state)
    if (!out) return null
    const refMatch = coordRefIndex(ref)
    const stateStep = Number(state.step)
    const stepOrder = refMatch ?? (Number.isInteger(stateStep) && stateStep > 0 ? stateStep : null)
    if (base === 'coordinator_plan') {
      if (out.decision === 'dispatch' && isPlainObject(out.plan) && Array.isArray(out.plan.tasks)) {
        const tasks = out.plan.tasks
          .filter((task) => isPlainObject(task))
          .map((task) => {
            const id = safeLabel(typeof task.id === 'string' ? task.id : '', 40) || '(task)'
            const role = safeLabel(typeof task.role === 'string' ? task.role : '', 40)
            const goal = stripControl(task.goal)
            return `${id}${role ? ` ${role}` : ''}${goal ? `: ${goal}` : ''}`
          })
        const count = out.plan.tasks.length
        const raw = `Coordinated plan: ${count} task${count === 1 ? '' : 's'}: ${tasks.join('; ')}`
        const { text, truncated } = boundText(raw)
        if (!text) return null
        return {
          stage: 'plan', phase: 'plan', activity: 'coordinator_plan', sessionId, text, truncated,
          key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null,
        }
      }
      if (out.decision === 'fail' && typeof out.reason === 'string' && out.reason.trim()) {
        const { text, truncated } = boundText(`Coordinated plan failed: ${stripControl(out.reason)}`)
        if (!text) return null
        return {
          stage: 'plan', phase: 'plan', activity: 'coordinator_plan', sessionId, text, truncated,
          key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null,
        }
      }
      return null
    }
    if (base === 'coordinate_step') {
      const taskId = typeof out.taskId === 'string' && out.taskId
        ? safeLabel(out.taskId, 80)
        : (isPlainObject(out.taskResult) && typeof out.taskResult.taskId === 'string'
          ? safeLabel(out.taskResult.taskId, 80)
          : (typeof state.taskId === 'string' ? safeLabel(state.taskId, 80) : ''))
      const role = safeLabel(
        typeof out.role === 'string' && out.role ? out.role : (typeof state.role === 'string' ? state.role : ''),
        40,
      )
      const head = ['task', taskId || '?', role].filter(Boolean).join(' ')
      let raw = ''
      let isCoordTaskResult = false
      if (typeof out.observation === 'string' && out.observation.trim().length > 0) {
        raw = `${head}: ${out.observation}`
      } else if (isPlainObject(out.taskResult)) {
        const answer = coordAnswerText(out.taskResult.answer)
        if (!answer.trim()) return null
        raw = `${head} finished: ${answer}`
        isCoordTaskResult = true
      } else if (out.decision === 'fail' && typeof out.reason === 'string' && out.reason.trim()) {
        raw = `Coordination failed: ${out.reason}`
      }
      if (!raw) return null
      const { text, truncated } = boundText(raw)
      if (!text) return null
      return {
        stage: 'coordinate', phase: 'coordinate', activity: 'coordinate_step', sessionId, text, truncated,
        key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null, isCoordTaskResult,
      }
    }
    if (base === 'coordinator_synth') {
      let raw = ''
      let isCoordSynthAnswer = false
      let coordSummary = ''
      if (out.decision === 'finish' && isPlainObject(out.answer) && typeof out.answer.text === 'string' && out.answer.text.trim()) {
        const answerBound = boundText(out.answer.text)
        raw = `Synthesis: ${out.answer.text}`
        isCoordSynthAnswer = true
        coordSummary = answerBound.text
        if (answerBound.truncated) truncated = true
      } else if (out.decision === 'fail' && typeof out.reason === 'string' && out.reason.trim()) {
        raw = `Synthesis failed: ${out.reason}`
      }
      if (!raw) return null
      const { text, truncated } = boundText(raw)
      if (!text) return null
      return {
        stage: 'synth', phase: 'synth', activity: 'coordinator_synth', sessionId, text, truncated,
        key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null, isCoordSynthAnswer,
        ...(isCoordSynthAnswer ? { coordSummary } : {}),
      }
    }
  }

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

  if (handler === 'kernel.system_step' && implementRefBase(ref)) {
    const base = implementRefBase(ref)
    const refMatch = implementRefIndex(ref)
    const stateStep = Number(state.step)
    const stepOrder = refMatch ?? (Number.isInteger(stateStep) && stateStep > 0 ? stateStep : null)
    if (base === 'propose_change') {
      const propose = isPlainObject(output.propose) ? output.propose : null
      if (!propose) return null
      let raw = ''
      if (propose.decision === 'tool' && typeof propose.observation === 'string' && propose.observation.trim()) {
        raw = formatInvestigateObservation(propose.observation)
      } else if (propose.decision === 'propose' && isPlainObject(propose.proposal)) {
        const summary = stripControl(propose.proposal.summary)
        const count = Array.isArray(propose.proposal.files) ? propose.proposal.files.length : 0
        raw = summary ? `Proposed change (${count} file${count === 1 ? '' : 's'}): ${summary}` : `Proposed change (${count} files).`
      } else if (propose.decision === 'ask' && typeof propose.question === 'string' && propose.question.trim()) {
        raw = `Asked: ${propose.question}`
      } else if (propose.decision === 'fail' && typeof propose.reason === 'string' && propose.reason.trim()) {
        raw = `Failed: ${propose.reason}`
      }
      if (!raw) return null
      const { text, truncated } = boundText(raw)
      if (!text) return null
      return {
        stage: 'propose', phase: 'propose', activity: 'propose_change', sessionId, text, truncated,
        key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null,
      }
    }
    if (base === 'repair_change') {
      const repair = isPlainObject(output.repair) ? output.repair : null
      if (!repair) return null
      let raw = ''
      if (repair.decision === 'repaired' && isPlainObject(repair.proposal)) {
        raw = `Revised proposal: ${stripControl(repair.proposal.summary)}`
      } else if (repair.decision === 'give_up') {
        raw = `Repair gave up: ${stripControl(repair.reason) || 'no reason recorded'}`
      }
      if (!raw) return null
      const { text, truncated } = boundText(raw)
      if (!text) return null
      return {
        stage: 'repair', phase: 'repair', activity: 'repair_change', sessionId, text, truncated,
        key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null,
      }
    }
    if (base === 'apply_change') {
      const apply = isPlainObject(output.apply) ? output.apply : null
      if (!apply) return null
      let raw = ''
      if (apply.status === 'applied') {
        const files = Array.isArray(apply.files) ? apply.files : []
        const paths = files.map((file) => stripControl(file?.path)).filter(Boolean)
        raw = `Applied ${files.length} file${files.length === 1 ? '' : 's'} in sandbox${paths.length ? `: ${paths.join(', ')}` : ''}`
      } else if (apply.status === 'refused') {
        raw = `Apply refused: ${stripControl(apply.reason) || 'no reason recorded'}`
      }
      if (!raw) return null
      const { text, truncated } = boundText(raw)
      if (!text) return null
      return {
        stage: 'apply', phase: 'apply', activity: 'apply_change', sessionId, text, truncated,
        key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null,
      }
    }
    if (base === 'verify_change') {
      const verify = isPlainObject(output.verify) ? output.verify : null
      if (!verify) return null
      const exitCode = Number.isFinite(Number(verify.exitCode)) ? Number(verify.exitCode) : 1
      const tail = stripControl(verify.tail)
      const raw = verify.passed === true
        ? `Verification passed (exit code ${exitCode}).${tail ? ` ${tail}` : ''}`
        : `Verification failed (exit code ${exitCode}).${tail ? ` ${tail}` : ''}`
      const { text, truncated } = boundText(raw)
      if (!text) return null
      return {
        stage: 'verify', phase: 'verify', activity: 'verify_change', sessionId, text, truncated,
        key: row.key, stepOrder: Number.isInteger(stepOrder) ? stepOrder : null,
      }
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

const evidenceFromRow = (row, finalInvestigateKey = null, finalCoordSynthKey = null) => {
  const { handler, ref, state } = row
  const output = isPlainObject(state.output) ? state.output : null
  if (!output) return []
  if (handler === 'kernel.system_step' && coordRefBase(ref)) {
    if (coordRefBase(ref) !== 'coordinator_synth' || row.key !== finalCoordSynthKey) return []
    const out = coordOutput('coordinator_synth', state)
    const raw = isPlainObject(out?.answer) && Array.isArray(out.answer.evidence) ? out.answer.evidence : []
    return raw.map(formatInvestigateEvidence).filter(Boolean)
  }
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

const buildImplementResult = (rows) => {
  let implementSeen = false
  let proposal = null
  let proposalIndex = -1
  let proposalOrder = -1
  let verification = null
  let verificationIndex = -1
  let verificationOrder = -1
  let apply = null
  let applyIndex = -1
  let applyOrder = -1
  let lastApproval = null
  let lastApprovalRevision = -1
  const approvalRows = []
  let order = 0

  for (const row of rows) {
    if (row.handler === 'host.approval' || row.handler === 'host.effect') {
      implementSeen = true
      if (row.handler === 'host.approval') {
        const revision = /^\d+$/.test(String(row.ref)) ? Number(row.ref) : 0
        if (revision >= lastApprovalRevision) {
          lastApproval = row
          lastApprovalRevision = revision
        }
        if (isPlainObject(row.state)) approvalRows.push({ revision, state: row.state })
      }
      continue
    }
    if (row.handler !== 'kernel.system_step') continue
    const base = implementRefBase(row.ref)
    if (!base) continue
    implementSeen = true
    const output = isPlainObject(row.state.output) ? row.state.output : null
    if (!output) continue
    const index = implementRefIndex(row.ref)
    const current = order++
    if (base === 'propose_change') {
      const propose = isPlainObject(output.propose) ? output.propose : null
      if (propose?.decision === 'propose' && isPlainObject(propose.proposal)) {
        if (index > proposalIndex || (index === proposalIndex && current > proposalOrder)) {
          proposal = propose.proposal
          proposalIndex = index
          proposalOrder = current
        }
      }
    } else if (base === 'repair_change') {
      const repair = isPlainObject(output.repair) ? output.repair : null
      if (repair?.decision === 'repaired' && isPlainObject(repair.proposal) && (index >= proposalIndex || proposal === null)) {
        proposal = repair.proposal
        proposalIndex = index
        proposalOrder = current
      }
    } else if (base === 'apply_change') {
      const value = isPlainObject(output.apply) ? output.apply : null
      if (value && (index > applyIndex || (index === applyIndex && current > applyOrder))) {
        apply = value
        applyIndex = index
        applyOrder = current
      }
    } else if (base === 'verify_change') {
      const value = isPlainObject(output.verify) ? output.verify : null
      if (value && (index > verificationIndex || (index === verificationIndex && current > verificationOrder))) {
        verification = value
        verificationIndex = index
        verificationOrder = current
      }
    }
  }

  if (!implementSeen) return null

  let proposalResult = null
  if (isPlainObject(proposal)) {
    const digest = typeof proposal.digest === 'string' ? proposal.digest : ''
    const scopeDigest = typeof proposal.scopeDigest === 'string' ? proposal.scopeDigest : ''
    const files = Array.isArray(proposal.files)
      ? proposal.files
        .filter(isPlainObject)
        .map((file) => ({
          path: cleanText(file.path, MAX_EVIDENCE_PATH_CHARS),
          kind: cleanText(file.kind, 20),
        }))
        .filter((file) => file.path && file.kind)
      : []
    const matchingApproval = approvalRows
      .filter((entry) => !entry.state.cleared
        && (entry.state.proposalDigest ?? entry.state.proposal_digest) === digest)
      .sort((a, b) => b.revision - a.revision)[0] ?? null
    const rejectApproval = lastApproval?.state?.action === 'reject'
    let status = 'proposed'
    if (apply) status = apply.status === 'applied' ? 'applied' : 'refused'
    else if (rejectApproval) status = 'rejected'
    else if (matchingApproval) status = 'approved'
    const expiresAtRaw = matchingApproval?.state?.expiresAt ?? matchingApproval?.state?.expires_at
    const expiresAt = Number(expiresAtRaw)
    const totalBytes = Number(proposal.totalBytes)
    const showExpiry = matchingApproval && status !== 'rejected' && status !== 'proposed'
    proposalResult = {
      status,
      summary: cleanText(proposal.summary, 2000),
      digest,
      scopeDigest,
      files,
      totalBytes: Number.isFinite(totalBytes) ? totalBytes : 0,
      verifyCommand: 'node --test',
      ...(showExpiry && Number.isFinite(expiresAt) ? { approvalExpiresAt: expiresAt } : {}),
    }
  }

  let verificationResult = null
  if (isPlainObject(verification)) {
    verificationResult = {
      passed: verification.passed === true,
      exitCode: Number.isFinite(Number(verification.exitCode)) ? Number(verification.exitCode) : 1,
      repairCount: Number.isFinite(Number(verification.repairCount)) ? Number(verification.repairCount) : 0,
      tail: cleanText(verification.tail, MAX_RESULT_TEXT),
    }
  }

  return { proposal: proposalResult, verification: verificationResult }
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
export function workflowResult({ run, activityRows, templateId, workflowTemplate } = {}) {
  const snapshot = isPlainObject(run) ? run : null
  const rawRows = parseRows(activityRows)
  const rows = rawRows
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
  let finalCoordSynthKey = null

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
    if (step.isCoordSynthAnswer) {
      summary = step.coordSummary ?? step.text
      finalCoordSynthKey = row.key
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
    for (const item of evidenceFromRow(row, finalInvestigateKey, finalCoordSynthKey)) {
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

  const implementResult = buildImplementResult(rows)
  const coordinationRun = isCoordinationRun(
    rows,
    templateId
      ?? (isPlainObject(workflowTemplate) ? workflowTemplate.id : undefined)
      ?? snapshot?.templateId
      ?? (isPlainObject(snapshot?.workflowTemplate) ? snapshot.workflowTemplate.id : undefined),
  )

  return {
    summary,
    steps,
    evidence,
    truncated,
    ...(coordinationRun ? { tasks: buildCoordinationTasks(ordered) } : {}),
    ...(implementResult ? { proposal: implementResult.proposal, verification: implementResult.verification } : {}),
  }
}
