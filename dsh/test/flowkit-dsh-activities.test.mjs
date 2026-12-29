// DSH activity handler tests (plan Task 6): the real createFlowkitActivities
// plus the real deepkodeTasks.runWorkflowAgent, driven by a scripted
// agents/llm fixture modeled on rc3/integration-local.mjs — no real provider,
// no network, no API keys. The fake agent answers from prompt-marker-keyed
// scripts and, in local mode, drives the genuinely mounted scoped workspace
// tools (real adapter writes, real LocalRunState lease/evidence).
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/flowkit-dsh-activities.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Storage } from '../deepkode-storage.js'
import { apply as applyTasks } from '../rc3/deepkode-tasks.js'
import { createFlowkitActivities } from '../rc3/flowkit-activities.js'

// ---------- fixtures ----------

/** Scripted agent double: one turn per followup, marker-keyed behaviors. */
function fakeAgent(sid, behaviors) {
  const events = []
  const state = { status: 'ready', lastError: null }
  const agent = {
    id: sid,
    get status() { return state.status },
    get lastError() { return state.lastError },
    prompts: [],
    session: { readEvents: async () => [...events] },
    model: { selections: [], select(route) { this.selections.push(route) }, current() { return null } },
    cancel(reason) { state.status = 'cancelled'; agent.cancelReason = reason },
    whenIdle: () => Promise.resolve(),
    followup(message) {
      const prompt = (message.content ?? [])
        .filter((b) => b?.type === 'text')
        .map((b) => b.text)
        .join('')
      agent.prompts.push(prompt)
      state.status = 'working'
      let resolveIdle
      const done = new Promise((resolve) => { resolveIdle = resolve })
      agent.whenIdle = () => done
      void (async () => {
        try {
          const reply = await behaviors(prompt, agent)
          if (reply.turnError) {
            events.push({ type: 'turn/end', data: { turn: 1, reason: reply.turnError } })
          } else {
            events.push({ type: 'assistant/message', message: { content: [{ type: 'text', text: reply.text ?? '' }] } })
          }
          state.status = 'idle'
        } catch (error) {
          state.lastError = error
          state.status = 'error'
        }
        resolveIdle()
      })()
    },
  }
  return agent
}

/** Marker-keyed behaviors: 'TASK TYPE: <ref>' selects the scripted reply. */
function scriptedBehaviors({ triage, assess = [], plan, branch, synthesize } = {}) {
  const assessQueue = [...assess]
  return async (prompt, agent) => {
    if (prompt.includes('TASK TYPE: triage')) {
      if (triage instanceof Error) throw triage
      return { text: triage === undefined ? JSON.stringify({ route: 'proceed', summary: 'looks implementable' }) : typeof triage === 'string' ? triage : JSON.stringify(triage) }
    }
    if (prompt.includes('TASK TYPE: assess_code')) {
      const next = assessQueue.shift()
      if (next instanceof Error) throw next
      return { text: next === undefined ? JSON.stringify({ verdict: 'proceed', findings: [] }) : typeof next === 'string' ? next : JSON.stringify(next) }
    }
    if (prompt.includes('TASK TYPE: plan')) {
      if (plan instanceof Error) throw plan
      return { text: plan === undefined ? JSON.stringify({ tasks: [{ id: 't1', agent: 'coder', input: { goal: 'fix' } }] }) : typeof plan === 'string' ? plan : JSON.stringify(plan) }
    }
    if (prompt.includes('TASK TYPE: branch_task')) {
      if (branch instanceof Error) throw branch
      // Simulate the model using the mounted scoped write tool when present.
      const write = agent.tools?.registered?.find((t) => t.name === 'write_workspace_text')
      if (write) await write.execute({ path: 'notes.txt', text: 'after\n' })
      if (typeof branch === 'function') return branch(prompt, agent)
      return { text: branch === undefined ? JSON.stringify({ summary: 'fixed', evidence: ['tests passed'] }) : typeof branch === 'string' ? branch : JSON.stringify(branch) }
    }
    if (prompt.includes('TASK TYPE: synthesize')) {
      if (synthesize instanceof Error) throw synthesize
      return { text: synthesize === undefined ? JSON.stringify({ summary: 'done', evidence: ['triage ok'] }) : typeof synthesize === 'string' ? synthesize : JSON.stringify(synthesize) }
    }
    throw new Error(`unexpected prompt: ${prompt.slice(0, 60)}`)
  }
}

/**
 * Harness: fake ctx + agents/llm double → real deepkodeTasks.apply → real
 * createFlowkitActivities against the Task 5 activityContext shape.
 */
function makeHarness({ localMode = false, behaviors, maxAssessRounds = 3 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-dsh-activities-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'existing.txt'), 'original\n')
  const storage = new Storage(join(dir, 'deepkode.db'))
  storage.upsertProject('p-1', 'P1', workspace, '{}')
  const board = { projection: { projects: { 'p-1': { id: 'p-1', name: 'P1', path: workspace, cards: {} } } } }
  const created = []
  const agents = {
    async create({ sessionId, setup }) {
      const agent = fakeAgent(sessionId, behaviors ?? scriptedBehaviors({}))
      agent.tools = {
        registered: [],
        denied: [],
        inherited: [{ name: 'bash' }],
        getAll() { return [...this.inherited, ...this.registered].filter((t) => !this.denied.includes(t.name)) },
        restrict({ deny }) { this.denied.push(...deny) },
        register(tool) { this.registered.push(tool) },
      }
      agent.systemPrompt = {
        sections: [],
        getSectionOrder() { return 0 },
        section(s) { this.sections.push(s); return () => {} },
      }
      created.push(agent)
      await setup({ tools: agent.tools, systemPrompt: agent.systemPrompt }, agent)
      return { agent }
    },
    get() { return null },
  }
  const provided = {}
  const modelCatalogCalls = []
  const llm = {
    isModelInCatalog: async (provider, model) => {
      modelCatalogCalls.push([provider, model])
      return true
    },
  }
  const ctx = {
    agents,
    sessions: { flush: async () => true },
    llm,
    get(name) {
      return ({
        deepkodeBoard: board,
        deepkodeStorage: { storage },
        llm,
      })[name] ?? null
    },
    provide(name, service) { provided[name] = service },
  }
  applyTasks(ctx, localMode
    ? { localMode: true, localRoots: [workspace], localProtectedPaths: [] }
    : {})
  const tasks = provided.deepkodeTasks
  const activities = createFlowkitActivities({
    ctx,
    localMode,
    getProject: (pid) => board.projection.projects[pid],
    board,
    storage,
    tasks,
    handlerRegistryVersion: 'deepkode-v1',
  })
  const subject = {
    projectId: 'p-1',
    cardId: 'c-1',
    workspace,
    title: 'Fix the login bug',
    description: 'triage → assess → plan → execute',
    maxAssessRounds,
    localMode,
    handlerRegistryVersion: 'deepkode-v1',
  }
  const context = (extra = {}) => ({
    namespace: 'deepkode', runId: 'run-1', subject,
    workflowTemplate: { activities: { assess_code: { maxRounds: maxAssessRounds } } },
    ...extra,
  })
  return {
    dir,
    workspace,
    storage,
    board,
    ctx,
    created,
    tasks,
    activities,
    subject,
    modelCatalogCalls,
    context,
    cleanup() {
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

// ---------- 1. triage: happy path, invalid JSON, provider failure ----------

test('triage runs a DSH session and returns the triage fact envelope', async () => {
  const h = makeHarness()
  try {
    const result = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'triage' } })
    assert.deepEqual(result, { ok: true, output: { triage: { route: 'proceed', summary: 'looks implementable' } } })
    assert.equal(h.created.length, 1)
    const prompt = h.created[0].prompts[0]
    assert.match(prompt, /TASK TYPE: triage/)
    assert.ok(prompt.includes(h.workspace))
    assert.ok(prompt.includes('Fix the login bug'))
    // No credentials ever enter the prompt (and the module never sees the callback token).
    assert.doesNotMatch(prompt, /api[_-]?key|secret|token/i)
    // The session mapping landed in workflow_activity_state.
    const row = h.storage.getWorkflowActivityState('run-1', 'run-1:kernel.system_step:triage')
    assert.ok(row)
    assert.match(row.state_json, /"session_id":"task-/)
    assert.match(row.state_json, /"fingerprint":/)
  } finally {
    h.cleanup()
  }
})

test('triage invalid JSON maps to a non-retryable error; provider failure stays retryable', async () => {
  const invalid = makeHarness({ behaviors: scriptedBehaviors({ triage: 'definitely not json' }) })
  const provider = makeHarness({ behaviors: scriptedBehaviors({ triage: new Error('provider 500') }) })
  try {
    const bad = await invalid.activities['kernel.system_step']({ context: invalid.context(), input: { ref: 'triage' } })
    assert.equal(bad.ok, false)
    assert.equal(bad.retryable, false)
    assert.match(bad.error, /invalid JSON/)

    const failed = await provider.activities['kernel.system_step']({ context: provider.context(), input: { ref: 'triage' } })
    assert.equal(failed.ok, false)
    assert.equal(failed.retryable, true)
    assert.match(failed.error, /provider 500/)
  } finally {
    invalid.cleanup()
    provider.cleanup()
  }
})

test('JSON-only workflow steps restrict every tool and add a text-only system instruction', async () => {
  const h = makeHarness()
  try {
    const result = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'triage' } })
    assert.equal(result.ok, true)
    const agent = h.created[0]
    assert.ok(agent.tools.denied.includes('bash'), 'inherited tools are denied')
    assert.equal(agent.tools.getAll().length, 0, 'no tools remain visible to a JSON-only step')
    assert.ok(agent.systemPrompt.sections.some((s) => s.name === 'workflow:text-only'))
  } finally {
    h.cleanup()
  }
})

test('a turn/end provider error with no assistant text surfaces the real cause', async () => {
  const h = makeHarness({ behaviors: async () => ({
    text: '',
    turnError: {
      kind: 'error',
      error: { message: 'no API key for provider route "deepseek-official"', code: 'MISSING_CREDENTIAL' },
    },
  }) })
  try {
    const result = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'triage' } })
    assert.equal(result.ok, false)
    assert.equal(result.retryable, false)
    assert.match(result.error, /no API key for provider route/)
    assert.match(result.error, /deepseek-official/)
  } finally {
    h.cleanup()
  }
})

// ---------- 1b. template model overrides reach model routing ----------

test('a template model string resolves against the project route and reaches modelIsConfigured as a route', async () => {
  const h = makeHarness()
  try {
    h.storage.setConfig('p-1', 'default_model', JSON.stringify({ provider: 'deepseek-official', model: 'deepseek-chat' }))
    const result = await h.activities['kernel.system_step']({
      context: h.context({ workflowTemplate: { activities: { triage: { model: 'deepseek-reasoner' } } } }),
      input: { ref: 'triage' },
    })
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(h.modelCatalogCalls, [['deepseek-official', 'deepseek-reasoner']])
    assert.deepEqual(h.created[0].model.selections, [{ provider: 'deepseek-official', model: 'deepseek-reasoner' }])
  } finally {
    h.cleanup()
  }
})

test('a template model string can use the subject model selection as the provider base', async () => {
  const h = makeHarness()
  try {
    const subject = { ...h.subject, modelSelection: { provider: 'subject-provider', model: 'subject-model' } }
    const result = await h.activities['kernel.system_step']({
      context: h.context({
        subject,
        workflowTemplate: { activities: { triage: { model: 'override-model' } } },
      }),
      input: { ref: 'triage' },
    })
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(h.modelCatalogCalls, [['subject-provider', 'override-model']])
  } finally {
    h.cleanup()
  }
})

test('a template {provider, model} override is used as-is for modelIsConfigured', async () => {
  const h = makeHarness()
  try {
    h.storage.setConfig('p-1', 'default_model', JSON.stringify({ provider: 'deepseek-official', model: 'deepseek-chat' }))
    const result = await h.activities['kernel.system_step']({
      context: h.context({
        workflowTemplate: { activities: { triage: { model: { provider: 'openrouter', model: 'anthropic/claude' } } } },
      }),
      input: { ref: 'triage' },
    })
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(h.modelCatalogCalls, [['openrouter', 'anthropic/claude']])
    assert.deepEqual(h.created[0].model.selections, [{ provider: 'openrouter', model: 'anthropic/claude' }])
  } finally {
    h.cleanup()
  }
})

test('an empty legacy model string means no override and falls back to the project route', async () => {
  const h = makeHarness()
  try {
    h.storage.setConfig('p-1', 'default_model', JSON.stringify({ provider: 'deepseek-official', model: 'deepseek-chat' }))
    const result = await h.activities['kernel.system_step']({
      context: h.context({ workflowTemplate: { activities: { triage: { model: '' } } } }),
      input: { ref: 'triage' },
    })
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(h.modelCatalogCalls, [['deepseek-official', 'deepseek-chat']])
    assert.deepEqual(h.created[0].model.selections, [{ provider: 'deepseek-official', model: 'deepseek-chat' }])
  } finally {
    h.cleanup()
  }
})

// ---------- 2. assess_code: rounds, bound escalation, envelope mapping ----------

test('assess_code returns round facts and escalates revise to block at the round bound', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({
    assess: [
      { verdict: 'revise', findings: ['missing test'] },
      { verdict: 'proceed', findings: [] },
    ],
  }) })
  try {
    const first = await h.activities['kernel.system_step']({ context: h.context({ facts: {} }), input: { ref: 'assess_code', entry_epoch: 0 } })
    assert.deepEqual(first.output, { assess: { verdict: 'revise', round: 1, findings: ['missing test'] } })
    const second = await h.activities['kernel.system_step']({
      context: h.context({ facts: { assess: { verdict: 'revise', round: 1, findings: ['missing test'] } } }),
      input: { ref: 'assess_code', entry_epoch: 1 },
    })
    assert.deepEqual(second.output, { assess: { verdict: 'proceed', round: 2, findings: [] } })
    // The second round is a genuinely new invocation (different entry epoch), so a new session ran.
    assert.equal(h.created.length, 2)
    assert.ok(h.created[1].prompts[0].includes('missing test'))

    // Bound escalation: maxAssessRounds=1 turns the final revise into block.
    const bounded = makeHarness({ maxAssessRounds: 1, behaviors: scriptedBehaviors({
      assess: [{ verdict: 'revise', findings: ['still broken'] }],
    }) })
    try {
      const blocked = await bounded.activities['kernel.system_step']({ context: bounded.context(), input: { ref: 'assess_code', entry_epoch: 0 } })
      assert.deepEqual(blocked.output, { assess: { verdict: 'block', round: 1, findings: ['still broken'] } })
    } finally {
      bounded.cleanup()
    }
  } finally {
    h.cleanup()
  }
})

test('assess_code prompt is a pre-implementation gate, not a workspace inspection', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({ assess: [{ verdict: 'proceed', findings: [] }] }) })
  try {
    const res = await h.activities['kernel.system_step']({
      context: h.context({ facts: { triage: { route: 'proceed', summary: 'feasible request' } } }),
      input: { ref: 'assess_code', entry_epoch: 0 },
    })
    assert.equal(res.ok, true)
    const prompt = h.created[0].prompts[0]
    assert.match(prompt, /pre-implementation readiness gate/)
    assert.match(prompt, /implementation has not started/i)
    assert.match(prompt, /Triage summary: feasible request/)
    assert.ok(!prompt.includes('Inspect the current state of the workspace'), 'assess must not ask a text-only step to inspect the workspace')
    assert.ok(!prompt.includes('when the work is complete'), 'assess must not require completion before the execute stage ran')
  } finally {
    h.cleanup()
  }
})

test('assess_code invalid JSON is non-retryable and the same-epoch retry replays instead of a new session', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({ assess: ['not json {'] }) })
  try {
    const bad = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'assess_code', entry_epoch: 0 } })
    assert.equal(bad.ok, false)
    assert.equal(bad.retryable, false)
    assert.equal(h.created.length, 1)

    // A retried request that never committed replays nothing and runs again
    // (no stored output), but a committed one replays exactly.
    const okHarness = makeHarness()
    try {
      const input = { ref: 'assess_code', entry_epoch: 0 }
      const first = await okHarness.activities['kernel.system_step']({ context: okHarness.context(), input })
      const again = await okHarness.activities['kernel.system_step']({ context: okHarness.context(), input })
      assert.equal(again.ok, true)
      assert.deepEqual(again.output, first.output)
      assert.equal(okHarness.created.length, 1, 'replay must not start a second session')
    } finally {
      okHarness.cleanup()
    }
  } finally {
    h.cleanup()
  }
})

// ---------- 3. plan: validated tasks ----------

test('plan validates unique ids, allowed agents, at most 8 tasks, and no unknown keys', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({
    plan: JSON.stringify({
      tasks: [
        { id: 't1', agent: 'coder', input: { goal: 'fix' } },
        { id: 't2', agent: 'tester', input: { goal: 'verify' } },
      ],
    }),
  }) })
  try {
    const result = await h.activities['kernel.plan']({ context: h.context(), input: {} })
    assert.deepEqual(result.output, {
      tasks: [
        { id: 't1', agent: 'coder', input: { goal: 'fix' } },
        { id: 't2', agent: 'tester', input: { goal: 'verify' } },
      ],
    })
  } finally {
    h.cleanup()
  }

  const cases = [
    { plan: JSON.stringify({ tasks: [] }), error: /invalid plan: no tasks/ },
    { plan: JSON.stringify({ tasks: [{ id: 'a', agent: 'coder' }, { id: 'a', agent: 'coder' }] }), error: /duplicate task id a/ },
    { plan: JSON.stringify({ tasks: [{ id: 'a', agent: 'tester' }, { id: 'b', agent: 'tester' }, { id: 'c', agent: 'tester' }, { id: 'd', agent: 'tester' }, { id: 'e', agent: 'tester' }, { id: 'f', agent: 'tester' }, { id: 'g', agent: 'tester' }, { id: 'h', agent: 'tester' }, { id: 'i', agent: 'tester' }] }), error: /more than 8 tasks/ },
    { plan: JSON.stringify({ tasks: [{ id: 'a', agent: 'shell' }] }), error: /agent shell is not allowed/ },
    { plan: JSON.stringify({ tasks: [{ id: 'a', agent: 'coder', extra: true }] }), error: /unknown keys/ },
    { plan: 'garbage', error: /invalid JSON/ },
  ]
  for (const c of cases) {
    const bad = makeHarness({ behaviors: scriptedBehaviors({ plan: c.plan }) })
    try {
      const result = await bad.activities['kernel.plan']({ context: bad.context(), input: {} })
      assert.equal(result.ok, false, c.error)
      assert.equal(result.retryable, false, c.error)
      assert.match(result.error, c.error)
    } finally {
      bad.cleanup()
    }
  }
})

// ---------- 4. branch_task: local mode tools, lease, replay ----------

test('branch_task in local mode writes through the scoped workspace tools only and records the session mapping', async () => {
  const h = makeHarness({ localMode: true, behaviors: scriptedBehaviors({}) })
  try {
    const input = { taskId: 't1', agent: 'coder', entryEpoch: 0, stepIndex: 0, input: { goal: 'fix the login bug' } }
    const result = await h.activities['kernel.branch_task']({ context: h.context(), input })
    assert.equal(result.ok, true)
    assert.deepEqual(result.output, {
      taskId: 't1',
      summary: 'fixed',
      evidence: ['tests passed', 'created notes.txt'],
    })
    // The fixture file was really written inside the workspace; nothing else changed.
    assert.equal(readFileSync(join(h.workspace, 'notes.txt'), 'utf8'), 'after\n')
    assert.equal(readFileSync(join(h.workspace, 'existing.txt'), 'utf8'), 'original\n')
    // Only the two scoped workspace tools were mounted; no shell ever.
    assert.deepEqual(h.created[0].tools.registered.map((t) => t.name).sort(), ['read_workspace_text', 'write_workspace_text'])
    assert.ok(!h.created[0].tools.registered.some((t) => /bash|shell|exec/i.test(t.name)))
    // Session/result mapping stored under the operation key.
    const row = h.storage.getWorkflowActivityState('run-1', 'run-1:kernel.branch_task:t1')
    assert.ok(row)
    assert.match(row.state_json, /"session_id":"task-/)
    assert.match(row.state_json, /"summary":"fixed"/)
    const state = JSON.parse(row.state_json)
    assert.deepEqual(state.observed_changes, [{ path: 'notes.txt', kind: 'created' }])
    assert.equal(state.observed_changes_truncated, false)
    assert.deepEqual(state.output.evidence, ['tests passed', 'created notes.txt'])
  } finally {
    h.cleanup()
  }
})

test('only branch_task is told it may call tools; text-only steps are told not to', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({}) })
  try {
    const triage = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'triage' } })
    assert.equal(triage.ok, true)
    assert.match(h.created[0].prompts[0], /Do not call tools\./)
    const branch = await h.activities['kernel.branch_task']({
      context: h.context(),
      input: { taskId: 't1', agent: 'coder', entryEpoch: 0, stepIndex: 1, input: { goal: 'write hello.txt' } },
    })
    assert.equal(branch.ok, true)
    const prompt = h.created[1].prompts[0]
    assert.match(prompt, /You may use the workspace tools/)
    assert.ok(!prompt.includes('Do not call tools'), 'branch_task must be allowed to use workspace tools')
  } finally {
    h.cleanup()
  }
})

test('branch_task in standard mode mounts scoped workspace tools and records file changes', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({}) })
  try {
    const result = await h.activities['kernel.branch_task']({
      context: h.context(),
      input: { taskId: 't1', agent: 'coder', entryEpoch: 0, stepIndex: 0, input: { goal: 'write notes' } },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(h.created[0].tools.registered.map((t) => t.name).sort(), ['read_workspace_text', 'write_workspace_text'])
    assert.equal(readFileSync(join(h.workspace, 'notes.txt'), 'utf8'), 'after\n')
    assert.deepEqual(result.output.evidence, ['tests passed', 'created notes.txt'])
    const state = JSON.parse(h.storage.getWorkflowActivityState('run-1', 'run-1:kernel.branch_task:t1').state_json)
    assert.deepEqual(state.observed_changes, [{ path: 'notes.txt', kind: 'created' }])
  } finally {
    h.cleanup()
  }
})

test('branch_task replay after a bridge restart returns the stored result without a second session', async () => {
  const h = makeHarness({ localMode: true, behaviors: scriptedBehaviors({}) })
  try {
    const input = { taskId: 't1', agent: 'coder', entryEpoch: 0, stepIndex: 0, input: { goal: 'fix' } }
    const first = await h.activities['kernel.branch_task']({ context: h.context(), input })
    const stored = h.storage.getWorkflowActivityState('run-1', 'run-1:kernel.branch_task:t1')

    // Simulate the bridge restart: same request re-dispatched with a fresh context object.
    const replayed = await h.activities['kernel.branch_task']({ context: h.context(), input })
    assert.equal(replayed.ok, true)
    assert.deepEqual(replayed.output, first.output)
    assert.equal(h.created.length, 1, 'no duplicate DSH session for the same operation key')
    assert.equal(h.storage.getWorkflowActivityState('run-1', 'run-1:kernel.branch_task:t1').state_json, stored.state_json)

    // A different task is a different operation key: a new session is correct.
    const other = { ...input, taskId: 't2' }
    await h.activities['kernel.branch_task']({ context: h.context(), input: other })
    assert.equal(h.created.length, 2)
    assert.ok(h.storage.getWorkflowActivityState('run-1', 'run-1:kernel.branch_task:t2'))

    // The same key with a changed input (different entry epoch) is a new invocation.
    await h.activities['kernel.branch_task']({ context: h.context(), input: { ...input, taskId: 't3', entryEpoch: 1 } })
    assert.equal(h.created.length, 3)
    assert.equal(h.storage.getWorkflowActivityState('run-1', 'run-1:kernel.branch_task:t3').state_json.includes('"t3"'), true)
  } finally {
    h.cleanup()
  }
})

test('branch_task in local mode without confirmation is rejected', async () => {
  const h = makeHarness({ localMode: true, behaviors: scriptedBehaviors({}) })
  try {
    await assert.rejects(
      () => h.tasks.runWorkflowAgent({
        cwd: h.workspace,
        prompt: 'TASK TYPE: branch_task',
        projectId: 'p-1',
        confirmLocal: false,
      }),
      (error) => {
        assert.equal(error.code, 'LOCAL_CONFIRMATION_REQUIRED')
        return true
      },
    )
    assert.equal(h.created.length, 0)
  } finally {
    h.cleanup()
  }
})

test('the local single-writer lease blocks a second workflow agent until the first finishes', async () => {
  let releaseFirst
  const gate = new Promise((resolve) => { releaseFirst = resolve })
  const h = makeHarness({
    localMode: true,
    behaviors: scriptedBehaviors({
      branch: async () => {
        await gate
        return { text: JSON.stringify({ summary: 'fixed', evidence: ['tests passed'] }) }
      },
    }),
  })
  try {
    const input = { taskId: 't1', agent: 'coder', input: { goal: 'fix' } }
    const first = h.activities['kernel.branch_task']({ context: h.context(), input })
    // Give the first run a tick to acquire the lease, then start a second writer.
    await new Promise((resolve) => setImmediate(resolve))
    const second = await h.activities['kernel.branch_task']({ context: h.context(), input })
    assert.equal(second.ok, false)
    assert.equal(second.retryable, true, 'workspace busy is a transient, retryable condition')
    assert.match(second.error, /Workspace is busy/)

    releaseFirst()
    const done = await first
    assert.equal(done.ok, true)
    assert.equal(readFileSync(join(h.workspace, 'notes.txt'), 'utf8'), 'after\n')
    // After completion the state is committed: a follow-up call replays instead of writing again.
    const replayed = await h.activities['kernel.branch_task']({ context: h.context(), input })
    assert.deepEqual(replayed.output, done.output)
    assert.equal(h.created.length, 1)
  } finally {
    h.cleanup()
  }
})

// ---------- 5. synthesize: bounded JSON ----------

test('synthesize returns the bounded FlowKit output shape and rejects oversized output', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({
    synthesize: JSON.stringify({ summary: 'done', evidence: ['triage ok', 'tests passed'] }),
  }) })
  try {
    const result = await h.activities['kernel.synthesize']({
      context: h.context({ tasks: [{ id: 't1', agent: 'coder', status: 'completed', summary: 'fixed' }] }),
      input: {},
    })
    assert.deepEqual(result, { ok: true, output: { output: { summary: 'done', evidence: ['triage ok', 'tests passed'] } } })
    assert.match(h.created[0].prompts[0], /"t1"/)
  } finally {
    h.cleanup()
  }

  const oversized = 'x'.repeat(70_000)
  const big = makeHarness({ behaviors: scriptedBehaviors({
    synthesize: JSON.stringify({ summary: oversized, evidence: [] }),
  }) })
  const badJson = makeHarness({ behaviors: scriptedBehaviors({ synthesize: '<<nope>>' }) })
  try {
    const tooBig = await big.activities['kernel.synthesize']({ context: big.context(), input: {} })
    assert.equal(tooBig.ok, false)
    assert.equal(tooBig.retryable, false)
    assert.match(tooBig.error, /65536/)

    const invalid = await badJson.activities['kernel.synthesize']({ context: badJson.context(), input: {} })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.retryable, false)
  } finally {
    big.cleanup()
    badJson.cleanup()
  }
})

// ---------- 6. kernel.rule: deterministic evaluation ----------

test('kernel.rule evaluates routeTriage/routeAssess/allTasksCompleted from facts and tasks', async () => {
  const h = makeHarness({ behaviors: scriptedBehaviors({}) })
  try {
    const triage = await h.activities['kernel.rule']({ context: h.context({ facts: { triage: { route: 'proceed' } } }), input: { rule: 'routeTriage' } })
    assert.deepEqual(triage, { ok: true, output: { action: 'proceed' } })

    const assess = await h.activities['kernel.rule']({ context: h.context({ facts: { assess: { verdict: 'revise' } } }), input: { rule: 'routeAssess' } })
    assert.deepEqual(assess, { ok: true, output: { action: 'revise' } })

    const tasks = [{ id: 't1', status: 'completed' }, { id: 't2', status: 'completed' }]
    const complete = await h.activities['kernel.rule']({ context: h.context({ tasks }), input: { rule: 'allTasksCompleted' } })
    assert.deepEqual(complete, { ok: true, output: { action: 'complete' } })

    const incomplete = await h.activities['kernel.rule']({ context: h.context({ tasks: [{ id: 't1', status: 'running' }] }), input: { rule: 'allTasksCompleted' } })
    assert.deepEqual(incomplete, { ok: true, output: { action: 'fail' } })

    const empty = await h.activities['kernel.rule']({ context: h.context({ tasks: [] }), input: { rule: 'allTasksCompleted' } })
    assert.deepEqual(empty, { ok: true, output: { action: 'fail' } })

    // Rules never touch the agent path.
    assert.equal(h.created.length, 0)
  } finally {
    h.cleanup()
  }
})

// ---------- 7. unsupported refs / missing runner ----------

test('unsupported system step refs and a missing runner return typed non-retryable errors', async () => {
  const h = makeHarness()
  try {
    const unknown = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'mystery' } })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.retryable, false)
    assert.match(unknown.error, /unsupported system step ref/)

    const runnerless = createFlowkitActivities({ ctx: null, tasks: {} })
    const missing = await runnerless['kernel.system_step']({ context: h.context(), input: { ref: 'triage' } })
    assert.equal(missing.ok, false)
    assert.equal(missing.retryable, false)
    assert.match(missing.error, /runWorkflowAgent/)
  } finally {
    h.cleanup()
  }
})
