// Scripted FlowKit activity handlers (plan Task 4).
//
// `createScriptedActivities({ scenario })` returns the handler map served by
// the activity callback bridge for deterministic tests:
//
//   kernel.system_step  (ref: triage | assess_code)
//   kernel.plan
//   kernel.branch_task
//   kernel.synthesize
//   kernel.rule         (routeTriage | routeAssess | allTasksCompleted)
//
// Handler shapes follow spec §4 facts/actions; each handler returns the
// bridge envelope `{ ok: true, output }` / `{ ok: false, error, retryable }`.
// Task 6 adds `createFlowkitActivities` at the bottom: real DSH-backed
// handlers with retry-idempotent workflow_activity_state.

const ALLOWED_TASK_AGENTS = new Set(['coder', 'tester'])
const MAX_PLAN_TASKS = 8
import { normalizeObservedChanges } from './flowkit-evidence.js'

function taskList(raw) {
  if (Array.isArray(raw)) return raw
  if (raw !== null && typeof raw === 'object') return Object.values(raw)
  return []
}

export function createScriptedActivities({ scenario = {} } = {}) {
  const assessQueue = Array.isArray(scenario?.assess) ? [...scenario.assess] : []

  return {
    'kernel.system_step': async ({ input }) => {
      const ref = input?.ref
      if (ref === 'triage') {
        return {
          ok: true,
          output: { triage: { route: scenario?.triage ?? 'proceed', summary: 'scripted triage' } },
        }
      }
      if (ref === 'assess_code') {
        const verdict = assessQueue.shift() ?? 'proceed'
        const round = Number(input?.entry_epoch ?? 0) + 1
        return { ok: true, output: { assess: { verdict, round, findings: 'scripted' } } }
      }
      return { ok: false, error: `unsupported system step ref: ${String(ref)}`, retryable: false }
    },

    'kernel.plan': async () => {
      const tasks = (scenario?.tasks ?? []).map((task, index) => ({
        id: task?.id ?? `t${index + 1}`,
        agent: task?.agent ?? 'coder',
        input: task?.input ?? {},
      }))
      if (tasks.length === 0) {
        return { ok: false, error: 'invalid plan: no tasks', retryable: false }
      }
      if (tasks.length > MAX_PLAN_TASKS) {
        return { ok: false, error: `invalid plan: more than ${MAX_PLAN_TASKS} tasks`, retryable: false }
      }
      const seen = new Set()
      for (const task of tasks) {
        if (typeof task.id !== 'string' || task.id.length === 0) {
          return { ok: false, error: 'invalid plan: task id must be a nonempty string', retryable: false }
        }
        if (!ALLOWED_TASK_AGENTS.has(task.agent)) {
          return { ok: false, error: `invalid plan: agent ${String(task.agent)} is not allowed`, retryable: false }
        }
        if (seen.has(task.id)) {
          return { ok: false, error: `invalid plan: duplicate task id ${task.id}`, retryable: false }
        }
        seen.add(task.id)
      }
      return { ok: true, output: { tasks } }
    },

    'kernel.branch_task': async ({ input }) => {
      const taskId = input?.taskId
      return { ok: true, output: { taskId, summary: `completed ${taskId}`, evidence: [] } }
    },

    'kernel.synthesize': async ({ context }) => {
      const results = taskList(context?.tasks)
      return {
        ok: true,
        output: {
          output: {
            summary: scenario?.synthesis ?? 'synthesis complete',
            results: results.length,
          },
        },
      }
    },

    'kernel.rule': async ({ context, input }) => {
      const facts = context?.facts ?? input?.facts ?? {}
      const tasks = taskList(context?.tasks ?? input?.tasks)
      const rule = input?.rule ?? context?.rule

      let action = null
      if (rule === 'routeTriage') {
        action = facts?.triage?.route ?? null
      } else if (rule === 'routeAssess') {
        action = facts?.assess?.verdict ?? null
      } else if (rule === 'allTasksCompleted') {
        // An empty task set is not a completed plan: fail closed.
        action = tasks.length > 0 && tasks.every((task) => task?.status === 'completed')
          ? 'complete'
          : 'fail'
      }
      return { ok: true, output: { action } }
    },
  }
}

// ---------------------------------------------------------------------------
// Real DSH-backed activities (plan Task 6)
//
// `createFlowkitActivities` mirrors the scripted shapes above but executes the
// steps through Deepkode DSH agents via `deepkodeTasks.runWorkflowAgent`, and
// keeps retry-idempotent state in `workflow_activity_state` keyed by
// `<runId>:<handler>:<ref|taskId>`. Signature aligns with the activityContext
// that deepkode-flowkit.js passes: { ctx, localMode, getProject, board,
// storage, tasks, handlerRegistryVersion }.
// ---------------------------------------------------------------------------

const MAX_OUTPUT_BYTES = 65536
const DEFAULT_MAX_ASSESS_ROUNDS = 3

/** Deterministic JSON string (sorted keys) used as the retry fingerprint. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function boundedText(value, max) {
  if (typeof value !== 'string') return ''
  return value.length > max ? `${value.slice(0, max)}[truncated]` : value
}

/** findings accept undefined, a string, or an array of strings. */
function validFindings(findings) {
  return findings === undefined
    || typeof findings === 'string'
    || (Array.isArray(findings) && findings.every((f) => typeof f === 'string'))
}

export function createFlowkitActivities({
  ctx,
  tasks: tasksService,
  storage: storageService,
  board: boardService,
  localMode = false,
  getProject,
} = {}) {
  const tasksSvc = tasksService ?? ctx?.get?.('deepkodeTasks') ?? null
  const storageSvc = storageService ?? ctx?.get?.('deepkodeStorage')?.storage ?? null
  const boardSvc = boardService ?? ctx?.get?.('deepkodeBoard') ?? null

  const projectFor = (pid) => getProject?.(pid) ?? boardSvc?.projection?.projects?.[pid] ?? null

  // ---- bridge envelope + retry-idempotent state helpers --------------------

  const fail = (error) => ({
    ok: false,
    error: String(error?.message ?? error),
    retryable: error?.retryable !== false,
  })

  const operationKey = (context, handler) => {
    const input = context?.input ?? {}
    const ref = input.ref ?? input.taskId ?? 'main'
    return `${context?.runId ?? 'unknown-run'}:${handler}:${ref}`
  }

  // The fingerprint distinguishes a genuine retry (identical request replayed
  // after a bridge/process restart) from a new invocation that happens to
  // reuse a key, e.g. the assess stage re-entering with a new entry epoch.
  const fingerprint = (context) => stableStringify({ input: context?.input ?? {} })

  const loadState = (context, handler) => {
    if (!storageSvc || typeof storageSvc.getWorkflowActivityState !== 'function') return null
    try {
      const row = storageSvc.getWorkflowActivityState(context?.runId, operationKey(context, handler))
      if (!row) return null
      const state = JSON.parse(row.state_json)
      return state?.fingerprint === fingerprint(context) ? state : null
    } catch {
      return null
    }
  }

  const saveState = (context, handler, state) => {
    if (!storageSvc || typeof storageSvc.upsertWorkflowActivityState !== 'function') return
    try {
      storageSvc.upsertWorkflowActivityState({
        run_id: context?.runId,
        operation_key: operationKey(context, handler),
        state_json: JSON.stringify({ ...state, fingerprint: fingerprint(context) }),
      })
    } catch {
      // State persistence is best effort: the returned envelope stays
      // authoritative and a missing row only costs replay idempotency.
    }
  }

  const replay = (context, handler) => {
    const state = loadState(context, handler)
    return state && typeof state.output !== 'undefined' ? { ok: true, output: state.output } : null
  }

  // The bridge passes the request input as a separate argument; fold it into
  // the context so operation keys and fingerprints see it.
  const foldInput = (context, input) => ({
    ...(context ?? {}),
    input: { ...(context?.input ?? {}), ...(input ?? {}) },
  })

  const commit = (context, handler, output, sessionId, extra = {}) => {
    saveState(context, handler, { output, session_id: sessionId ?? null, ...extra })
    return { ok: true, output }
  }

  // ---- agent execution -----------------------------------------------------

  const requireRunner = () => {
    if (!tasksSvc || typeof tasksSvc.runWorkflowAgent !== 'function') {
      throw Object.assign(
        new Error('deepkodeTasks.runWorkflowAgent is unavailable (deepkode-tasks plugin does not expose it)'),
        { code: 'FLOWKIT_ACTIVITIES_MISSING', retryable: false },
      )
    }
  }

  const runAgent = async ({ context, purpose, prompt, maxTurns = 1, timeoutMs, onSession }) => {
    requireRunner()
    const subject = context?.subject ?? {}
    const project = projectFor(subject.projectId)
    return tasksSvc.runWorkflowAgent({
      cwd: subject.workspace ?? project?.path,
      prompt,
      projectId: subject.projectId,
      cardId: subject.cardId,
      // Workflow start already demanded confirm_local in local mode; activities
      // inherit that decision instead of re-prompting mid-run.
      confirmLocal: Boolean(localMode),
      purpose,
      modelSelection: subject.modelSelection,
      maxTurns,
      timeoutMs,
      // Only branch_task edits the workspace; every classification/planning/
      // synthesis step is JSON-only and runs with tools restricted.
      textOnly: purpose !== 'branch_task',
      // Reports the session id as soon as one exists so callers can keep a
      // cancel-abortable mapping (workflow_activity_state pending rows).
      onSession,
    })
  }

  const workflowPrompt = ({ purpose, subject, project, lines, allowTools = false }) => [
    'You are one step of a Deepkode engineering workflow run.',
    `TASK TYPE: ${purpose}`,
    subject?.title ? `Card title: ${subject.title}` : null,
    subject?.description ? `Card description: ${subject.description}` : null,
    project?.name ? `Project: ${project.name}` : null,
    ...lines,
    // Only branch_task may use tools (edits are its job); every other step is
    // text-only and must not call tools.
    allowTools
      ? 'You may use the workspace tools to inspect and edit files inside the workspace; keep changes inside it.'
      : 'Do not call tools. Respond with a single JSON object and nothing else.',
  ].filter((line) => typeof line === 'string' && line.length > 0).join('\n')

  const invalidJsonEnvelope = (step, text) => ({
    ok: false,
    error: `${step} returned invalid JSON: ${boundedText(text, 200) || '(empty reply)'}`,
    retryable: false,
  })

  // ---- kernel.system_step: triage / assess_code ----------------------------

  const systemTriage = async ({ context }) => {
    const replayed = replay(context, 'kernel.system_step')
    if (replayed) return replayed
    const subject = context?.subject ?? {}
    const project = projectFor(subject.projectId)
    const prompt = workflowPrompt({
      purpose: 'triage',
      subject,
      project,
      lines: [
        `Workspace: ${subject.workspace ?? project?.path ?? '(unknown)'}`,
        'Decide whether this card can proceed to implementation.',
        'Return {"route":"proceed","summary":"<one or two sentences>"}: route "proceed" to continue, "reject" if the request cannot be implemented.',
      ],
    })
    let run
    try {
      run = await runAgent({ context, purpose: 'triage', prompt })
    } catch (error) {
      return fail(error)
    }
    const parsed = run.json
    if (!isPlainObject(parsed)
      || (parsed.route !== 'proceed' && parsed.route !== 'reject')
      || typeof parsed.summary !== 'string' || parsed.summary.length === 0) {
      return invalidJsonEnvelope('triage', run.text)
    }
    return commit(context, 'kernel.system_step', { triage: { route: parsed.route, summary: parsed.summary } }, run.sid)
  }

  const systemAssess = async ({ context, input }) => {
    const replayed = replay(context, 'kernel.system_step')
    if (replayed) return replayed
    const subject = context?.subject ?? {}
    const project = projectFor(subject.projectId)
    const round = Number(input?.entry_epoch ?? 0) + 1
    const maxRounds = Math.max(1, Number(subject.maxAssessRounds) || DEFAULT_MAX_ASSESS_ROUNDS)
    const priorFindings = context?.facts?.assess?.findings
    const prompt = workflowPrompt({
      purpose: 'assess_code',
      subject,
      project,
      lines: [
        `Workspace: ${subject.workspace ?? project?.path ?? '(unknown)'}`,
        // assess is a pre-implementation gate and runs text-only (no tools); it must
        // judge readiness from the request itself, not from workspace inspection or
        // "is the work complete" (implementation only starts in the execute stage).
        'This is a pre-implementation readiness gate: implementation has not started yet and the workspace has not been modified for this card.',
        context?.facts?.triage?.summary ? `Triage summary: ${context.facts.triage.summary}` : null,
        `Assessment round ${round} of at most ${maxRounds}.`,
        priorFindings !== undefined ? `Findings from the previous round: ${JSON.stringify(priorFindings)}` : null,
        'Decide whether this request is ready to be planned and implemented.',
        'Return {"verdict":"proceed","findings":["..."]}: "proceed" when the request is concrete enough to plan and implement (list any assumptions in findings), "revise" with concrete, answerable findings when scope or constraints need clarification first, "block" only when the request cannot or should not be implemented at all.',
      ],
    })
    let run
    try {
      run = await runAgent({ context, purpose: 'assess_code', prompt })
    } catch (error) {
      return fail(error)
    }
    const parsed = run.json
    if (!isPlainObject(parsed) || !['proceed', 'revise', 'block'].includes(parsed.verdict) || !validFindings(parsed.findings)) {
      return invalidJsonEnvelope('assess_code', run.text)
    }
    // Bounded revision loop: at the final round a still-unresolved revise escalates to block.
    const verdict = round >= maxRounds && parsed.verdict === 'revise' ? 'block' : parsed.verdict
    return commit(context, 'kernel.system_step', { assess: { verdict, round, findings: parsed.findings } }, run.sid)
  }

  const systemStep = async ({ context, input }) => {
    const ref = input?.ref
    if (ref === 'triage') return systemTriage({ context: foldInput(context, input) })
    if (ref === 'assess_code') return systemAssess({ context: foldInput(context, input), input })
    return { ok: false, error: `unsupported system step ref: ${String(ref)}`, retryable: false }
  }

  // ---- kernel.plan ----------------------------------------------------------

  const invalidPlanReason = (tasks) => {
    if (tasks.length === 0) return 'invalid plan: no tasks'
    if (tasks.length > MAX_PLAN_TASKS) return `invalid plan: more than ${MAX_PLAN_TASKS} tasks`
    const seen = new Set()
    for (const task of tasks) {
      if (typeof task.id !== 'string' || task.id.length === 0) return 'invalid plan: task id must be a nonempty string'
      if (!ALLOWED_TASK_AGENTS.has(task.agent)) return `invalid plan: agent ${String(task.agent)} is not allowed`
      if (seen.has(task.id)) return `invalid plan: duplicate task id ${task.id}`
      seen.add(task.id)
    }
    return null
  }

  const planHandler = async ({ context, input }) => {
    const runContext = foldInput(context, input)
    const replayed = replay(runContext, 'kernel.plan')
    if (replayed) return replayed
    const subject = runContext?.subject ?? {}
    const project = projectFor(subject.projectId)
    const facts = runContext?.facts ?? {}
    const prompt = workflowPrompt({
      purpose: 'plan',
      subject,
      project,
      lines: [
        facts?.triage?.summary ? `Triage summary: ${facts.triage.summary}` : null,
        facts?.assess?.findings !== undefined ? `Assessment findings: ${JSON.stringify(facts.assess.findings)}` : null,
        'Produce a short implementation plan of subagent tasks.',
        'Return {"tasks":[{"id":"t1","agent":"coder","input":{"goal":"..."}}]}: unique nonempty ids, at most 8 tasks, agent is "coder" or "tester", and each task carries only the keys id, agent and input.',
      ],
    })
    let run
    try {
      run = await runAgent({ context, purpose: 'plan', prompt })
    } catch (error) {
      return fail(error)
    }
    const parsed = run.json
    if (!isPlainObject(parsed) || !Array.isArray(parsed.tasks)) {
      return invalidJsonEnvelope('plan', run.text)
    }
    const unknownKeys = parsed.tasks.find((task) => isPlainObject(task)
      && Object.keys(task).some((k) => !['id', 'agent', 'input'].includes(k)))
    if (unknownKeys) {
      return {
        ok: false,
        error: `invalid plan: task carries unknown keys: ${Object.keys(unknownKeys).filter((k) => !['id', 'agent', 'input'].includes(k)).join(', ')}`,
        retryable: false,
      }
    }
    const tasks = parsed.tasks.map((task, index) => ({
      id: task?.id,
      agent: task?.agent,
      input: isPlainObject(task?.input) ? task.input : {},
    }))
    const invalid = invalidPlanReason(tasks)
    if (invalid) return { ok: false, error: invalid, retryable: false }
    return commit(runContext, 'kernel.plan', { tasks }, run.sid)
  }

  // ---- kernel.branch_task ---------------------------------------------------

  const branchTask = async ({ context, input }) => {
    const runContext = foldInput(context, input)
    const replayed = replay(runContext, 'kernel.branch_task')
    if (replayed) return replayed
    const subject = runContext?.subject ?? {}
    const project = projectFor(subject.projectId)
    const taskId = input?.taskId
    const goal = input?.input?.goal ?? input?.goal ?? ''
    // Mark the operation pending (and its DSH session once one exists) so a
    // run cancel aborts the live session (spec §7); the final commit below
    // overwrites the row with the recorded output for replay.
    saveState(runContext, 'kernel.branch_task', { pending: true, session_id: null })
    const prompt = workflowPrompt({
      purpose: 'branch_task',
      subject,
      project,
      allowTools: true,
      lines: [
        `Task ${taskId ?? '(unnamed)'} (agent ${input?.agent ?? 'coder'}).`,
        `Goal: ${goal}`,
        subject.workspace || project?.path
          ? `Work inside the workspace ${subject.workspace ?? project?.path}, follow its existing conventions, and keep changes minimal and focused.`
          : null,
        'When finished, return {"summary":"<what you did>","evidence":["<how it was verified>"]}.',
      ],
    })
    let run
    try {
      run = await runAgent({
        context: runContext,
        purpose: 'branch_task',
        prompt,
        onSession: (sid) => saveState(runContext, 'kernel.branch_task', { pending: true, session_id: sid }),
      })
    } catch (error) {
      return fail(error)
    }
    const parsed = isPlainObject(run.json) ? run.json : {}
    const evidence = [
      ...(Array.isArray(parsed.evidence) ? parsed.evidence.filter((e) => typeof e === 'string') : []),
      ...(Array.isArray(run.changes) ? run.changes.map((change) => `${change.kind ?? 'wrote'} ${change.path}`) : []),
    ]
    const summary = typeof parsed.summary === 'string' && parsed.summary.length > 0
      ? parsed.summary
      : boundedText(run.text, 2000)
    const output = {
      taskId,
      summary,
      evidence: evidence.slice(0, 20).map((e) => boundedText(e, 500)),
    }
    if (JSON.stringify(output).length > MAX_OUTPUT_BYTES) {
      return { ok: false, error: 'branch task output exceeds the 65536-byte bound', retryable: false }
    }
    // Persist structured tool-observed changes separately from model-reported
    // summaries/evidence so detail reads never have to trust model text.
    const observed = normalizeObservedChanges(run.changes)
    return commit(runContext, 'kernel.branch_task', output, run.sid, {
      observed_changes: observed.changes,
      observed_changes_truncated: observed.truncated,
    })
  }

  // ---- kernel.synthesize ----------------------------------------------------

  const synthesize = async ({ context, input }) => {
    const runContext = foldInput(context, input)
    const replayed = replay(runContext, 'kernel.synthesize')
    if (replayed) return replayed
    const subject = runContext?.subject ?? {}
    const project = projectFor(subject.projectId)
    const tasks = taskList(runContext?.tasks)
    const summaries = tasks.map((task) => ({
      id: task?.id,
      agent: task?.agent,
      status: task?.status,
      summary: task?.summary ?? task?.output?.summary ?? '',
    }))
    const prompt = workflowPrompt({
      purpose: 'synthesize',
      subject,
      project,
      lines: [
        'Summarize the completed workflow for the card.',
        `Task results: ${boundedText(JSON.stringify(summaries), 20000) || '[]'}`,
        'Return {"summary":"<overall outcome>","evidence":["<notable result or proof>"]} and keep the JSON under 64 KiB.',
      ],
    })
    let run
    try {
      run = await runAgent({ context, purpose: 'synthesize', prompt })
    } catch (error) {
      return fail(error)
    }
    const parsed = run.json
    if (!isPlainObject(parsed)
      || typeof parsed.summary !== 'string' || parsed.summary.length === 0
      || !validFindings(parsed.evidence)) {
      return invalidJsonEnvelope('synthesize', run.text)
    }
    const output = {
      summary: parsed.summary,
      evidence: (Array.isArray(parsed.evidence) ? parsed.evidence : []).slice(0, 20).map((e) => boundedText(e, 500)),
    }
    if (JSON.stringify(output).length > MAX_OUTPUT_BYTES) {
      return { ok: false, error: 'synthesis output exceeds the 65536-byte bound', retryable: false }
    }
    // The inner `output` is the FlowKit synthesize handler shape (spec §4).
    return commit(runContext, 'kernel.synthesize', { output }, run.sid)
  }

  // ---- kernel.rule (deterministic; same evaluation as the scripted handlers) --

  const ruleHandler = async ({ context, input }) => {
    const facts = context?.facts ?? input?.facts ?? {}
    const tasks = taskList(context?.tasks ?? input?.tasks)
    const rule = input?.rule ?? context?.rule

    let action = null
    if (rule === 'routeTriage') {
      action = facts?.triage?.route ?? null
    } else if (rule === 'routeAssess') {
      action = facts?.assess?.verdict ?? null
    } else if (rule === 'allTasksCompleted') {
      // An empty task set is not a completed plan: fail closed.
      action = tasks.length > 0 && tasks.every((task) => task?.status === 'completed')
        ? 'complete'
        : 'fail'
    }
    return { ok: true, output: { action } }
  }

  return {
    'kernel.system_step': systemStep,
    'kernel.plan': planHandler,
    'kernel.branch_task': branchTask,
    'kernel.synthesize': synthesize,
    'kernel.rule': ruleHandler,
  }
}