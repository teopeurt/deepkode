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
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createFlowKitClient } from './flowkit-client.mjs'
import { createFlowkitActivityBridge } from './flowkit-activity-bridge.js'
import {
  FLOWKIT_DEFINITION,
  FLOWKIT_DEFINITION_JSON,
  compileWorkflowDefinition,
  sanitizeWorkflowLayout,
  validateWorkflowDefinition,
} from './flowkit-definition.js'
import { normalizeWorkflowTemplate } from './flowkit-template.js'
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
  readSessionEvents = null,
  pollDelayMs = 100,
  /** Idle cycles before the run is reported stalled (100ms default poll). */
  maxIdleCycles = 600,
} = {}) {
  if (!board) throw new TypeError('createFlowkitService: board is required')
  if (!storage) throw new TypeError('createFlowkitService: storage is required')

  const cfg = normalizeConfig(config)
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
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

  /** Resolve activity handlers: injected map → injected factory → dynamic import (production). */
  async function resolveActivities(injectedActivities) {
    if (injectedActivities) return injectedActivities
    if (activities) return activities
    const factory = activitiesFactory ?? (async () => {
      const mod = await import('./flowkit-activities.js')
      if (typeof mod.createFlowkitActivities !== 'function') return null
      return mod.createFlowkitActivities(activityContext ?? {})
    })
    return factory()
  }

  /** Start the activity callback bridge once, before any run reaches the executor. */
  async function ensureBridge(handlers) {
    if (bridge) return bridge
    const factory = createBridge ?? ((options) => createFlowkitActivityBridge(options))
    bridge = factory({ socketPath: cfg.activitySocket, token: cfg.activityToken, handlers })
    await bridge.start()
    return bridge
  }

  async function persistSnapshot(runId, run) {
    if (!run || typeof run !== 'object') return
    const row = storage.getWorkflowRun(runId)
    storage.updateWorkflowRun(runId, {
      status: run.status ?? row?.status ?? 'Running',
      stage: run.stage ?? row?.stage ?? '',
      run_json: JSON.stringify(run),
    })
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
      await delay(Math.min(outageState.backoff, 2000))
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
      await persistSnapshot(runId, run)
      if (TERMINAL_STATUSES.has(run?.status)) return
      const w = await guarded(runId, () => client.work(
        { namespace: cfg.namespace, runId, worker: cfg.worker },
        { timeoutMs: cfg.workTimeoutMs },
      ), outage)
      if (isStopped(runId)) return
      if (w?.run) await persistSnapshot(runId, w.run)
      if (w?.worked) { idle = 0; continue }
      if (!w) { idle = 0; continue }
      idle += 1
      if (idle > maxIdleCycles) {
        await failRun(runId, flowkitError('workflow stalled: no executable work within the retry window', 'FLOWKIT_STALLED'))
        return
      }
      const t = await guarded(runId, () => client.tick({ namespace: cfg.namespace, runId }), outage)
      if (isStopped(runId)) return
      if (t?.run) await persistSnapshot(runId, t.run)
      await delay(pollDelayMs)
    }
  }

  function launchDriver(runId, start) {
    if (drivers.has(runId)) return drivers.get(runId)
    const promise = (start ? start() : Promise.resolve())
      .then(() => drive(runId))
      .catch((error) => failRun(runId, error))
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
          projectId: pid, cardId: card.id, title: nextTitle, description: nextDescription,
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

  async function getWorkflow(runId) {
    const row = storage.getWorkflowRun(runId)
    if (!row) throw flowkitError(`workflow run '${runId}' not found`, 'FLOWKIT_NOT_FOUND')
    let run
    try { run = JSON.parse(row.run_json) } catch { run = {} }
    if (client) {
      try {
        const { run: live } = await client.status({ namespace: cfg.namespace, runId })
        if (live) {
          run = live
          await persistSnapshot(runId, live)
        }
      } catch {
        // executor unavailable: fall back to the persisted snapshot
      }
    }
    const detail = await buildWorkflowDetail(row, run)
    return {
      run_id: row.run_id,
      card_id: row.card_id,
      project_id: row.project_id,
      status: run?.status ?? row.status,
      stage: run?.stage ?? row.stage,
      tasks: extractTasks(run),
      workflow: run ?? {},
      detail,
    }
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
    let run
    try {
      ({ run } = await client.cancel({ namespace: cfg.namespace, runId }))
    } catch (error) {
      cancelledRuns.delete(runId)
      throw error
    }
    if (run) await persistSnapshot(runId, run)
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
        await persistSnapshot(row.run_id, run)
        if (TERMINAL_STATUSES.has(run?.status)) continue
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
    // Stop drivers first, then the bridge and client; stop() removes the socket file.
    await Promise.allSettled([...drivers.values()])
    drivers.clear()
    cancelledRuns.clear()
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
    getWorkflow,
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
  const sessionData = ctx.get?.('sessionData') ?? ctx.sessionData ?? null
  const service = createFlowkitService({
    board,
    storage,
    tasks,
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
