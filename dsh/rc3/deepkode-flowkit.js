// [deepkode] FlowKit workflow service plugin (plan Task 5).
//
// Owns the Deepkode side of the FlowKit integration: workflow card creation +
// linkage rows, the bounded background driver loop per run, the activity
// callback bridge lifecycle, and the workflow service consumed by deepkode-api.
//
// Service `deepkodeFlowkit`:
//   available() -> boolean                    (integration on + configuration complete)
//   startWorkflow({project, cardId, title, description, confirmLocal, activities?}) -> {runId, cardId}
//   getWorkflow(runId) -> detail              (throws FLOWKIT_NOT_FOUND)
//   cancelWorkflow(runId) -> detail
//   resumeActiveWorkflows() -> count          (restart drivers for nonterminal rows)
//   getDefinition() -> {id, definition, layout, is_default, updated_at, available}
//   saveDefinition({definition, layout}) -> envelope   (validated + persisted; WORKFLOW_DEFINITION_INVALID)
//   resetDefinition() -> envelope             (deletes the stored row → pinned default)
//   stop()                                    (drivers first, then bridge + client)
//
// Configuration (env, see spec §6; composition config only carries serializable
// fields — activities/handlers are NEVER passed through composition YAML/JSON):
//   DEEPKODE_FLOWKIT_SOCKET                    — integration off when unset
//   DEEPKODE_FLOWKIT_ACTIVITY_SOCKET           — default <DEEPKODE_DB dir>/flowkit-activity.sock
//   DEEPKODE_FLOWKIT_ACTIVITY_TOKEN            — required when enabled
//   DEEPKODE_FLOWKIT_NAMESPACE                 — default deepkode
//   DEEPKODE_FLOWKIT_HANDLER_REGISTRY_VERSION  — default deepkode-v1
//   DEEPKODE_FLOWKIT_WORKER                    — default deepkode-node
//
// Activity handlers are resolved in this order: config.activities (tests inject
// createScriptedActivities(...)), an injected activitiesFactory, otherwise a
// dynamic import of ./flowkit-activities.js → createFlowkitActivities(...).
// If no implementation is available, startWorkflow returns a typed
// FLOWKIT_ACTIVITIES_MISSING error (no scripted production default exists).
import { createHmac, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createFlowKitClient } from './flowkit-client.mjs'
import { createFlowkitActivityBridge } from './flowkit-activity-bridge.js'
import {
  FLOWKIT_DEFINITION,
  FLOWKIT_DEFINITION_JSON,
  compileWorkflowDefinition,
  isHumanWorkflowAction,
  resolveWorkflowAction,
  sanitizeWorkflowLayout,
  validateWorkflowDefinition,
} from './flowkit-definition.js'
import { normalizeWorkflowTemplate } from './flowkit-template.js'
import {
  INVESTIGATE_DEFINITION_ID,
  compileInvestigateDefinition,
  normalizeInvestigateTemplate,
} from './flowkit-investigate-template.js'
import { createInvestigateActivities, mergeInvestigateHandlers } from './flowkit-investigate.js'
import {
  IMPLEMENT_DEFINITION_ID,
  compileImplementDefinition,
  normalizeImplementTemplate,
} from './flowkit-implement-template.js'
import {
  createImplementActivities,
  latestProposalForRun,
  mergeImplementHandlers,
} from './flowkit-implement.js'
import {
  COORD_DEFINITION_ID,
  compileCoordinateDefinition,
  normalizeCoordinateTemplate,
} from './flowkit-coordinate-template.js'
import { createCoordinationActivities, mergeCoordinationHandlers } from './flowkit-coordination.js'
import { goalOutcome } from './flowkit-outcome.mjs'
import { workflowResult } from './flowkit-result.mjs'
import {
  MAX_ACTIVITIES,
  MAX_ARTIFACTS,
  MAX_TRANSITIONS,
  extractSessionToolChanges,
  extractTransitions,
  isPlainObject,
  normalizeObservedChanges,
  parseJsonObject,
  parseReportedArtifacts,
  safeLabel,
  safeSessionId,
} from './flowkit-evidence.js'

export const name = 'deepkode-flowkit'
export const inject = ['deepkodeBoard', 'deepkodeStorage', 'deepkodeTasks']

// Card title for an investigation started from a natural-language goal: the
// first non-empty line, whitespace-collapsed and clipped, so goal-created
// cards never show as '(untitled)'.
export function deriveInvestigateTitle(goal) {
  const line = String(goal ?? '').split(/\r?\n/).find((entry) => entry.trim().length > 0) ?? ''
  const collapsed = line.replace(/\s+/g, ' ').trim()
  if (!collapsed) return '(untitled)'
  return collapsed.length > 100 ? `${collapsed.slice(0, 99).trimEnd()}\u2026` : collapsed
}

const TERMINAL_STATUSES = new Set(['Completed', 'Failed', 'Cancelled', 'Terminated'])
const MAX_BRIEF_TITLE = 512
const MAX_BRIEF_DESCRIPTION = 32 * 1024

const flowkitError = (message, code) => Object.assign(new Error(message), { code })

/** First defined/nonempty value; composition config passes nulls for unset env. */
const pick = (...values) => values.find((v) => v !== undefined && v !== null && v !== '') ?? null

function defaultActivitySocket() {
  const dbPath = process.env.DEEPKODE_DB ?? 'deepkode.sqlite'
  return join(dirname(dbPath), 'flowkit-activity.sock')
}

function normalizeConfig(config = {}) {
  const socket = pick(config.socket, process.env.DEEPKODE_FLOWKIT_SOCKET)
  return {
    socket,
    activitySocket: pick(config.activitySocket, process.env.DEEPKODE_FLOWKIT_ACTIVITY_SOCKET) ?? defaultActivitySocket(),
    activityToken: pick(config.activityToken, process.env.DEEPKODE_FLOWKIT_ACTIVITY_TOKEN),
    namespace: pick(config.namespace, process.env.DEEPKODE_FLOWKIT_NAMESPACE) ?? 'deepkode',
    handlerRegistryVersion: pick(config.handlerRegistryVersion, process.env.DEEPKODE_FLOWKIT_HANDLER_REGISTRY_VERSION) ?? 'deepkode-v1',
    worker: pick(config.worker, process.env.DEEPKODE_FLOWKIT_WORKER) ?? 'deepkode-node',
    localMode: Boolean(config.localMode),
    // Production sets DEEPKODE_DB beside the real state dir; keep the sandbox
    // and its effect ledger next to the durable database instead of the staged
    // runtime copy.
    stateDir: typeof config.stateDir === 'string' && config.stateDir
      ? config.stateDir
      : (typeof process.env.DEEPKODE_DB === 'string' && process.env.DEEPKODE_DB ? dirname(process.env.DEEPKODE_DB) : null),
    sandboxRoot: typeof config.sandboxRoot === 'string' && config.sandboxRoot ? config.sandboxRoot : null,
    clientTimeoutMs: Number(config.clientTimeoutMs ?? 60_000),
    /** Work blocks on the sidecar for a whole branch task: keep it past the
     * FlowKit activity timeout (30 min default) so a long task is not aborted. */
    workTimeoutMs: Number(pick(config.workTimeoutMs, process.env.DEEPKODE_FLOWKIT_WORK_TIMEOUT_MS) ?? 1_900_000),
    /** How long the driver keeps backing off across a transient executor outage. */
    transientWindowMs: Number(config.transientWindowMs ?? 120_000),
  }
}

/** Tolerant task extraction from a FlowKit run snapshot. While a plan is
 * active the branch outcomes carry the live task rows; once it joins (branches
 * nil) the interpreter's settled orchestration step result carries the final
 * task statuses. */
const BRANCH_TASK_STATUS = {
  Pending: 'pending',
  Retrying: 'retrying',
  Succeeded: 'completed',
  Failed: 'failed',
  Cancelled: 'cancelled',
}

function branchOutcomeTasks(run) {
  const branches = run?.branches
  if (!branches || typeof branches !== 'object') return []
  const out = []
  for (const branch of Object.values(branches)) {
    if (!branch || typeof branch !== 'object') continue
    const outcomes = branch.outcomes
    if (outcomes && typeof outcomes === 'object' && !Array.isArray(outcomes)) {
      out.push(
        ...Object.values(outcomes)
          .filter((outcome) => outcome && typeof outcome === 'object')
          .map((outcome) => ({
            id: outcome.task_id ?? undefined,
            status: BRANCH_TASK_STATUS[outcome.status] ?? String(outcome.status ?? '').toLowerCase(),
            summary: outcome.result?.summary ?? outcome.last_error ?? undefined,
          })),
      )
      continue
    }
    const tasks = branch.tasks ?? branch.plan?.tasks
    if (Array.isArray(tasks)) out.push(...tasks)
  }
  return out
}

function stepResultTasks(run) {
  const steps = run?.projections?.kernelState?.stepResults
  if (!steps || typeof steps !== 'object') return []
  const out = []
  for (const result of Object.values(steps)) {
    if (Array.isArray(result?.tasks) && result.tasks.length > 0) out.push(...result.tasks)
  }
  return out
}

function extractTasks(run) {
  if (!run || typeof run !== 'object') return []
  if (Array.isArray(run.tasks)) return run.tasks
  const out = branchOutcomeTasks(run)
  if (out.length > 0) return out
  return stepResultTasks(run)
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

function normalizeActivityStatus(value) {
  if (typeof value !== 'string') return null
  const status = value.trim()
  if (!status) return null
  return TASK_STATUS[status] ?? TASK_STATUS[status.toLowerCase()] ?? safeLabel(status, 40).toLowerCase()
}

function runStatusToActivity(status) {
  const value = typeof status === 'string' ? status.toLowerCase() : ''
  if (value === 'running' || value === 'starting') return 'running'
  if (value === 'pending') return 'pending'
  if (value === 'failed') return 'failed'
  if (value === 'cancelled' || value === 'terminated') return 'cancelled'
  return 'unknown'
}

function parseOperationKey(runId, key) {
  if (typeof key !== 'string' || !key.startsWith(`${runId}:`)) return null
  const rest = key.slice(runId.length + 1)
  const split = rest.indexOf(':')
  if (split <= 0) return null
  const handler = rest.slice(0, split)
  const ref = rest.slice(split + 1)
  if (!handler || !ref) return null
  return { handler, ref }
}

function activityLabel(handler, ref) {
  if (handler === 'kernel.system_step') {
    if (ref === 'triage') return 'Triage'
    if (ref === 'assess_code') return 'Assess code'
    return `System step ${safeLabel(ref, 80)}`
  }
  if (handler === 'kernel.plan') return 'Plan'
  if (handler === 'kernel.synthesize') return 'Synthesize'
  if (handler === 'kernel.branch_task') return `Task ${safeLabel(ref, 80)}`
  const suffix = ref !== 'main' ? ` ${safeLabel(ref, 80)}` : ''
  return `${safeLabel(handler, 80)}${suffix}`
}

/**
 * Build the workflow service. Tests instantiate this directly with injected
 * fakes (clientFactory/activities/createBridge); production goes through
 * apply(), which only ever passes serializable composition config.
 */
export function createFlowkitService({
  board,
  storage,
  tasks,
  config = {},
  clientFactory,
  activities,
  activitiesFactory,
  createBridge,
  activityContext,
  kb,
  readSessionEvents = null,
  pollDelayMs = 100,
  /** Idle cycles before the run is reported stalled (100ms default poll). */
  maxIdleCycles = 600,
  now,
} = {}) {
  if (!board) throw new TypeError('createFlowkitService: board is required')
  if (!storage) throw new TypeError('createFlowkitService: storage is required')

  const cfg = normalizeConfig(config)
  const nowMs = typeof now === 'function' ? now : () => Date.now()
  const client = (cfg.socket && cfg.activityToken)
    ? (clientFactory ?? ((options) => createFlowKitClient(options)))({
        socketPath: cfg.socket,
        timeoutMs: cfg.clientTimeoutMs,
      })
    : null

  const drivers = new Map() // run_id -> settled driver promise
  const cancelledRuns = new Set()
  let serviceStopped = false
  let bridge = null

  const namespace = () => cfg.namespace
  const isStopped = (runId) => serviceStopped || cancelledRuns.has(runId)
  const wakeCallbacks = new Map()
  const wakePending = new Set()
  const wakeRun = (runId) => {
    const wake = wakeCallbacks.get(runId)
    if (wake) {
      wakeCallbacks.delete(runId)
      wake()
      return
    }
    wakePending.add(runId)
  }
  // Driver sleep that a reply/cancel/stop can cut short; the durable linkage
  // row and executor snapshot remain the source of truth.
  const delayRun = (runId, ms) => new Promise((resolve) => {
    if (wakePending.delete(runId)) {
      resolve()
      return
    }
    let done = false
    let timer = null
    const finish = () => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      if (wakeCallbacks.get(runId) === finish) wakeCallbacks.delete(runId)
      resolve()
    }
    timer = setTimeout(finish, ms)
    wakeCallbacks.set(runId, finish)
  })

  /**
   * Transient classification for driver calls: typed gRPC ABORTED
   * (lease/conflict, code 10) and UNAVAILABLE (code 14) plus every untyped
   * error (a dead/restarting executor surfaces as a plain transport error)
   * are retryable outages; any other typed status is a real failure.
   */
  const isTransient = (error) => {
    const code = error?.code
    if (typeof code === 'number') return code === 10 || code === 14
    return !(error instanceof Error && error.name === 'TypeError')
  }

  const available = () => Boolean(cfg.socket && cfg.activityToken && client)

  function assertAvailable() {
    if (!cfg.socket) throw flowkitError('FlowKit executor is unavailable (DEEPKODE_FLOWKIT_SOCKET is not set)', 'FLOWKIT_UNAVAILABLE')
    if (!cfg.activityToken) throw flowkitError('FlowKit integration is enabled but DEEPKODE_FLOWKIT_ACTIVITY_TOKEN is missing', 'FLOWKIT_UNAVAILABLE')
    if (!client) throw flowkitError('FlowKit client is unavailable', 'FLOWKIT_UNAVAILABLE')
  }

  // ---------- Editable workflow definition template ----------
  // The template is single-slot: the active definition lives under the pinned
  // default's id. getDefinition/saveDefinition/resetDefinition never require
  // the executor (edits apply to future runs only), and storages without
  // workflow-definition methods (older test fakes) fall back to the pinned
  // default read-only.

  /** The stored template row (null = pinned default is active). */
  function storedDefinitionRow() {
    try {
      if (typeof storage.getWorkflowDefinition !== 'function') return null
      return storage.getWorkflowDefinition(FLOWKIT_DEFINITION.id) ?? null
    } catch (error) {
      console.warn(`[deepkode-flowkit] workflow-definition read failed: ${error?.message ?? error}`)
      return null
    }
  }

  /** Envelope for the definition state; available reflects executor readiness only. */
  const definitionEnvelope = (definition, layout, isDefault, updatedAt) => ({
    id: FLOWKIT_DEFINITION.id,
    definition,
    layout,
    is_default: isDefault,
    updated_at: updatedAt,
    available: available(),
  })

  const defaultEnvelope = () =>
    definitionEnvelope(FLOWKIT_DEFINITION, {}, true, null)

  function getDefinition() {
    const row = storedDefinitionRow()
    if (!row) return defaultEnvelope()
    let definition
    try { definition = JSON.parse(row.definition_json) } catch { definition = null }
    if (!isStoredDefinitionUsable(definition)) return defaultEnvelope()
    const normalized = normalizeWorkflowTemplate(definition)
    let layout
    try { layout = JSON.parse(row.layout_json ?? '{}') } catch { layout = {} }
    if (layout === null || typeof layout !== 'object' || Array.isArray(layout)) layout = {}
    return definitionEnvelope(normalized, layout, false, row.updated_at ?? null)
  }

  function saveDefinition({ definition, layout } = {}) {
    try {
      validateWorkflowDefinition(definition)
    } catch (error) {
      throw flowkitError(error?.message ?? 'definition failed validation', 'WORKFLOW_DEFINITION_INVALID')
    }
    if (definition.id !== FLOWKIT_DEFINITION.id) {
      throw flowkitError(
        `the editable template must keep id '${FLOWKIT_DEFINITION.id}' (got '${definition.id}')`,
        'WORKFLOW_DEFINITION_INVALID',
      )
    }
    const normalized = normalizeWorkflowTemplate(definition)
    const cleanLayout = sanitizeWorkflowLayout(layout)
    if (typeof storage.upsertWorkflowDefinition !== 'function') {
      throw flowkitError('workflow definition storage is unavailable (storage has no workflow-definition methods)', 'FLOWKIT_UNAVAILABLE')
    }
    const row = storage.upsertWorkflowDefinition({
      id: FLOWKIT_DEFINITION.id,
      definition_json: JSON.stringify(normalized),
      layout_json: JSON.stringify(cleanLayout),
    })
    return definitionEnvelope(normalized, cleanLayout, false, row?.updated_at ?? null)
  }

  function resetDefinition() {
    try {
      if (typeof storage.deleteWorkflowDefinition === 'function') {
        storage.deleteWorkflowDefinition(FLOWKIT_DEFINITION.id)
      }
    } catch (error) {
      console.warn(`[deepkode-flowkit] workflow-definition reset failed: ${error?.message ?? error}`)
    }
    return defaultEnvelope()
  }

  /** A stored row is usable only when it parses and keeps the template id. */
  function isStoredDefinitionUsable(definition) {
    return (
      definition !== null
      && typeof definition === 'object'
      && !Array.isArray(definition)
      && definition.id === FLOWKIT_DEFINITION.id
    )
  }

  /** Parsed active stored template, or null when the pinned default is active. */
  function storedTemplateObject() {
    const row = storedDefinitionRow()
    if (!row || typeof row.definition_json !== 'string' || row.definition_json.length === 0) return null
    try {
      const parsed = JSON.parse(row.definition_json)
      return isStoredDefinitionUsable(parsed) ? normalizeWorkflowTemplate(parsed) : null
    } catch {
      return null
    }
  }

  /** The definition JSON the next started workflow is pinned to.
   * Host-owned activities/rules are stripped: FlowKit receives only the
   * portable stage/action definition. The default keeps the exact filed JSON. */
  function activeDefinitionJson() {
    const parsed = storedTemplateObject()
    if (parsed) return JSON.stringify(compileWorkflowDefinition(parsed))
    return FLOWKIT_DEFINITION_JSON
  }

  /** Full authored template (graph + activities + rules) pinned on the run row. */
  function activeWorkflowTemplate() {
    const parsed = storedTemplateObject()
    if (parsed) return JSON.parse(JSON.stringify(parsed))
    return JSON.parse(JSON.stringify(FLOWKIT_DEFINITION))
  }

  /** Stored investigate template row (id deepkode-investigate) or defaults pinned in code. */
  function activeInvestigateTemplate() {
    try {
      if (typeof storage.getWorkflowDefinition === 'function') {
        const row = storage.getWorkflowDefinition(INVESTIGATE_DEFINITION_ID)
        if (row && typeof row.definition_json === 'string' && row.definition_json.trim().length > 0) {
          const parsed = JSON.parse(row.definition_json)
          if (isPlainObject(parsed) && (parsed.id === undefined || parsed.id === INVESTIGATE_DEFINITION_ID)) {
            return normalizeInvestigateTemplate(parsed)
          }
        }
      }
    } catch {
      // corrupt/missing stored row -> pinned defaults
    }
    return normalizeInvestigateTemplate({})
  }

  /** Stored implement template row (id deepkode-implement) or defaults pinned in code. */
  function activeImplementTemplate() {
    try {
      if (typeof storage.getWorkflowDefinition === 'function') {
        const row = storage.getWorkflowDefinition(IMPLEMENT_DEFINITION_ID)
        if (row && typeof row.definition_json === 'string' && row.definition_json.trim().length > 0) {
          const parsed = JSON.parse(row.definition_json)
          if (isPlainObject(parsed) && (parsed.id === undefined || parsed.id === IMPLEMENT_DEFINITION_ID)) {
            return normalizeImplementTemplate(parsed)
          }
        }
      }
    } catch {
      // corrupt/missing stored row -> pinned defaults
    }
    return normalizeImplementTemplate({})
  }

  /** Stored coordination template row (id deepkode-coordination) or defaults pinned in code. */
  function activeCoordinateTemplate() {
    try {
      if (typeof storage.getWorkflowDefinition === 'function') {
        const row = storage.getWorkflowDefinition(COORD_DEFINITION_ID)
        if (row && typeof row.definition_json === 'string' && row.definition_json.trim().length > 0) {
          const parsed = JSON.parse(row.definition_json)
          if (isPlainObject(parsed) && (parsed.id === undefined || parsed.id === COORD_DEFINITION_ID)) {
            return normalizeCoordinateTemplate(parsed)
          }
        }
      }
    } catch {
      // corrupt/missing stored row -> pinned defaults
    }
    return normalizeCoordinateTemplate({})
  }

  // ---------- Human update validation / wait identity / view ----------

  const parseContext = (row) => {
    try {
      const parsed = JSON.parse(row?.context_json ?? '{}')
      return isPlainObject(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  const pinnedTemplate = (row) => {
    const context = parseContext(row)
    const raw = context.workflowTemplate
    if (isPlainObject(raw) && raw.id === IMPLEMENT_DEFINITION_ID) return normalizeImplementTemplate(raw)
    if (isPlainObject(raw)) return normalizeWorkflowTemplate(raw)
    return normalizeWorkflowTemplate(FLOWKIT_DEFINITION)
  }

  /** Verify the persisted run -> project -> card linkage and pinned context. */
  const linkageFor = (row) => {
    if (!row) return { ok: false, reason: 'run' }
    if (row.namespace !== cfg.namespace) return { ok: false, reason: 'namespace' }
    const pid = row.project_id
    const cid = row.card_id
    if (typeof pid !== 'string' || pid.length === 0 || typeof cid !== 'string' || cid.length === 0) {
      return { ok: false, reason: 'ids' }
    }
    const project = board.projection?.projects?.[pid]
    if (!project) return { ok: false, reason: 'project' }
    const card = project.cards?.[cid]
    if (!card) return { ok: false, reason: 'card' }
    if (card.id !== undefined && card.id !== cid) return { ok: false, reason: 'card' }
    if (typeof storage.getCard === 'function') {
      let storedCard = null
      try { storedCard = storage.getCard(cid) } catch { storedCard = null }
      if (storedCard && storedCard.project_id !== undefined && storedCard.project_id !== pid) {
        return { ok: false, reason: 'stored-card' }
      }
    }
    const context = parseContext(row)
    if (typeof context.projectId === 'string' && context.projectId !== pid) {
      return { ok: false, reason: 'context-project' }
    }
    if (typeof context.cardId === 'string' && context.cardId !== cid) {
      return { ok: false, reason: 'context-card' }
    }
    if (typeof context.organizationId === 'string' && context.organizationId !== pid) {
      return { ok: false, reason: 'context-organization' }
    }
    const snapshot = parseStoredRun(row)
    const pinRunId = snapshot?.pin?.run_id
    if (typeof pinRunId === 'string' && pinRunId !== row.run_id) {
      return { ok: false, reason: 'pin' }
    }
    const input = snapshot?.input
    if (isPlainObject(input)) {
      if (typeof input.projectId === 'string' && input.projectId !== pid) return { ok: false, reason: 'input-project' }
      if (typeof input.cardId === 'string' && input.cardId !== cid) return { ok: false, reason: 'input-card' }
      if (typeof input.organizationId === 'string' && input.organizationId !== pid) {
        return { ok: false, reason: 'input-organization' }
      }
    }
    return { ok: true, project, card, context }
  }

  // Server-issued, opaque identity for one (namespace, run, revision) wait;
  // a reply for another run or stale revision cannot reuse it.
  const waitIdFor = (runId, revision) => {
    const digest = createHmac('sha256', cfg.activityToken ?? '')
      .update(`${cfg.namespace}\u0000${runId}\u0000${String(revision)}`)
      .digest('hex')
    return `wait-${digest.slice(0, 40)}`
  }

  const isEligibleOwnerWait = (run) => {
    if (!isPlainObject(run) || run.status !== 'Waiting') return false
    const kernelState = run.projections?.kernelState
    if (!isPlainObject(kernelState)) return false
    const phase = kernelState.phase
    const pendingRole = kernelState.state?.pendingRole
    return pendingRole === 'owner' && phase === 'human'
  }

  /** Declared human actions of the pinned template at one stage, in declaration order. */
  const waitActionsFor = (template, stageName) => {
    if (typeof stageName !== 'string' || stageName.length === 0) return []
    const stages = isPlainObject(template?.stages) ? template.stages : {}
    const stage = isPlainObject(stages[stageName]) ? stages[stageName] : null
    if (!stage) return []
    const names = []
    const seen = new Set()
    const add = (name) => {
      if (typeof name === 'string' && name.length > 0 && !seen.has(name)) {
        seen.add(name)
        names.push(name)
      }
    }
    if (isPlainObject(stage.actions)) for (const name of Object.keys(stage.actions)) add(name)
    if (isPlainObject(template.actions)) for (const name of Object.keys(template.actions)) add(name)
    return names.filter((name) => {
      const action = resolveWorkflowAction(template, stageName, name)
      return action !== null && isHumanWorkflowAction(action)
    })
  }

  const waitIdentityFor = (row, run) => {
    if (!cfg.activityToken || !isEligibleOwnerWait(run)) return null
    const pinRunId = run?.pin?.run_id
    if (typeof pinRunId === 'string' && row?.run_id && pinRunId !== row.run_id) return null
    const linkage = linkageFor(row)
    if (!linkage.ok) return null
    const revision = revisionValue(run)
    if (revision === null) return null
    return waitIdFor(row.run_id, revision.toString())
  }

  const invalidUpdate = (message) => flowkitError(message, 'FLOWKIT_INVALID_REQUEST')

  const normalizeUpdateOperationId = (value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256 || !/^[\x21-\x7e]+$/.test(value)) {
      throw invalidUpdate('update operationId must be a non-empty printable string of at most 256 characters')
    }
    return value
  }

  const normalizeUpdateRevision = (value) => {
    if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
      return { text: value, big: BigInt(value) }
    }
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      return { text: String(value), big: BigInt(value) }
    }
    throw invalidUpdate('update expectedRevision must be a canonical decimal string')
  }

  const normalizeUpdateAction = (value) => {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw invalidUpdate('update action must be a non-empty action name')
    }
    return value
  }

  const MAX_UPDATE_NOTE_CHARS = 4000

  const normalizeUpdateNote = (value) => {
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw invalidUpdate('update note must be a string')
    if ([...value].length > MAX_UPDATE_NOTE_CHARS) {
      throw invalidUpdate(`update note exceeds ${MAX_UPDATE_NOTE_CHARS} characters`)
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
      throw invalidUpdate('update note contains an unsupported control character')
    }
    return value
  }

  const normalizeUpdateProposalDigest = (value) => {
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw invalidUpdate('update proposalDigest must be a string')
    if (value.length > 200) throw invalidUpdate('update proposalDigest exceeds 200 characters')
    return value
  }

  const UPDATE_OPTION_KEYS = new Set(['operationId', 'expectedRevision', 'action', 'confirmLocal', 'waitId', 'note', 'proposalDigest'])

  const validateUpdateOptions = (options) => {
    if (!isPlainObject(options)) throw invalidUpdate('update body must be a plain object')
    for (const key of Object.keys(options)) {
      if (!UPDATE_OPTION_KEYS.has(key)) throw invalidUpdate(`unsupported update field '${key}'`)
    }
    if (typeof options.waitId !== 'string' || options.waitId.length === 0 || options.waitId.length > 200
      || /[\u0000-\u001f\u007f\s]/.test(options.waitId)) {
      throw invalidUpdate('update waitId is required')
    }
    if (options.confirmLocal !== undefined && typeof options.confirmLocal !== 'boolean') {
      throw invalidUpdate('update confirmLocal must be a boolean')
    }
    const note = normalizeUpdateNote(options.note)
    const proposalDigest = normalizeUpdateProposalDigest(options.proposalDigest)
    return {
      operationId: normalizeUpdateOperationId(options.operationId),
      revision: normalizeUpdateRevision(options.expectedRevision),
      action: normalizeUpdateAction(options.action),
      confirmLocal: options.confirmLocal === true,
      waitId: options.waitId,
      ...(note !== undefined ? { note } : {}),
      ...(proposalDigest !== undefined ? { proposalDigest } : {}),
    }
  }

  const validateUpdateAction = (template, action, snapshot, expectedRevisionBig) => {
    const stages = isPlainObject(template?.stages) ? template.stages : {}
    const snapshotStage = typeof snapshot?.stage === 'string' && snapshot.stage.length > 0 ? snapshot.stage : null
    const snapshotRevision = revisionValue(snapshot)
    const sameRevision = snapshotStage !== null
      && snapshotRevision !== null
      && snapshotRevision === expectedRevisionBig
      && !TERMINAL_STATUSES.has(snapshot?.status)
    if (sameRevision) {
      const actionDef = resolveWorkflowAction(template, snapshotStage, action)
      if (actionDef === null) {
        throw invalidUpdate(
          `update action '${action}' is not a human action of the pinned workflow definition at stage '${snapshotStage}'`,
        )
      }
      if (!isHumanWorkflowAction(actionDef)) {
        throw invalidUpdate(`update action '${action}' is not a human action of the pinned workflow definition`)
      }
      return
    }
    // Replay after the run advanced still has to name a human action from the
    // pinned definition; the executor remains authoritative for the stage.
    let found = false
    let human = false
    for (const stageName of Object.keys(stages)) {
      const actionDef = resolveWorkflowAction(template, stageName, action)
      if (actionDef === null) continue
      found = true
      if (isHumanWorkflowAction(actionDef)) { human = true; break }
    }
    if (!found && isPlainObject(template?.actions)
      && Object.prototype.hasOwnProperty.call(template.actions, action)) {
      found = true
      human = isHumanWorkflowAction(template.actions[action])
    }
    if (!found || !human) {
      throw invalidUpdate(`update action '${action}' is not a human action of the pinned workflow definition`)
    }
  }

  const updateExecutorError = (error) => {
    if (error && typeof error === 'object' && typeof error.code === 'string'
      && /^(FLOWKIT_|LOCAL_|WORKFLOW_)/.test(error.code)) return error
    const code = error?.code
    const message = String(error?.grpcMessage ?? error?.message ?? 'workflow update failed')
    if (typeof code !== 'number') {
      return flowkitError(message, 'FLOWKIT_UNAVAILABLE')
    }
    if (code === 3) {
      if (/cannot accept updates|terminal|run is (Completed|Failed|Cancelled|Terminated)/i.test(message)) {
        return flowkitError(message, 'FLOWKIT_UPDATE_REJECTED')
      }
      return flowkitError(message, 'FLOWKIT_INVALID_REQUEST')
    }
    if (code === 5) return flowkitError(message, 'FLOWKIT_NOT_FOUND')
    if (code === 6 || (code === 10 && message === 'duplicate_operation')) {
      return flowkitError(message, 'FLOWKIT_UPDATE_CONFLICT')
    }
    if (code === 7 || code === 16) return flowkitError(message, 'FLOWKIT_UPDATE_FORBIDDEN')
    if (code === 9) {
      if (/stale|revision|conflict|expired/i.test(message)) return flowkitError(message, 'FLOWKIT_UPDATE_STALE')
      return flowkitError(message, 'FLOWKIT_UPDATE_REJECTED')
    }
    if (code === 10) return flowkitError(message, 'FLOWKIT_UPDATE_STALE')
    if (code === 14) return flowkitError(message, 'FLOWKIT_UNAVAILABLE')
    return error instanceof Error ? error : flowkitError(message, 'FLOWKIT_UNAVAILABLE')
  }

  async function buildWorkflowView(row, run) {
    const effective = isPlainObject(run) ? run : parseStoredRun(row)
    const detail = await buildWorkflowDetail(row, effective)
    const revision = revisionValue(effective)
    const view = {
      run_id: row.run_id,
      card_id: row.card_id,
      project_id: row.project_id,
      status: effective?.status ?? row.status,
      stage: effective?.stage ?? row.stage,
      tasks: extractTasks(effective),
      workflow: effective ?? {},
      revision: revision === null ? null : revision.toString(),
      outcome: detail.outcome,
      result: detail.result,
      detail,
    }
    const waitId = waitIdentityFor(row, effective)
    if (waitId) {
      view.waitId = waitId
      view.wait_id = waitId
      const stageName = typeof effective?.stage === 'string' && effective.stage.length > 0
        ? effective.stage
        : row.stage
      const waitActions = waitActionsFor(pinnedTemplate(row), stageName)
      view.waitActions = waitActions
      view.wait_actions = waitActions
    }
    return view
  }

  /** Resolve activity handlers: injected map → injected factory → dynamic import (production). */
  async function resolveActivities(injectedActivities) {
    const templateActivities = (base) => {
      if (!base) return base
      if (typeof base === 'function') return base
      const investigate = createInvestigateActivities({
        ...(activityContext ?? {}),
        ...(kb !== undefined ? { kb } : {}),
      })
      const implement = createImplementActivities({
        ...(activityContext ?? {}),
        ...(kb !== undefined ? { kb } : {}),
        ...(cfg.stateDir ? { stateDir: cfg.stateDir } : {}),
        ...(cfg.sandboxRoot ? { sandboxRoot: cfg.sandboxRoot } : {}),
      })
      const coordination = createCoordinationActivities({
        ...(activityContext ?? {}),
        ...(kb !== undefined ? { kb } : {}),
      })
      return mergeCoordinationHandlers(
        mergeImplementHandlers(mergeInvestigateHandlers(base, investigate), implement),
        coordination,
      )
    }
    if (injectedActivities) return templateActivities(injectedActivities)
    if (activities) return templateActivities(activities)
    const factory = activitiesFactory ?? (async () => {
      const mod = await import('./flowkit-activities.js')
      if (typeof mod.createFlowkitActivities !== 'function') return null
      return mod.createFlowkitActivities(activityContext ?? {})
    })
    return templateActivities(await factory())
  }

  /** Start the activity callback bridge once, before any run reaches the executor. */
  async function ensureBridge(handlers) {
    if (bridge) return bridge
    const factory = createBridge ?? ((options) => createFlowkitActivityBridge(options))
    bridge = factory({ socketPath: cfg.activitySocket, token: cfg.activityToken, handlers })
    await bridge.start()
    return bridge
  }

  const parseStoredRun = (row) => {
    try {
      const parsed = JSON.parse(row?.run_json ?? '{}')
      return isPlainObject(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  const revisionValue = (run) => {
    const value = run?.revision
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null
    }
    if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
      try { return BigInt(value) } catch { return null }
    }
    return null
  }

  /**
   * Persist a run snapshot monotonically: terminal rows never regress to a
   * nonterminal status, and an older revision never overwrites a newer one.
   * Returns the effective snapshot now represented by the linkage row.
   */
  function persistSnapshot(runId, run) {
    if (!isPlainObject(run)) return null
    const row = storage.getWorkflowRun(runId)
    if (!row) return run
    const existingRun = parseStoredRun(row)
    const existingStatus = row.status ?? existingRun.status
    const incomingStatus = run.status ?? existingStatus ?? 'Running'
    if (TERMINAL_STATUSES.has(existingStatus) && !TERMINAL_STATUSES.has(incomingStatus)) {
      return existingRun
    }
    const incomingRevision = revisionValue(run)
    const existingRevision = revisionValue(existingRun)
    if (incomingRevision !== null && existingRevision !== null && incomingRevision < existingRevision) {
      return existingRun
    }
    if (TERMINAL_STATUSES.has(existingStatus) && TERMINAL_STATUSES.has(incomingStatus)
      && existingStatus !== incomingStatus
      && incomingRevision !== null && existingRevision !== null
      && incomingRevision <= existingRevision) {
      return existingRun
    }
    storage.updateWorkflowRun(runId, {
      status: incomingStatus,
      stage: run.stage ?? existingRun.stage ?? row.stage ?? '',
      run_json: JSON.stringify(run),
    })
    return run
  }

  async function failRun(runId, error) {
    const row = storage.getWorkflowRun(runId)
    if (!row || TERMINAL_STATUSES.has(row.status)) return
    storage.updateWorkflowRun(runId, {
      status: 'Failed',
      stage: row.stage,
      run_json: JSON.stringify({ status: 'Failed', error: String(error?.message ?? error) }),
    })
  }

  /**
   * One guarded driver call: transient outages (a restarting executor, a
   * lease/conflict race) back off and retry until the shared transient window
   * closes; only then does the error surface and fail the run. Any success
   * resets the outage clock.
   */
  async function guarded(runId, fn, outageState) {
    try {
      const result = await fn()
      outageState.since = null
      return result
    } catch (error) {
      if (isStopped(runId)) return null
      if (!isTransient(error)) throw error
      const since = outageState.since ?? Date.now()
      if (Date.now() - since > cfg.transientWindowMs) throw error
      outageState.since = since
      await delayRun(runId, Math.min(outageState.backoff, 2000))
      outageState.backoff *= 2
      return null
    }
  }

  /** Driver loop per plan Task 5: poll status → persist → work → tick + backoff. */
  async function drive(runId) {
    let idle = 0
    const outage = { since: null, backoff: 250 }
    while (!isStopped(runId)) {
      const status = await guarded(runId, () => client.status({ namespace: cfg.namespace, runId }), outage)
      if (isStopped(runId)) return
      if (!status) { idle = 0; continue }
      const run = status.run
      const effective = persistSnapshot(runId, run) ?? run
      if (TERMINAL_STATUSES.has(effective?.status)) return
      // A Waiting run is a durable park, not a stalled loop: suspend the Work
      // pump, keep SLA ticks, and never consume the idle stall budget.
      if (effective?.status === 'Waiting') {
        idle = 0
        const t = await guarded(runId, () => client.tick({ namespace: cfg.namespace, runId }), outage)
        if (isStopped(runId)) return
        if (t?.run) {
          const ticked = persistSnapshot(runId, t.run) ?? t.run
          if (TERMINAL_STATUSES.has(ticked?.status)) return
        }
        await delayRun(runId, pollDelayMs)
        continue
      }
      const w = await guarded(runId, () => client.work(
        { namespace: cfg.namespace, runId, worker: cfg.worker },
        { timeoutMs: cfg.workTimeoutMs },
      ), outage)
      if (isStopped(runId)) return
      if (w?.run) {
        const workedRun = persistSnapshot(runId, w.run) ?? w.run
        if (TERMINAL_STATUSES.has(workedRun?.status)) return
      }
      if (w?.worked) { idle = 0; continue }
      if (!w) { idle = 0; continue }
      idle += 1
      if (idle > maxIdleCycles) {
        await failRun(runId, flowkitError('workflow stalled: no executable work within the retry window', 'FLOWKIT_STALLED'))
        return
      }
      const t = await guarded(runId, () => client.tick({ namespace: cfg.namespace, runId }), outage)
      if (isStopped(runId)) return
      if (t?.run) {
        const ticked = persistSnapshot(runId, t.run) ?? t.run
        if (TERMINAL_STATUSES.has(ticked?.status)) return
      }
      await delayRun(runId, pollDelayMs)
    }
  }

  function launchDriver(runId, start) {
    if (drivers.has(runId)) return drivers.get(runId)
    wakePending.delete(runId)
    const promise = (start ? start() : Promise.resolve())
      .then(() => drive(runId))
      .catch((error) => failRun(runId, error))
      .finally(() => { wakePending.delete(runId) })
    drivers.set(runId, promise)
    return promise
  }

  async function startWorkflow({ project, cardId, title, description, confirmLocal, activities: injectedActivities } = {}) {
    assertAvailable()
    const pid = project?.id
    if (!pid) throw flowkitError('a registered project is required to start a workflow', 'FLOWKIT_INVALID_REQUEST')
    // A new workflow card must carry the requirement itself: triage rejects
    // title-only cards (no description, expected behaviour or acceptance
    // criteria) straight to the terminal failed stage.
    if (!cardId && (typeof description !== 'string' || description.trim().length === 0)) {
      throw flowkitError(
        'a workflow card requires a requirement description (what should change, expected behaviour, acceptance criteria) — triage rejects a title-only card',
        'FLOWKIT_INVALID_REQUEST',
      )
    }
    if (cfg.localMode) {
      if (confirmLocal !== true) {
        throw flowkitError('Confirm editing the original local directory before starting a workflow card', 'LOCAL_CONFIRMATION_REQUIRED')
      }
      // Existing local-mode preflight: workspace/overlap/lease checks before any card or run exists.
      tasks.assertLocalCardReady({ project_id: pid })
    }
    const handlers = await resolveActivities(injectedActivities)
    if (!handlers) {
      throw flowkitError('FlowKit activity handlers are not available (no createFlowkitActivities implementation)', 'FLOWKIT_ACTIVITIES_MISSING')
    }

    // Card + linkage: duplicate check first (linkage is authoritative), then look up the card.
    // A card whose latest linked run is terminal may be retried: the card's
    // editable title/requirement is updated in place and a fresh run row is
    // appended (older run rows stay for history; latest-wins lookup).
    let card
    let nextTitle
    let nextDescription
    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, cardId)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${cardId}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      card = board.projection.projects?.[pid]?.cards?.[cardId]
      if (!card) throw flowkitError(`card '${cardId}' not in project '${pid}'`, 'FLOWKIT_INVALID_REQUEST')
      nextTitle = (typeof title === 'string' && title.trim().length > 0) ? title.trim() : (card.title ?? '(untitled)')
      nextDescription = (typeof description === 'string' && description.trim().length > 0) ? description : (card.description ?? '')
      if (typeof nextDescription !== 'string' || nextDescription.trim().length === 0) {
        throw flowkitError(
          'a workflow card requires a requirement description (what should change, expected behaviour, acceptance criteria) — triage rejects a title-only card',
          'FLOWKIT_INVALID_REQUEST',
        )
      }
    } else {
      const created = Date.now()
      const newId = `c-${created.toString(36)}-${randomUUID().slice(0, 4)}`
      nextTitle = title ?? '(untitled)'
      nextDescription = description ?? ''
      card = {
        id: newId,
        title: nextTitle,
        description: nextDescription,
        kind: 'workflow',
        milestone: null,
        criteria: null,
        deps: [],
        created_at: created,
      }
      board.ensureCard(pid, card)
      storage.upsertCard({
        id: newId, project_id: pid, title: card.title, description: card.description,
        kind: 'workflow', milestone: null, criteria: null, deps: [], budget: null, created_at: created,
      })
    }

    await ensureBridge(handlers)

    // Re-check right before insert so two concurrent retries cannot both append.
    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, card.id)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
    }

    const runId = `wf-${randomUUID()}`
    // Pin the COMPLETE authored template at start: FlowKit gets the compiled
    // portable definition; Deepkode's activity handlers read the full pinned
    // copy (prompts/task types/rules) from this row for the life of the run.
    const workflowTemplate = activeWorkflowTemplate()
    const definitionJson = activeDefinitionJson()
    try {
      storage.createWorkflowRun({
        run_id: runId, namespace: cfg.namespace, card_id: card.id, project_id: pid,
        status: 'Starting', stage: 'triage', run_json: '{}',
        context_json: JSON.stringify({
          projectId: pid, cardId: card.id, organizationId: pid, title: nextTitle, description: nextDescription,
          localMode: cfg.localMode, handlerRegistryVersion: cfg.handlerRegistryVersion,
          workflowTemplate,
        }),
      })
    } catch (error) {
      if (/UNIQUE/.test(String(error?.message))) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      throw error
    }

    // startKernel + driver run in the background: the caller (HTTP handler) is
    // never blocked on triage/assessment activities. Failures after acceptance
    // land on the run as Failed and are visible via getWorkflow.
    if (cardId) {
      storage.upsertCard({
        id: card.id, project_id: pid, title: nextTitle, description: nextDescription,
        kind: card.kind ?? 'workflow', milestone: card.milestone ?? null,
        criteria: card.criteria ?? null, deps: card.deps ?? [], budget: card.budget ?? null,
        created_at: card.created_at ?? Date.now(),
      })
      card.title = nextTitle
      card.description = nextDescription
    }

    const subject = {
      projectId: pid,
      cardId: card.id,
      organizationId: pid,
      workspace: project.path ?? null,
      title: nextTitle,
      description: nextDescription,
      maxAssessRounds: 3,
      localMode: cfg.localMode,
      handlerRegistryVersion: cfg.handlerRegistryVersion,
    }
    launchDriver(runId, () => client.startKernel({
      namespace: cfg.namespace,
      runId,
      // Edits apply to future runs only: each run pins the active definition
      // JSON at start time (active stored template, else the Spec §4 default).
      definitionJson,
      inputJson: JSON.stringify(subject),
    }).then((started) => {
      if (isStopped(runId)) return
      return persistSnapshot(runId, started?.run)
    }))
    return { runId, cardId: card.id }
  }

  /**
   * Goal-first investigation variant: same card/linkage/confirm-local/namespace
   * semantics as startWorkflow, but pins the deepkode-investigate portable
   * definition and complete host template on the run.
   */
  async function startInvestigation({ project, goal, title, confirmLocal, cardId } = {}) {
    assertAvailable()
    const pid = project?.id
    if (!pid) throw flowkitError('a registered project is required to start an investigation', 'FLOWKIT_INVALID_REQUEST')
    if (typeof goal !== 'string' || goal.trim().length === 0) {
      throw flowkitError('an investigation goal is required', 'FLOWKIT_INVALID_REQUEST')
    }
    const nextGoal = goal
    if (cfg.localMode) {
      if (confirmLocal !== true) {
        throw flowkitError('Confirm editing the original local directory before starting a workflow card', 'LOCAL_CONFIRMATION_REQUIRED')
      }
      tasks.assertLocalCardReady({ project_id: pid })
    }
    const handlers = await resolveActivities()
    if (!handlers) {
      throw flowkitError('FlowKit activity handlers are not available (no createFlowkitActivities implementation)', 'FLOWKIT_ACTIVITIES_MISSING')
    }

    let card
    let nextTitle
    let nextDescription
    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, cardId)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${cardId}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      card = board.projection.projects?.[pid]?.cards?.[cardId]
      if (!card) throw flowkitError(`card '${cardId}' not in project '${pid}'`, 'FLOWKIT_INVALID_REQUEST')
      nextTitle = (typeof title === 'string' && title.trim().length > 0) ? title.trim() : (card.title ?? '(untitled)')
      nextDescription = nextGoal
    } else {
      const created = Date.now()
      const newId = `c-${created.toString(36)}-${randomUUID().slice(0, 4)}`
      nextTitle = (typeof title === 'string' && title.trim().length > 0) ? title.trim() : deriveInvestigateTitle(nextGoal)
      nextDescription = nextGoal
      card = {
        id: newId,
        title: nextTitle,
        description: nextDescription,
        kind: 'workflow',
        milestone: null,
        criteria: null,
        deps: [],
        created_at: created,
      }
      board.ensureCard(pid, card)
      storage.upsertCard({
        id: newId, project_id: pid, title: card.title, description: card.description,
        kind: 'workflow', milestone: null, criteria: null, deps: [], budget: null, created_at: created,
      })
    }

    await ensureBridge(handlers)

    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, card.id)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
    }

    const runId = `wf-${randomUUID()}`
    const workflowTemplate = activeInvestigateTemplate()
    const definitionJson = JSON.stringify(compileInvestigateDefinition(workflowTemplate))
    try {
      storage.createWorkflowRun({
        run_id: runId, namespace: cfg.namespace, card_id: card.id, project_id: pid,
        status: 'Starting', stage: 'investigate', run_json: '{}',
        context_json: JSON.stringify({
          projectId: pid, cardId: card.id, organizationId: pid, title: nextTitle, description: nextDescription,
          localMode: cfg.localMode, handlerRegistryVersion: cfg.handlerRegistryVersion,
          workflowTemplate: JSON.parse(JSON.stringify(workflowTemplate)),
        }),
      })
    } catch (error) {
      if (/UNIQUE/.test(String(error?.message))) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      throw error
    }

    if (cardId) {
      storage.upsertCard({
        id: card.id, project_id: pid, title: nextTitle, description: nextDescription,
        kind: card.kind ?? 'workflow', milestone: card.milestone ?? null,
        criteria: card.criteria ?? null, deps: card.deps ?? [], budget: card.budget ?? null,
        created_at: card.created_at ?? Date.now(),
      })
      card.title = nextTitle
      card.description = nextDescription
    }

    const subject = {
      projectId: pid,
      cardId: card.id,
      organizationId: pid,
      workspace: project.path ?? null,
      title: nextTitle,
      description: nextDescription,
      goal: nextDescription,
      localMode: cfg.localMode,
      handlerRegistryVersion: cfg.handlerRegistryVersion,
    }
    launchDriver(runId, () => client.startKernel({
      namespace: cfg.namespace,
      runId,
      definitionJson,
      inputJson: JSON.stringify(subject),
    }).then((started) => {
      if (isStopped(runId)) return
      return persistSnapshot(runId, started?.run)
    }))
    return { card_id: card.id, run_id: runId }
  }

  /**
   * Goal-first implementation variant (Phase 3 P3-3): same card/linkage/
   * confirm-local/namespace semantics as startInvestigation, but pins the
   * deepkode-implement portable definition and complete host template.
   */
  async function startImplementation({ project, goal, title, confirmLocal, cardId } = {}) {
    assertAvailable()
    const pid = project?.id
    if (!pid) throw flowkitError('a registered project is required to start an implementation', 'FLOWKIT_INVALID_REQUEST')
    if (typeof goal !== 'string' || goal.trim().length === 0) {
      throw flowkitError('an implementation goal is required', 'FLOWKIT_INVALID_REQUEST')
    }
    const nextGoal = goal
    if (cfg.localMode) {
      if (confirmLocal !== true) {
        throw flowkitError('Confirm editing the original local directory before starting a workflow card', 'LOCAL_CONFIRMATION_REQUIRED')
      }
      tasks.assertLocalCardReady({ project_id: pid })
    }
    const handlers = await resolveActivities()
    if (!handlers) {
      throw flowkitError('FlowKit activity handlers are not available (no createFlowkitActivities implementation)', 'FLOWKIT_ACTIVITIES_MISSING')
    }

    let card
    let nextTitle
    let nextDescription
    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, cardId)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${cardId}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      card = board.projection.projects?.[pid]?.cards?.[cardId]
      if (!card) throw flowkitError(`card '${cardId}' not in project '${pid}'`, 'FLOWKIT_INVALID_REQUEST')
      nextTitle = (typeof title === 'string' && title.trim().length > 0) ? title.trim() : (card.title ?? '(untitled)')
      nextDescription = nextGoal
    } else {
      const created = Date.now()
      const newId = `c-${created.toString(36)}-${randomUUID().slice(0, 4)}`
      nextTitle = (typeof title === 'string' && title.trim().length > 0) ? title.trim() : deriveInvestigateTitle(nextGoal)
      nextDescription = nextGoal
      card = {
        id: newId,
        title: nextTitle,
        description: nextDescription,
        kind: 'workflow',
        milestone: null,
        criteria: null,
        deps: [],
        created_at: created,
      }
      board.ensureCard(pid, card)
      storage.upsertCard({
        id: newId, project_id: pid, title: card.title, description: card.description,
        kind: 'workflow', milestone: null, criteria: null, deps: [], budget: null, created_at: created,
      })
    }

    await ensureBridge(handlers)

    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, card.id)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
    }

    const runId = `wf-${randomUUID()}`
    const workflowTemplate = activeImplementTemplate()
    const definitionJson = JSON.stringify(compileImplementDefinition(workflowTemplate))
    try {
      storage.createWorkflowRun({
        run_id: runId, namespace: cfg.namespace, card_id: card.id, project_id: pid,
        status: 'Starting', stage: 'propose', run_json: '{}',
        context_json: JSON.stringify({
          projectId: pid, cardId: card.id, organizationId: pid, title: nextTitle, description: nextDescription,
          localMode: cfg.localMode, handlerRegistryVersion: cfg.handlerRegistryVersion,
          workflowTemplate: JSON.parse(JSON.stringify(workflowTemplate)),
        }),
      })
    } catch (error) {
      if (/UNIQUE/.test(String(error?.message))) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      throw error
    }

    if (cardId) {
      storage.upsertCard({
        id: card.id, project_id: pid, title: nextTitle, description: nextDescription,
        kind: card.kind ?? 'workflow', milestone: card.milestone ?? null,
        criteria: card.criteria ?? null, deps: card.deps ?? [], budget: card.budget ?? null,
        created_at: card.created_at ?? Date.now(),
      })
      card.title = nextTitle
      card.description = nextDescription
    }

    const subject = {
      projectId: pid,
      cardId: card.id,
      organizationId: pid,
      workspace: project.path ?? null,
      title: nextTitle,
      description: nextDescription,
      goal: nextDescription,
      localMode: cfg.localMode,
      handlerRegistryVersion: cfg.handlerRegistryVersion,
    }
    launchDriver(runId, () => client.startKernel({
      namespace: cfg.namespace,
      runId,
      definitionJson,
      inputJson: JSON.stringify(subject),
    }).then((started) => {
      if (isStopped(runId)) return
      return persistSnapshot(runId, started?.run)
    }))
    return { card_id: card.id, run_id: runId }
  }

  /**
   * Goal-first coordination variant: same card/linkage/confirm-local/namespace
   * semantics as startInvestigation, but pins the deepkode-coordination
   * portable definition and complete host template on the run.
   */
  async function startCoordination({ project, goal, title, confirmLocal, cardId } = {}) {
    assertAvailable()
    const pid = project?.id
    if (!pid) throw flowkitError('a registered project is required to start a coordination', 'FLOWKIT_INVALID_REQUEST')
    if (typeof goal !== 'string' || goal.trim().length === 0) {
      throw flowkitError('a coordination goal is required', 'FLOWKIT_INVALID_REQUEST')
    }
    const nextGoal = goal
    if (cfg.localMode) {
      if (confirmLocal !== true) {
        throw flowkitError('Confirm editing the original local directory before starting a workflow card', 'LOCAL_CONFIRMATION_REQUIRED')
      }
      tasks.assertLocalCardReady({ project_id: pid })
    }
    const handlers = await resolveActivities()
    if (!handlers) {
      throw flowkitError('FlowKit activity handlers are not available (no createFlowkitActivities implementation)', 'FLOWKIT_ACTIVITIES_MISSING')
    }

    let card
    let nextTitle
    let nextDescription
    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, cardId)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${cardId}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      card = board.projection.projects?.[pid]?.cards?.[cardId]
      if (!card) throw flowkitError(`card '${cardId}' not in project '${pid}'`, 'FLOWKIT_INVALID_REQUEST')
      nextTitle = (typeof title === 'string' && title.trim().length > 0) ? title.trim() : (card.title ?? '(untitled)')
      nextDescription = nextGoal
    } else {
      const created = Date.now()
      const newId = `c-${created.toString(36)}-${randomUUID().slice(0, 4)}`
      nextTitle = (typeof title === 'string' && title.trim().length > 0) ? title.trim() : deriveInvestigateTitle(nextGoal)
      nextDescription = nextGoal
      card = {
        id: newId,
        title: nextTitle,
        description: nextDescription,
        kind: 'workflow',
        milestone: null,
        criteria: null,
        deps: [],
        created_at: created,
      }
      board.ensureCard(pid, card)
      storage.upsertCard({
        id: newId, project_id: pid, title: card.title, description: card.description,
        kind: 'workflow', milestone: null, criteria: null, deps: [], budget: null, created_at: created,
      })
    }

    await ensureBridge(handlers)

    if (cardId) {
      const latest = storage.getWorkflowRunByCard(cfg.namespace, card.id)
      if (latest && !TERMINAL_STATUSES.has(latest.status)) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
    }

    const runId = `wf-${randomUUID()}`
    const workflowTemplate = activeCoordinateTemplate()
    const definitionJson = JSON.stringify(compileCoordinateDefinition(workflowTemplate))
    try {
      storage.createWorkflowRun({
        run_id: runId, namespace: cfg.namespace, card_id: card.id, project_id: pid,
        status: 'Starting', stage: 'plan', run_json: '{}',
        context_json: JSON.stringify({
          projectId: pid, cardId: card.id, organizationId: pid, title: nextTitle, description: nextDescription,
          localMode: cfg.localMode, handlerRegistryVersion: cfg.handlerRegistryVersion,
          workflowTemplate: JSON.parse(JSON.stringify(workflowTemplate)),
        }),
      })
    } catch (error) {
      if (/UNIQUE/.test(String(error?.message))) {
        throw flowkitError(`a workflow already exists for card '${card.id}' in namespace '${cfg.namespace}'`, 'WORKFLOW_ALREADY_EXISTS')
      }
      throw error
    }

    if (cardId) {
      storage.upsertCard({
        id: card.id, project_id: pid, title: nextTitle, description: nextDescription,
        kind: card.kind ?? 'workflow', milestone: card.milestone ?? null,
        criteria: card.criteria ?? null, deps: card.deps ?? [], budget: card.budget ?? null,
        created_at: card.created_at ?? Date.now(),
      })
      card.title = nextTitle
      card.description = nextDescription
    }

    const subject = {
      projectId: pid,
      cardId: card.id,
      organizationId: pid,
      workspace: project.path ?? null,
      title: nextTitle,
      description: nextDescription,
      goal: nextDescription,
      localMode: cfg.localMode,
      handlerRegistryVersion: cfg.handlerRegistryVersion,
    }
    launchDriver(runId, () => client.startKernel({
      namespace: cfg.namespace,
      runId,
      definitionJson,
      inputJson: JSON.stringify(subject),
    }).then((started) => {
      if (isStopped(runId)) return
      return persistSnapshot(runId, started?.run)
    }))
    return { card_id: card.id, run_id: runId }
  }

  async function getWorkflow(runId) {
    const row = storage.getWorkflowRun(runId)
    if (!row) throw flowkitError(`workflow run '${runId}' not found`, 'FLOWKIT_NOT_FOUND')
    let run = parseStoredRun(row)
    if (client) {
      try {
        const { run: live } = await client.status({ namespace: cfg.namespace, runId })
        if (live) {
          const effective = persistSnapshot(runId, live)
          run = effective ?? live
        }
      } catch {
        // executor unavailable: fall back to the persisted snapshot
      }
    }
    const updated = storage.getWorkflowRun(runId) ?? row
    return buildWorkflowView(updated, run)
  }

  /**
   * Authenticated owner human reply: derives namespace/run/project/card from
   * trusted scope + persisted linkage, verifies the run+revision wait identity
   * and pinned-definition action, honors local confirmation/lease preflight,
   * then forwards the narrow Update RPC with the private activity token. The
   * executor owns exact revision CAS and durable operation idempotency.
   */
  async function updateWorkflow(runId, options) {
    assertAvailable()
    if (typeof runId !== 'string' || runId.length === 0) {
      throw invalidUpdate('workflow run id is required')
    }
    const parsedOptions = validateUpdateOptions(options)
    const row = storage.getWorkflowRun(runId)
    if (!row || row.namespace !== cfg.namespace) {
      throw flowkitError(`workflow run '${runId}' not found`, 'FLOWKIT_NOT_FOUND')
    }
    const linkage = linkageFor(row)
    if (!linkage.ok) {
      throw flowkitError('workflow run project/card linkage is invalid', 'FLOWKIT_LINKAGE_INVALID')
    }
    if (cfg.localMode) {
      if (parsedOptions.confirmLocal !== true) {
        throw flowkitError(
          'Confirm editing the original local directory before replying to a workflow',
          'LOCAL_CONFIRMATION_REQUIRED',
        )
      }
      if (typeof tasks?.assertLocalCardReady !== 'function') {
        throw flowkitError('Local workspace preflight is unavailable', 'LOCAL_OPERATION_UNAVAILABLE')
      }
      tasks.assertLocalCardReady({ project_id: row.project_id })
    }
    const expectedWaitId = waitIdFor(row.run_id, parsedOptions.revision.text)
    if (parsedOptions.waitId !== expectedWaitId) {
      throw flowkitError(
        'workflow update wait identity is stale or does not match this run and revision',
        'FLOWKIT_UPDATE_STALE',
      )
    }
    const snapshot = parseStoredRun(row)
    const template = pinnedTemplate(row)
    validateUpdateAction(template, parsedOptions.action, snapshot, parsedOptions.revision.big)

    // Phase 3 approval binding: implement runs bind an owner approve to the
    // exact current proposal digest + scope + revision + expiry in a host row
    // BEFORE the Update RPC; apply_change refuses to write without a matching
    // unexpired row. Reject needs no digest and records only the action.
    const implementRun = isPlainObject(template) && template.id === IMPLEMENT_DEFINITION_ID
    let approvalRecord = null
    if (implementRun && parsedOptions.action === 'approve') {
      const currentProposal = latestProposalForRun(storage, row.run_id)
      const digest = parsedOptions.proposalDigest
      if (!digest || !/^[0-9a-f]{64}$/.test(digest) || !currentProposal || currentProposal.digest !== digest) {
        throw flowkitError(
          'approval proposal digest is missing or does not match the current proposal',
          'APPROVAL_PROPOSAL_MISMATCH',
        )
      }
      const timeoutSeconds = Number.isInteger(template.approval?.timeoutSeconds)
        ? template.approval.timeoutSeconds
        : 600
      approvalRecord = {
        operationKey: `${row.run_id}:host.approval:${parsedOptions.revision.text}`,
        state: {
          actor: 'owner',
          operationId: parsedOptions.operationId,
          proposalDigest: digest,
          scopeDigest: currentProposal.scopeDigest,
          revision: parsedOptions.revision.text,
          expiresAt: nowMs() + timeoutSeconds * 1000,
        },
      }
    } else if (implementRun && parsedOptions.action === 'reject') {
      approvalRecord = {
        operationKey: `${row.run_id}:host.approval:${parsedOptions.revision.text}`,
        state: { action: 'reject' },
      }
    }
    const rememberApproval = (state) => {
      if (!approvalRecord) return
      try {
        storage.upsertWorkflowActivityState?.({
          run_id: row.run_id,
          operation_key: approvalRecord.operationKey,
          state_json: JSON.stringify(state),
        })
      } catch { /* best effort; apply_change fails closed when the row is absent */ }
    }
    if (approvalRecord) rememberApproval(approvalRecord.state)

    // The executor's Update pump can run the next step before this request
    // returns and persists the accepted snapshot. Record the note for that
    // window keyed to the expected revision; the durable clarify transition
    // in the snapshot stays authoritative once it arrives.
    const pendingNote = parsedOptions.note !== undefined && parsedOptions.note.trim().length > 0
      ? parsedOptions.note
      : ''
    const rememberPendingNote = (note) => {
      try {
        storage.upsertWorkflowActivityState?.({
          run_id: row.run_id,
          operation_key: `${row.run_id}:host.owner_note`,
          state_json: JSON.stringify({
            note: note ?? '',
            expectedRevision: parsedOptions.revision.text,
            at: note ? Date.now() : 0,
          }),
        })
      } catch { /* best effort: the bridge window is advisory */ }
    }
    if (pendingNote) rememberPendingNote(pendingNote)

    let returnedRun
    try {
      const result = await client.updateKernel({
        namespace: cfg.namespace,
        runId: row.run_id,
        operationId: parsedOptions.operationId,
        expectedRevision: parsedOptions.revision.text,
        action: parsedOptions.action,
        projectId: row.project_id,
        cardId: row.card_id,
        authorization: cfg.activityToken,
        ...(parsedOptions.note !== undefined ? { note: parsedOptions.note } : {}),
      })
      returnedRun = result?.run
    } catch (error) {
      if (pendingNote) rememberPendingNote(null)
      if (approvalRecord) rememberApproval({ cleared: true })
      throw updateExecutorError(error)
    }
    if (!isPlainObject(returnedRun)) {
      if (pendingNote) rememberPendingNote(null)
      if (approvalRecord) rememberApproval({ cleared: true })
      throw flowkitError('FlowKit Update returned no run snapshot', 'FLOWKIT_UNAVAILABLE')
    }
    const effective = persistSnapshot(row.run_id, returnedRun) ?? returnedRun
    if (pendingNote) rememberPendingNote(null)
    wakeRun(row.run_id)
    const updated = storage.getWorkflowRun(row.run_id) ?? row
    return buildWorkflowView(updated, effective)
  }

  /**
   * Bounded, allowlisted detail for the workflow drawer: pinned run brief,
   * chronological stage transitions, mapped activity outcomes/sessions, and
   * recorded workspace artifacts. Legacy mixed evidence is never promoted to
   * verified without structured tool evidence or a run-owned session tool
   * result; model claims stay in diagnostics.reported_artifacts only.
   */
  async function buildWorkflowDetail(row, run) {
    let truncated = false
    const context = parseJsonObject(row.context_json)
    const runInput = isPlainObject(run?.input) ? run.input : {}
    const pickText = (...values) => values.find((value) => typeof value === 'string' && value.length > 0) ?? ''
    let title = pickText(context.title, runInput.title)
    let description = pickText(context.description, runInput.description)
    if (title.length > MAX_BRIEF_TITLE) {
      title = title.slice(0, MAX_BRIEF_TITLE)
      truncated = true
    }
    if (description.length > MAX_BRIEF_DESCRIPTION) {
      description = description.slice(0, MAX_BRIEF_DESCRIPTION)
      truncated = true
    }
    const brief = { title, description }

    const { transitions, truncated: transitionsTruncated } = extractTransitions(run, { limit: MAX_TRANSITIONS })
    if (transitionsTruncated) truncated = true

    let rows = []
    try {
      rows = storage.listWorkflowActivityState?.(row.run_id) ?? []
    } catch {
      rows = []
    }
    rows = rows
      .filter(isPlainObject)
      .slice()
      .sort((a, b) => {
        const aTime = Number(a.updated_at) || 0
        const bTime = Number(b.updated_at) || 0
        return aTime === bTime
          ? String(a.operation_key).localeCompare(String(b.operation_key))
          : aTime - bTime
      })
    // Outcome/result only ever see paths this run owns (cross-run rows are
    // already counted as malformed by the detail loop below).
    const runRows = rows.filter((activityRow) => parseOperationKey(row.run_id, activityRow.operation_key) !== null)

    const taskStatuses = new Map()
    for (const task of extractTasks(run)) {
      if (!isPlainObject(task)) continue
      const id = typeof task.id === 'string' ? task.id : (typeof task.task_id === 'string' ? task.task_id : null)
      const status = normalizeActivityStatus(task.status)
      if (id && status) taskStatuses.set(id, status)
    }

    const activities = []
    const artifactMap = new Map()
    const reportedMap = new Map()
    const sessionCache = new Map()
    let malformedActivityRows = 0
    let sessionEvidenceErrors = 0

    const addArtifact = (change) => {
      const existing = artifactMap.get(change.path)
      if (existing) {
        if (change.kind === 'created') existing.kind = 'created'
        return
      }
      if (artifactMap.size >= MAX_ARTIFACTS) {
        truncated = true
        return
      }
      artifactMap.set(change.path, { path: change.path, kind: change.kind })
    }

    const addReported = (item) => {
      if (artifactMap.has(item.path) || reportedMap.has(item.path)) return
      if (reportedMap.size >= MAX_ARTIFACTS) {
        truncated = true
        return
      }
      reportedMap.set(item.path, { path: item.path, kind: item.kind, provenance: 'model-reported' })
    }

    const readSessionChanges = async (sid) => {
      if (sessionCache.has(sid)) return sessionCache.get(sid)
      if (typeof readSessionEvents !== 'function') {
        sessionEvidenceErrors += 1
        const result = { changes: [], truncated: false }
        sessionCache.set(sid, result)
        return result
      }
      try {
        const result = extractSessionToolChanges(await readSessionEvents(sid), { limit: MAX_ARTIFACTS })
        sessionCache.set(sid, result)
        return result
      } catch {
        sessionEvidenceErrors += 1
        const result = { changes: [], truncated: false }
        sessionCache.set(sid, result)
        return result
      }
    }

    for (const activityRow of rows) {
      if (activities.length >= MAX_ACTIVITIES) {
        truncated = true
        break
      }
      const parsedKey = parseOperationKey(row.run_id, activityRow.operation_key)
      if (!parsedKey) {
        malformedActivityRows += 1
        continue
      }
      const { handler, ref } = parsedKey
      const label = activityLabel(handler, ref)
      let state = null
      try {
        state = JSON.parse(activityRow.state_json)
      } catch {
        state = null
      }
      const malformed = !isPlainObject(state)
      if (malformed) malformedActivityRows += 1

      const isBranch = handler === 'kernel.branch_task'
      const sessionId = malformed ? null : safeSessionId(state.session_id)
      const taskId = isBranch ? safeLabel(ref, 120) : undefined
      let status = 'unknown'
      if (!malformed) {
        const snapshotStatus = taskId ? taskStatuses.get(taskId) : undefined
        if (isBranch && snapshotStatus) status = snapshotStatus
        else if (Object.prototype.hasOwnProperty.call(state, 'output') && state.output !== undefined) status = 'completed'
        else if (state.pending === true) status = runStatusToActivity(run?.status ?? row.status)
        else if (snapshotStatus) status = snapshotStatus
      }
      const activity = { label, status }
      if (taskId) activity.task_id = taskId
      if (sessionId) activity.session_id = sessionId
      activities.push(activity)

      if (malformed || !isBranch) continue

      if (Array.isArray(state.observed_changes)) {
        const observed = normalizeObservedChanges(state.observed_changes, { limit: MAX_ARTIFACTS })
        if (observed.truncated || state.observed_changes_truncated === true) truncated = true
        for (const change of observed.changes) addArtifact(change)
      }

      const reported = parseReportedArtifacts(state.output?.evidence, { limit: MAX_ARTIFACTS })
      if (reported.truncated) truncated = true
      for (const item of reported.reported) addReported(item)

      if (!sessionId) continue
      let hasStructured = Array.isArray(state.observed_changes)
      let localEvidence = null
      try {
        localEvidence = storage.getLocalEvidence?.(sessionId) ?? null
      } catch {
        localEvidence = null
      }
      if (isPlainObject(localEvidence) && Array.isArray(localEvidence.changes)) {
        hasStructured = true
        if (localEvidence.truncated === true) truncated = true
        const observed = normalizeObservedChanges(localEvidence.changes, { limit: MAX_ARTIFACTS })
        if (observed.truncated) truncated = true
        for (const change of observed.changes) addArtifact(change)
      }
      if (!hasStructured) {
        const sessionChanges = await readSessionChanges(sessionId)
        if (sessionChanges.truncated) truncated = true
        for (const change of sessionChanges.changes) addArtifact(change)
      }
    }

    const artifacts = [...artifactMap.values()]
    const reportedArtifacts = [...reportedMap.values()].filter((item) => !artifactMap.has(item.path))
    const artifactsStatus = artifacts.length > 0
      ? 'recorded'
      : reportedArtifacts.length > 0
        ? 'reported'
        : (malformedActivityRows > 0 || sessionEvidenceErrors > 0)
          ? 'unavailable'
          : 'none'

    const workflowTemplate = isPlainObject(context.workflowTemplate) ? context.workflowTemplate : null
    const templateId = workflowTemplate && typeof workflowTemplate.id === 'string' ? workflowTemplate.id : undefined
    const outcome = goalOutcome({
      status: run?.status ?? row.status,
      stage: run?.stage ?? row.stage,
      run,
      activityRows: runRows,
      transitions,
      artifactsStatus,
      templateId,
      workflowTemplate,
    })
    const result = workflowResult({ run, activityRows: runRows, templateId, workflowTemplate })

    return {
      brief,
      transitions,
      activities,
      artifacts,
      truncated,
      diagnostics: {
        artifacts_status: artifactsStatus,
        reported_artifacts: reportedArtifacts,
        malformed_activity_rows: malformedActivityRows,
        session_evidence_errors: sessionEvidenceErrors,
      },
      outcome,
      result,
    }
  }

  /**
   * Cancel fences (Spec §7): the FlowKit cancel is durable first; then every
   * DSH session recorded for this run (in workflow_activity_state, including
   * the pending row of an in-flight branch task) is aborted and the local
   * workspace leases release through the agent's idle hook.
   */
  function abortMappedSessions(runId) {
    if (typeof tasks?.cancelTask !== 'function') return
    let rows = []
    try { rows = storage.listWorkflowActivityState?.(runId) ?? [] } catch { return }
    for (const row of rows) {
      let state
      try { state = JSON.parse(row.state_json) } catch { continue }
      const sid = state?.session_id
      if (typeof sid !== 'string' || sid.length === 0) continue
      try { tasks.cancelTask(sid) } catch { /* the session is already gone */ }
    }
  }

  async function cancelWorkflow(runId) {
    const row = storage.getWorkflowRun(runId)
    if (!row) throw flowkitError(`workflow run '${runId}' not found`, 'FLOWKIT_NOT_FOUND')
    assertAvailable()
    // Fence the driver first: an in-flight loop exits before its next call.
    cancelledRuns.add(runId)
    wakeRun(runId)
    let run
    try {
      ({ run } = await client.cancel({ namespace: cfg.namespace, runId }))
    } catch (error) {
      cancelledRuns.delete(runId)
      throw error
    }
    if (run) persistSnapshot(runId, run)
    else storage.updateWorkflowRun(runId, { status: 'Cancelled' })
    abortMappedSessions(runId)
    const updated = storage.getWorkflowRun(runId)
    let workflow
    try { workflow = JSON.parse(updated.run_json) } catch { workflow = {} }
    return {
      run_id: updated.run_id,
      card_id: updated.card_id,
      project_id: updated.project_id,
      status: updated.status,
      stage: updated.stage,
      workflow,
    }
  }

  /** Restart drivers for nonterminal linkage rows; mark runs the executor lost as orphaned. */
  async function resumeActiveWorkflows() {
    if (!available()) return 0
    const candidates = storage.listWorkflowRuns().filter(
      (row) => !TERMINAL_STATUSES.has(row.status) && !drivers.has(row.run_id),
    )
    if (candidates.length === 0) return 0
    // The activity callback bridge must be listening before any resumed run
    // reaches the executor's next activity (a restarted Deepkode process has
    // no bridge until this point).
    const handlers = await resolveActivities()
    if (!handlers) {
      console.warn('[deepkode-flowkit] resume skipped: activity handlers are unavailable')
      return 0
    }
    await ensureBridge(handlers)
    let resumed = 0
    for (const row of candidates) {
      try {
        const { run } = await client.status({ namespace: cfg.namespace, runId: row.run_id })
        const effective = persistSnapshot(row.run_id, run) ?? run
        if (TERMINAL_STATUSES.has(effective?.status ?? run?.status)) continue
        launchDriver(row.run_id)
        resumed += 1
      } catch (error) {
        if (error?.code === 5 || /not found/i.test(String(error?.message))) {
          // Orphaned: the executor no longer knows this run.
          storage.updateWorkflowRun(row.run_id, {
            status: 'Failed',
            stage: row.stage,
            run_json: JSON.stringify({ status: 'Failed', error: `orphaned: FlowKit executor lost run ${row.run_id}` }),
          })
        } else {
          console.warn(`[deepkode-flowkit] resume skipped run ${row.run_id}: ${error?.message ?? error}`)
        }
      }
    }
    return resumed
  }

  async function stop() {
    serviceStopped = true
    for (const runId of [...wakeCallbacks.keys()]) wakeRun(runId)
    // Stop drivers first, then the bridge and client; stop() removes the socket file.
    await Promise.allSettled([...drivers.values()])
    drivers.clear()
    cancelledRuns.clear()
    wakePending.clear()
    if (bridge) {
      try { await bridge.stop() } catch (error) {
        console.warn(`[deepkode-flowkit] bridge stop failed: ${error?.message ?? error}`)
      }
      bridge = null
    }
    try { client?.close() } catch { /* already closed */ }
  }

  /** Test seam: resolves when the background driver chain for runId settles. */
  function driverSettled(runId) {
    return drivers.get(runId) ?? Promise.resolve()
  }

  return {
    available,
    namespace,
    startWorkflow,
    startInvestigation,
    startImplementation,
    startCoordination,
    getWorkflow,
    updateWorkflow,
    cancelWorkflow,
    resumeActiveWorkflows,
    getDefinition,
    saveDefinition,
    resetDefinition,
    stop,
    driverSettled,
  }
}

export function apply(ctx, config = {}) {
  const board = ctx.get('deepkodeBoard')
  const storage = ctx.get('deepkodeStorage')?.storage
  const tasks = ctx.get('deepkodeTasks')
  const kb = ctx.get('deepkodeKb') ?? null
  const sessionData = ctx.get?.('sessionData') ?? ctx.sessionData ?? null
  const service = createFlowkitService({
    board,
    storage,
    tasks,
    kb,
    config,
    readSessionEvents: sessionData && typeof sessionData.open === 'function'
      ? async (sessionId) => {
          const read = await sessionData.open(sessionId, { mode: 'read' })
          return read.readEvents()
        }
      : null,
    activityContext: {
      ctx,
      localMode: Boolean(config.localMode),
      getProject: (pid) => board?.projection?.projects?.[pid],
      board,
      storage,
      tasks,
      kb,
      handlerRegistryVersion: pick(config.handlerRegistryVersion, process.env.DEEPKODE_FLOWKIT_HANDLER_REGISTRY_VERSION) ?? 'deepkode-v1',
    },
  })
  ctx.provide('deepkodeFlowkit', service)
  console.log(`[deepkode-flowkit] workflow service provided: deepkodeFlowkit (integration ${service.available() ? 'enabled' : 'disabled'})`)
  // Startup resume: drivers restart for nonterminal linkage rows with a
  // bounded retry, so an executor that is still booting (or restarts around
  // the same moment) cannot orphan a durable run at process start.
  void (async () => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (!service.available()) return
      try {
        if (await service.resumeActiveWorkflows() > 0) return
      } catch (error) {
        console.warn(`[deepkode-flowkit] startup resume attempt failed: ${error?.message ?? error}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  })()
}

export default { name, inject, apply }
