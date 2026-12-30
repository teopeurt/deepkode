// [deepkode] Task orchestration plugin (in-engine): the agents.create/followup driving surface.
// Provides the internal service deepkodeTasks (called by deepkode-api):
//   createTask({cwd, brief, preset, project_id, card_id}) → {sid}
//   sendComment(sid, text) → {ok}
//   getTaskStatus(sid) → {sid, status, reply}
// HTTP routes all live in deepkode-api (avoids /api/tasks route conflicts).
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createLocalWorkspacePolicy, workspacesOverlap } from './local-workspace-policy.js'
import { mountLocalFileTools } from './local-file-tools.js'
import { LocalRunState } from './local-run-state.js'

export const name = 'deepkode-tasks'
// Core services only; optional collaborators (agentPresets, storage, worktree, KB) stay behind ctx.get().
export const inject = ['agents', 'sessions', 'llm', 'sessionData', 'deepkodeBoard', 'deepkodeStorage']

// Workflow activities run behind the FlowKit activity bridge, whose own wait
// budget defaults to 30 minutes; the agent timeout stays under it so a hung
// session surfaces as a typed retryable error instead of a bridge timeout.
const DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS = 25 * 60 * 1000


export function apply(ctx, { defaultRoute = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, localMode = false, localRoots, localProtectedPaths } = {}) {
  const { agents, sessions } = ctx
  const board = ctx.get('deepkodeBoard')
  const storage = ctx.get('deepkodeStorage')?.storage
  const worktree = ctx.get('deepkodeWorktree')
  const localPolicy = localMode ? createLocalWorkspacePolicy({ roots: localRoots, protectedPaths: localProtectedPaths }) : null
  const localRuns = localMode ? new LocalRunState({ storage, getBoard: () => board }) : null
  const localSessions = new Map()
  const localError = (message, code) => Object.assign(new Error(message), { code })
  const ensureLocalAdapter = (sid, workspace) => {
    const prior = localSessions.get(sid)
    if (prior?.workspace === workspace) return prior.adapter
    if (prior) prior.adapter.close()
    const adapter = localPolicy.openWorkspace(workspace)
    localSessions.set(sid, { workspace, adapter })
    return adapter
  }
  const releaseWhenIdle = (agent, workspace, sid, token) => {
    const done = () => localRuns.release(workspace, sid, token)
    if (typeof agent.whenIdle === 'function') void agent.whenIdle().then(done, done)
    else done()
  }

  ctx.provide('deepkodeTasks', {
    /** Create a task: in-engine agents.create + first instruction (if sendBrief=false nothing is sent; wait for later input). Returns {sid, isolated}. */
    async createTask({ cwd, brief, preset, project_id, card_id, sendBrief = true, internalize = false, modelSelection, confirm_local = false }) {
      const selectedRoute = modelSelection ?? readProjectModel(project_id)
      if (selectedRoute && !await modelIsConfigured(selectedRoute)) {
        throw Object.assign(new Error('model is not configured'), { code: 'MODEL_NOT_CONFIGURED' })
      }
      const sid = SessionId(`task-${randomUUID().slice(0, 12)}`)
      const pid = project_id ?? 'default'
      let localWorkspace = null
      const localCard = localMode && Boolean(card_id)
      if (localMode) {
        const project = project_id
          ? board?.projection?.projects?.[project_id]
          : Object.values(board?.projection?.projects ?? {}).find((p) => p.path && p.path === cwd)
        if (!project) throw localError('A registered project is required for local runs', 'LOCAL_WORKSPACE_REJECTED')
        localWorkspace = localPolicy.assertWorkspace(project.path)
        if (localPolicy.assertWorkspace(cwd) !== localWorkspace) {
          throw localError('Tasks use the registered project workspace, not a proposed subdirectory', 'LOCAL_WORKSPACE_REJECTED')
        }
        if (localCard && confirm_local !== true) {
          throw localError('Confirm editing the original local directory before starting a file-capable card run', 'LOCAL_CONFIRMATION_REQUIRED')
        }
      }
      // Task-level isolation: git repo → worktree (the agent runs in the isolation area and does not write the main workspace); non-git/failure falls back to the project directory
      let runCwd = cwd
      let worktreeInfo = null
      let isolated = false
      if (!localMode && worktree && card_id) {
        const wt = worktree.prepare(cwd, card_id, sid.slice(0, 8))
        if (wt) {
          runCwd = wt.path
          worktreeInfo = wt
        } else {
          isolated = true // M5: isolation area unavailable → visible flag (frontend shows "running in shared directory")
        }
      }
      let localLease = null
      if (localCard) {
        ensureLocalAdapter(sid, localWorkspace)
        localLease = localRuns.acquire(localWorkspace, sid)
      }
      let leaseWatched = false
      try {
      // Register the projection first, then create the agent: session/event starts right after create, so registration must come first
      if (board && (project_id || card_id)) {
        if (card_id) {
          const card = board.projection.projects?.[pid]?.cards?.[card_id]
          if (!card) {
            if (worktreeInfo) worktree.discard(cwd, worktreeInfo)
            throw new Error(`card '${card_id}' not in project '${pid}'`)
          }
        }
        board.registerSession(sid, pid, card_id ?? '')
        // Simple chat: write to the chat_sessions table (restored into the project's chats after a restart, not on the board)
        if (storage && !card_id) {
          storage.registerChat(sid, pid)
        }
        // Persist the execution snapshot (authoritative source for restoring the session→card mapping after a restart)
        if (storage && card_id) {
          const created = Date.now()
          storage.upsertExecution({
            id: sid, card_id, status: 'Pending', preset_json: '{}', deps_json: '[]',
            forked_from: null, started_at: null, finished_at: null, created_at: created,
          })
        }
        // Write the execution's workspace info into the projection (frontend shows the isolation state)
        const t = board.projection.projects?.[pid]?.cards?.[card_id]?.executions?.[sid]
        if (t) {
          t.worktree = worktreeInfo
          t.isolated = isolated
        }
      }
      const { agent } = await agents.create({
        sessionId: sid,
        meta: { cwd: runCwd },
        agentOptions: selectedRoute ?? defaultRoute,
        // Task-level assembly: preset mounting (native replacement for patch 3) + model-selection hook point
        setup: async (agentCtx, agent) => {
          if (localCard) mountLocalFileTools(agentCtx, ensureLocalAdapter(sid, localWorkspace), { sid, workspace: localWorkspace, runs: localRuns, agent })
          if (preset) {
            const presets = ctx.get('agentPresets')
            if (presets) await presets.mount(agentCtx, preset)
          }
        },
      })
      if (selectedRoute) agent.model.select(selectedRoute)
      if (sendBrief && brief) {
        // Task-start assembly (D3-9): project knowledge-base hits + stable prefix → first prompt
        let promptText = brief
        try {
          const kb = ctx.get('deepkodeKb')
          if (kb?.assembleTaskPrompt && (project_id || card_id)) {
            // Assemble (including the hit list) and record kbHits in the projection (shown in the frontend brief tab)
            const assembled = await kb.assembleTaskPromptFull({
              taskTitle: brief, // v2's brief = the task execution instruction (v1's title+description combined)
              taskDescription: '',
              projectId: pid,
              brief: true,
              internalize,
            })
            if (assembled) {
              promptText = assembled.prompt
              const t = board?.projection?.projects?.[pid]?.cards?.[card_id]?.executions?.[sid]
              if (t) t.brief_snapshot = assembled.kbHits
            }
          }
        } catch (e) {
          console.warn(`[deepkode-tasks] assembly failed (falling back to the raw brief):`, e?.message ?? e)
        }
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: promptText }],
          source: { kind: 'user' },
        }))
      }
      if (localCard) { releaseWhenIdle(agent, localWorkspace, sid, localLease); leaseWatched = true }
      console.log(`[deepkode-tasks] created ${sid} cwd=${runCwd} project=${pid ?? '-'} card=${card_id ?? '-'}${isolated ? ' (ISOLATION FAILED)' : ''}${sendBrief ? '' : ' (waiting input)'}`)
      return { sid, isolated, worktree: worktreeInfo, local_workspace: localWorkspace }
      } catch (e) {
        if (localLease && !leaseWatched) localRuns.release(localWorkspace, sid, localLease)
        throw e
      }
    },

    /** Cancel: in-engine agent.cancel (replaces v1's ACP session/cancel). */
    cancelTask(sid) {
      const agent = agents.get(SessionId(sid))
      if (!agent) return false
      agent.cancel('user-cancelled')
      return true
    },

    /** Comments = control channel: followup drives the agent. */
    async sendComment(sid, text, { confirm_local = false } = {}) {
      const localCard = localMode && Boolean(board?.projection?.sessionCard?.[sid])
      let localWorkspace = null
      let localLease = null
      let leaseWatched = false
      if (localCard) {
        if (confirm_local !== true) throw localError('Confirm editing the original local directory before continuing a file-capable card run', 'LOCAL_CONFIRMATION_REQUIRED')
        const pid = board?.projection?.sessionProject?.[sid]
        const project = board?.projection?.projects?.[pid]
        if (!project) throw localError('Project workspace is unavailable', 'LOCAL_WORKSPACE_REJECTED')
        localWorkspace = localPolicy.assertWorkspace(project.path)
        ensureLocalAdapter(sid, localWorkspace)
        localLease = localRuns.acquire(localWorkspace, sid)
      }
      try {
      // Historical session (not resumed after a restart): resume first to get a live agent, then drive it
      let agent = agents.get(SessionId(sid))
      if (!agent) {
        try {
          const resumed = await agents.resume({
            resumeSessionId: SessionId(sid),
            agentOptions: defaultRoute,
            setup: async (agentCtx, agent) => {
              if (localCard) mountLocalFileTools(agentCtx, ensureLocalAdapter(sid, localWorkspace), { sid, workspace: localWorkspace, runs: localRuns, agent })
            },
          })
          agent = resumed?.agent
        } catch (e) {
          throw new Error(`task ${sid} not resumeable: ${e?.message ?? e}`)
        }
      }
      if (!agent) throw new Error(`task ${sid} not live`)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }))
      if (localLease) { releaseWhenIdle(agent, localWorkspace, sid, localLease); leaseWatched = true }
      return { ok: true }
      } catch (e) {
        if (localLease && !leaseWatched) localRuns.release(localWorkspace, sid, localLease)
        throw e
      }
    },

    /** Preflight before creating a local card so a busy workspace cannot leave an empty card behind. */
    assertLocalCardReady({ project_id }) {
      if (!localMode) return
      const project = board?.projection?.projects?.[project_id]
      if (!project) throw localError('A registered project is required for local runs', 'LOCAL_WORKSPACE_REJECTED')
      const workspace = localPolicy.assertWorkspace(project.path)
      localRuns.assertAvailable(workspace)
    },

    /** Fork a session: copy the original session's history into a new session (continues independently without affecting the original). Returns {sid}. */
    async forkTask({ sid, project_id, card_id }) {
      if (localMode) throw localError('Fork is unavailable in local directory mode', 'LOCAL_OPERATION_UNAVAILABLE')
      const live = agents.get(SessionId(sid))
      if (live && !await sessions.flush(live.session)) throw new Error('could not flush parent session')
      const parent = await ctx.sessionData.open(SessionId(sid), { mode: 'read' })
      const last = (await parent.readEvents()).at(-1)
      if (!last) throw new Error('cannot fork an empty session')
      const newSid = SessionId(`task-${randomUUID().slice(0, 12)}`)
      const pid = project_id ?? board?.projection?.sessionProject?.[sid] ?? 'default'
      const child = await parent.fork(newSid, { at: last.seq, meta: { parentSession: parent.header.id } })
      const { agent } = await agents.createFromData(child, { mode: 'create', agentOptions: defaultRoute })
      const seed = await agent.session.readEvents()
      // Fold the seed history into the projection (the board only folds live events; the seed has to be added manually)
      if (board) {
        board.registerSession(newSid, pid, card_id ?? '')
        for (const ev of seed) board.fold(newSid, ev)
        if (storage && card_id) {
          storage.upsertExecution({
            id: newSid, card_id, status: 'Pending', preset_json: '{}', deps_json: '[]',
            forked_from: sid, started_at: null, finished_at: null, created_at: Date.now(),
          })
        }
        if (storage && !card_id) storage.registerChat(newSid, pid)
      }
      console.log(`[deepkode-tasks] forked ${sid} → ${newSid} (${seed.length} events)`)
      return { sid: newSid }
    },

    /** Task status: if the agent is live, read the session log in real time; otherwise query the projection. */
    async getTaskStatus(sid) {
      const agent = agents.get(SessionId(sid))
      if (agent) {
        return {
          sid: agent.id,
          status: agent.status,
          reply: extractAssistantText(await agent.session.readEvents()),
        }
      }
      // Not live (e.g. after an engine restart) → query the projection
      const pid = board?.projection?.sessionProject?.[sid]
      if (!pid) return { sid, status: 'unknown', reply: '' }
      const cardId = board.projection.sessionCard?.[sid]
      const proj = board.projection.projects?.[pid]
      const t = cardId ? proj?.cards?.[cardId]?.executions?.[sid] : proj?.chats?.[sid]
      return { sid, status: t?.status ?? 'unknown', reply: extractTaskReply(t) }
    },

    /**
     * Internal workflow-agent runner (plan Task 6): create one DSH session the
     * same way createTask does, send a single prompt, wait for idle (bounded by
     * maxTurns idle cycles and timeoutMs), and return the final assistant text
     * plus parsed JSON and, in local mode, the recorded workspace file changes.
     * It never creates cards or board/execution rows (the workflow card already
     * exists), never alters createTask semantics, and never runs shell tools:
     * local mode gets only the existing scoped read/write workspace tools.
     */
    async runWorkflowAgent({
      cwd, prompt, projectId, cardId, confirmLocal = false,
      purpose = 'workflow-step', modelSelection, maxTurns = 1,
      timeoutMs = DEFAULT_WORKFLOW_AGENT_TIMEOUT_MS, onSession, textOnly = false,
      toolsProfile = 'workspace',
    } = {}) {
      if (typeof prompt !== 'string' || prompt.trim().length === 0) {
        throw localError('runWorkflowAgent requires a nonempty prompt', 'WORKFLOW_AGENT_INVALID')
      }
      const timeout = Number(timeoutMs)
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw localError('runWorkflowAgent timeoutMs must be a positive number', 'WORKFLOW_AGENT_INVALID')
      }
      const selectedRoute = modelSelection ?? readProjectModel(projectId)
      if (selectedRoute && !await modelIsConfigured(selectedRoute)) {
        throw Object.assign(new Error('model is not configured'), { code: 'MODEL_NOT_CONFIGURED', retryable: true })
      }
      const sid = SessionId(`task-${randomUUID().slice(0, 12)}`)
      // Report the session id immediately so the caller can keep a
      // cancel-abortable mapping before any agent work starts.
      try { onSession?.(sid) } catch { /* mapping is best effort */ }
      let localWorkspace = null
      if (localMode) {
        const project = projectId
          ? board?.projection?.projects?.[projectId]
          : Object.values(board?.projection?.projects ?? {}).find((p) => p.path && p.path === cwd)
        if (!project) throw localError('A registered project is required for local runs', 'LOCAL_WORKSPACE_REJECTED')
        localWorkspace = localPolicy.assertWorkspace(project.path)
        if (cwd && localPolicy.assertWorkspace(cwd) !== localWorkspace) {
          throw localError('Workflow agents use the registered project workspace, not a proposed subdirectory', 'LOCAL_WORKSPACE_REJECTED')
        }
        if (confirmLocal !== true) {
          throw localError('Confirm editing the original local directory before starting a file-capable workflow run', 'LOCAL_CONFIRMATION_REQUIRED')
        }
      }
      // Standard mode mounts no preset/tool grants on workflow agents, so a
      // branch task would have no file tools at all. Give it the same scoped
      // workspace read/write tools as local mode, rooted at the project
      // workspace it was handed, and record the file changes it makes.
      let stdWorkspace = null
      let stdAdapter = null
      let stdRuns = null
      let stdChanges = null
      if (!localMode && !textOnly && typeof cwd === 'string' && cwd) {
        const policy = createLocalWorkspacePolicy({
          roots: [cwd],
          protectedPaths: [
            process.env.DSH_HOME, process.env.DEEPKODE_DB, process.env.DEEPKODE_SESSIONS_ROOT,
            process.env.DEEPKODE_AUTH_FILE, process.env.DEEPKODE_PROVIDER_CONFIG, process.env.DEEPKODE_MODEL_FILE,
          ].filter(Boolean),
        })
        stdWorkspace = policy.assertWorkspace(cwd)
        stdAdapter = policy.openWorkspace(stdWorkspace)
        stdChanges = []
        stdRuns = {
          assertWriter: () => {},
          recordChange: (_sid, _workspace, relativePath, operation) => {
            const change = { path: relativePath, kind: operation === 'created' ? 'created' : 'modified' }
            const at = stdChanges.findIndex((c) => c.path === relativePath)
            if (at >= 0) stdChanges[at] = { ...change, kind: stdChanges[at].kind }
            else stdChanges.push(change)
          },
        }
      }
      const turns = Math.max(1, Number(maxTurns) || 1)
      let localLease = null
      let leaseWatched = false
      let agent = null
      try {
        if (localWorkspace) {
          ensureLocalAdapter(sid, localWorkspace)
          localLease = localRuns.acquire(localWorkspace, sid)
        }
        const created = await agents.create({
          sessionId: sid,
          meta: { cwd: localWorkspace ?? cwd },
          agentOptions: selectedRoute ?? defaultRoute,
          setup: async (agentCtx, createdAgent) => {
            if (textOnly) {
              // JSON-only workflow steps (triage, assess_code, plan, synthesize)
              // must never roam the workspace. Restrict every inherited tool
              // and add a scoped system instruction; fail closed if tools remain
              // visible after the restriction.
              const inherited = agentCtx.tools.getAll(createdAgent)
              if (inherited.length > 0) agentCtx.tools.restrict({ deny: inherited.map((tool) => tool.name) })
              const visible = agentCtx.tools.getAll(createdAgent)
              if (visible.length > 0) {
                throw Object.assign(new Error('workflow text-only step still has tools'), { code: 'WORKFLOW_AGENT_TOOLS' })
              }
              const baseOrder = agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
              agentCtx.systemPrompt.section({
                name: 'workflow:text-only',
                order: baseOrder + 10,
                text: 'This is a text-only workflow step. Do not call tools. Respond with only the requested JSON object and nothing else.',
              })
            } else if (localWorkspace) {
              mountLocalFileTools(agentCtx, ensureLocalAdapter(sid, localWorkspace), { sid, workspace: localWorkspace, runs: localRuns, agent: createdAgent, profile: toolsProfile })
            } else if (stdWorkspace && stdAdapter) {
              mountLocalFileTools(agentCtx, stdAdapter, { sid, workspace: stdWorkspace, runs: stdRuns, agent: createdAgent, profile: toolsProfile })
            }
          },
        })
        agent = created.agent
        if (selectedRoute) agent.model.select(selectedRoute)
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        }))
        if (localLease) { releaseWhenIdle(agent, localWorkspace, sid, localLease); leaseWatched = true }
        await awaitAgentIdle(agent, sid, turns, timeout)
        const events = await agent.session.readEvents()
        const turnFailure = extractTurnFailure(events)
        if (turnFailure) {
          throw Object.assign(new Error(turnFailure.message), {
            code: turnFailure.code,
            retryable: turnFailure.retryable,
          })
        }
        const text = extractAssistantText(events)
        console.log(`[deepkode-tasks] workflow agent ${sid} purpose=${purpose} cwd=${localWorkspace ?? cwd ?? '-'} finished`)
        return {
          sid,
          text,
          json: parseLooseJson(text),
          changes: localWorkspace ? (localRuns.loadEvidence(sid)?.changes ?? []) : (stdChanges ?? undefined),
        }
      } catch (error) {
        if (localLease && !leaseWatched) localRuns.release(localWorkspace, sid, localLease)
        throw error
      } finally {
        try { stdAdapter?.close?.() } catch { /* ignore */ }
      }
    },

    readProjectModel,
    async saveProjectModel(pid, route) {
      if (route && !await modelIsConfigured(route)) return false
      storage.setConfig(pid, 'default_model', JSON.stringify(route))
      return true
    },

    async selectModel(sid, { provider, model }) {
      const invalid = (msg, code) => Object.assign(new Error(msg), { code })
      if (typeof provider !== 'string' || typeof model !== 'string' || !provider || !model) throw invalid('provider and model required', 'MODEL_INVALID')
      if (!await modelIsConfigured({ provider, model })) throw invalid('model is not configured', 'MODEL_NOT_CONFIGURED')
      const agent = agents.get(SessionId(sid))
      if (!agent) throw invalid('session is not live', 'SESSION_NOT_LIVE')
      agent.model.select({ provider, model })
      const selected = agent.model.current()
      // Never report a switch unless the agent's own selection reader agrees.
      if (!selected || selected.provider !== provider || selected.model !== model) throw invalid('model selection failed', 'MODEL_SELECT_FAILED')
      return selected
    },
  })

  function readProjectModel(pid) {
    if (!pid) return null
    try { return JSON.parse(storage?.getConfig(pid, 'default_model') ?? 'null') } catch { return null }
  }

  async function modelIsConfigured({ provider, model }) {
    try { return await ctx.llm.isModelInCatalog(provider, model) } catch { return false }
  }

  console.log('[deepkode-tasks] orchestration service provided: deepkodeTasks')
}

/** Detect a provider/agent turn failure recorded in the session log.
 * DSH resolves `whenIdle()` and sets status idle even when the turn ended with
 * an error event, so an empty assistant reply alone loses the real cause
 * (e.g. MISSING_CREDENTIAL). Return the last turn/end error as a typed,
 * bounded failure; missing credentials are non-retryable. */
function extractTurnFailure(events) {
  if (!Array.isArray(events)) return null
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type !== 'turn/end') continue
    const reason = ev.reason ?? ev.data?.reason
    if (reason?.kind !== 'error' && !reason?.error) return null
    const cause = reason.error ?? {}
    const code = typeof cause.code === 'string' && cause.code ? cause.code : 'WORKFLOW_AGENT_FAILED'
    const nonRetryable = ['MISSING_CREDENTIAL', 'MODEL_NOT_CONFIGURED', 'PERMISSION_DENIED', 'AUTH'].includes(code)
      || cause.retryable === false
    return {
      message: typeof cause.message === 'string' && cause.message
        ? cause.message
        : 'workflow agent turn failed',
      code,
      retryable: !nonRetryable,
    }
  }
  return null
}

/** Extract the last assistant text from the session log. */
function extractAssistantText(events) {
  let text = ''
  for (const ev of events) {
    if (ev.type !== 'assistant/message') continue
    const msg = ev.message ?? ev.data?.message ?? {}
    text = (msg.content ?? [])
      .filter((b) => b?.type === 'text')
      .map((b) => b.text)
      .join('')
  }
  return text.trim()
}

/**
 * Parse a JSON object out of a model reply: direct JSON first, then the first
 * ```json fenced block. Returns undefined when no parseable JSON is present;
 * callers treat that as a non-retryable invalid-output error.
 */
export function parseLooseJson(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try { return JSON.parse(trimmed) } catch { /* fall through */ }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()) } catch { /* fall through */ }
  }
  return undefined
}

/**
 * Wait for a workflow agent to go idle, bounded by maxTurns idle cycles and a
 * wall-clock deadline. Cancels the agent and throws typed errors on timeout,
 * cancellation, or agent failure (provider errors stay retryable).
 */
async function awaitAgentIdle(agent, sid, maxTurns, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const timedOut = (reason) => Object.assign(
    new Error(`workflow agent ${sid} ${reason}`),
    { code: 'WORKFLOW_AGENT_TIMEOUT', retryable: true },
  )
  for (let turn = 0; turn < maxTurns; turn++) {
    if (typeof agent.whenIdle === 'function') {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        try { agent.cancel('workflow-agent-timeout') } catch { /* already gone */ }
        throw timedOut(`did not go idle within ${timeoutMs}ms`)
      }
      const finished = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(false), remaining)
        if (typeof timer.unref === 'function') timer.unref()
        Promise.resolve(agent.whenIdle()).then(
          () => { clearTimeout(timer); resolve(true) },
          (error) => { clearTimeout(timer); reject(error) },
        )
      })
      if (!finished) {
        try { agent.cancel('workflow-agent-timeout') } catch { /* already gone */ }
        throw timedOut(`did not go idle within ${timeoutMs}ms`)
      }
    }
    if (agent.status === 'cancelled') {
      throw Object.assign(new Error(`workflow agent ${sid} was cancelled`), { code: 'WORKFLOW_AGENT_CANCELLED', retryable: false })
    }
    if (agent.lastError || agent.status === 'error') {
      const cause = agent.lastError
      throw Object.assign(
        new Error(`workflow agent ${sid} failed${cause ? `: ${cause.message}` : ''}`),
        { code: 'WORKFLOW_AGENT_FAILED', retryable: cause ? cause.retryable !== false : true },
      )
    }
    const status = agent.status
    if (status !== 'working' && status !== 'busy') return
  }
  try { agent.cancel('workflow-agent-turn-limit') } catch { /* already gone */ }
  throw timedOut(`exceeded the ${maxTurns}-turn limit`)
}

/** Extract the last Text activity from a projection TaskState. */
function extractTaskReply(t) {
  if (!t) return ''
  const texts = []
  for (let i = t.activities.length - 1; i >= 0; i--) {
    const a = t.activities[i]
    if ('Text' in a) texts.unshift(a.Text.text)
    if (texts.length >= 3) break
  }
  return texts.join('\n')
}

export default { name, inject, apply }
