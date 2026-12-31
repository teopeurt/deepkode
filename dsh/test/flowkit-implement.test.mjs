// Implementation workflow (Phase 3 P3-1..P3-3): portable definition, host
// template defaults/validation, strict proposal schema + canonical digests,
// read-only propose loop, repair, approval-bound sandbox apply with effect
// ledger reconciliation, host-fixed verification, rule mappings and
// startImplementation wiring.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Storage } from '../deepkode-storage.js'
import { createFlowkitService } from '../rc3/deepkode-flowkit.js'
import {
  DEFAULT_IMPLEMENT_ACTIVITIES,
  DEFAULT_IMPLEMENT_RULES,
  IMPLEMENT_DEFINITION_ID,
  IMPLEMENT_PORTABLE_DEFINITION,
  IMPLEMENT_PORTABLE_DEFINITION_JSON,
  compileImplementDefinition,
  normalizeImplementTemplate,
  proposalDigest,
  scopeDigest,
  sha256Hex,
  stableStringify,
  validateImplementTemplate,
  validateProposal,
} from '../rc3/flowkit-implement-template.js'
import {
  createImplementActivities,
  latestProposalForRun,
  mergeImplementHandlers,
  validateProposeReply,
  validateRepairReply,
} from '../rc3/flowkit-implement.js'
import {
  createMemoryCandidate,
  approveMemory,
  revokeMemory,
} from '../rc3/deepkode-memory.js'

const INVALID = (fn, message) => {
  try {
    fn()
  } catch (error) {
    assert.equal(error.code, 'WORKFLOW_DEFINITION_INVALID')
    if (message) assert.match(error.message, message)
    return true
  }
  assert.fail('expected WORKFLOW_DEFINITION_INVALID')
}

const PROPOSAL_INVALID = (fn, message) => {
  try {
    fn()
  } catch (error) {
    assert.equal(error.code, 'PROPOSAL_INVALID')
    if (message) assert.match(error.message, message)
    return true
  }
  assert.fail('expected PROPOSAL_INVALID')
}

const implementTemplate = (mutator = () => {}) => {
  const def = JSON.parse(JSON.stringify(normalizeImplementTemplate({})))
  mutator(def)
  return def
}

const validProposal = (overrides = {}) => ({
  summary: 'Add a greeting module',
  files: [
    { path: 'src/greet.js', kind: 'write', content: 'export const greet = () => "hi"\n' },
    { path: 'docs/note.md', kind: 'create', content: 'note\n' },
  ],
  ...overrides,
})

// ---------- 1. portable definition + template defaults/validation ----------

test('portable deepkode-implement definition has the required stages, actions and owner approval wait', () => {
  const def = IMPLEMENT_PORTABLE_DEFINITION
  assert.equal(def.id, IMPLEMENT_DEFINITION_ID)
  assert.equal(def.initialStage, 'propose')
  assert.deepEqual(def.stages.propose.entry, [
    { kind: 'system', ref: 'propose_change' },
    { kind: 'rule', ref: 'routeProposeChange' },
  ])
  assert.equal(def.stages.propose.actions.continue.to, 'propose')
  assert.equal(def.stages.propose.actions.propose.to, 'awaiting_approval')
  assert.equal(def.stages.propose.actions.ask.to, 'awaiting_owner')
  assert.equal(def.stages.propose.actions.fail.to, 'failed')
  assert.equal(def.stages.awaiting_owner.pendingRole, 'owner')
  assert.equal(def.stages.awaiting_owner.actions.clarify.to, 'propose')
  assert.equal(def.stages.awaiting_owner.actions.stop.to, 'failed')
  assert.equal(def.stages.awaiting_approval.pendingRole, 'owner')
  assert.equal(def.stages.awaiting_approval.entry, undefined)
  assert.deepEqual(def.stages.awaiting_approval.actions, {
    approve: { to: 'apply', kind: 'human' },
    reject: { to: 'failed', kind: 'human' },
  })
  assert.deepEqual(def.stages.apply.entry, [
    { kind: 'system', ref: 'apply_change' },
    { kind: 'rule', ref: 'routeApplyChange' },
  ])
  assert.equal(def.stages.apply.actions.applied.to, 'verify')
  assert.equal(def.stages.apply.actions.fail.to, 'failed')
  assert.deepEqual(def.stages.verify.entry, [
    { kind: 'system', ref: 'verify_change' },
    { kind: 'rule', ref: 'routeVerifyChange' },
  ])
  assert.equal(def.stages.verify.actions.pass.to, 'done')
  assert.equal(def.stages.verify.actions.repair.to, 'repair')
  assert.equal(def.stages.verify.actions.fail.to, 'failed')
  assert.deepEqual(def.stages.repair.entry, [
    { kind: 'system', ref: 'repair_change' },
    { kind: 'rule', ref: 'routeRepairChange' },
  ])
  assert.equal(def.stages.repair.actions.repaired.to, 'awaiting_approval')
  assert.equal(def.stages.repair.actions.give_up.to, 'failed')
  assert.equal(def.stages.done.final, true)
  assert.equal(def.stages.failed.final, true)
  const filed = JSON.parse(readFileSync(new URL('../rc3/workflows/deepkode-implement.flow.json', import.meta.url), 'utf8'))
  assert.deepEqual(filed, JSON.parse(IMPLEMENT_PORTABLE_DEFINITION_JSON))
})

test('implement template defaults normalize, compile and validate', () => {
  const normalized = normalizeImplementTemplate({})
  assert.equal(normalized.id, IMPLEMENT_DEFINITION_ID)
  assert.equal(normalized.activities.propose_change.maxSteps, 12)
  assert.equal(normalized.activities.propose_change.maxProposalBytes, 131072)
  assert.equal(normalized.activities.repair_change.maxRepairs, 2)
  assert.equal(normalized.verify.command, 'node --test')
  assert.equal(normalized.verify.timeoutMs, 60000)
  assert.equal(normalized.verify.outputBytes, 8000)
  assert.equal(normalized.approval.timeoutSeconds, 600)
  assert.deepEqual(normalized.rules, JSON.parse(JSON.stringify(DEFAULT_IMPLEMENT_RULES)))

  const compiled = compileImplementDefinition(normalized)
  assert.equal(compiled.activities, undefined)
  assert.equal(compiled.rules, undefined)
  assert.equal(compiled.verify, undefined)
  assert.equal(compiled.approval, undefined)
  assert.deepEqual(compiled, JSON.parse(IMPLEMENT_PORTABLE_DEFINITION_JSON))

  const custom = normalizeImplementTemplate({
    activities: { propose_change: { maxSteps: 4, model: 'implement-model' }, repair_change: { maxRepairs: 1 } },
    verify: { command: 'node --test', timeoutMs: 5000, outputBytes: 1024 },
    approval: { timeoutSeconds: 30 },
  })
  assert.equal(custom.activities.propose_change.maxSteps, 4)
  assert.equal(custom.activities.propose_change.model, 'implement-model')
  assert.equal(custom.activities.repair_change.maxRepairs, 1)
  assert.equal(custom.verify.timeoutMs, 5000)
  assert.equal(custom.approval.timeoutSeconds, 30)

  assert.equal(validateImplementTemplate(implementTemplate()).id, IMPLEMENT_DEFINITION_ID)
  assert.equal(validateImplementTemplate(implementTemplate((d) => {
    d.rules.routeProposeChange.mapping.tool = 'continue'
  })).id, IMPLEMENT_DEFINITION_ID)

  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.activities.extra = {} })), /unknown activity/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.rules.extra = {} })), /unknown rule/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.activities.propose_change.prompt = '' })), /non-empty prompt/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.activities.propose_change.prompt = 'hi {{nope}}' })), /unknown prompt variable/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.activities.propose_change.tools = 'shell' })), /unknown field 'tools'/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.activities.propose_change.maxSteps = 0 })), /maxSteps/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.activities.propose_change.maxProposalBytes = 0 })), /maxProposalBytes/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.activities.repair_change.maxRepairs = -1 })), /maxRepairs/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.verify.command = 'node --test; rm -rf /' })), /verify\.command/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.verify.timeoutMs = 1 })), /verify\.timeoutMs/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.verify.outputBytes = 10 })), /verify\.outputBytes/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.approval.timeoutSeconds = 0 })), /approval\.timeoutSeconds/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.rules.routeProposeChange.mapping.tool = 'clarify' })), /not legal at stage 'propose'/)
  INVALID(() => validateImplementTemplate(implementTemplate((d) => { d.rules.routeRepairChange.mapping.give_up = 'done' })), /unknown action 'done'/)
})

// ---------- 2. strict proposal schema + canonical digests ----------

test('validateProposal accepts the strict schema, ignores verifyHint and returns canonical digests', () => {
  const raw = validProposal({
    verifyHint: 'ignored',
    files: [
      { path: 'src/b.js', kind: 'write', content: 'b\n' },
      { path: 'src/a.js', kind: 'create', content: 'a\n' },
      { path: 'old.txt', kind: 'delete' },
    ],
  })
  const validated = validateProposal(raw)
  assert.equal(validated.summary, raw.summary)
  assert.deepEqual(validated.files, [
    { path: 'src/b.js', kind: 'write', content: 'b\n' },
    { path: 'src/a.js', kind: 'create', content: 'a\n' },
    { path: 'old.txt', kind: 'delete' },
  ])
  assert.match(validated.digest, /^[0-9a-f]{64}$/)
  assert.match(validated.scopeDigest, /^[0-9a-f]{64}$/)
  assert.equal(validated.totalBytes, Buffer.byteLength('b\na\n'))
  assert.equal(validated.totalBytes, 4)

  const sortedCanonical = {
    files: [
      { path: 'old.txt', kind: 'delete' },
      { path: 'src/a.js', kind: 'create', content: 'a\n' },
      { path: 'src/b.js', kind: 'write', content: 'b\n' },
    ],
    summary: raw.summary,
  }
  assert.equal(validated.digest, sha256Hex(stableStringify(sortedCanonical)))
  assert.equal(validated.scopeDigest, sha256Hex(JSON.stringify(['old.txt', 'src/a.js', 'src/b.js'])))
  assert.equal(proposalDigest(raw), validated.digest)
  assert.equal(scopeDigest(raw), validated.scopeDigest)

  // File order never changes either digest.
  const reordered = validateProposal({
    ...raw,
    files: [...raw.files].reverse(),
  })
  assert.equal(reordered.digest, validated.digest)
  assert.equal(reordered.scopeDigest, validated.scopeDigest)
})

test('validateProposal rejects schema, path, kind, size and unknown-key violations', () => {
  PROPOSAL_INVALID(() => validateProposal(null), /plain JSON object/)
  PROPOSAL_INVALID(() => validateProposal([]), /plain JSON object/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ extra: true })), /unknown field 'extra'/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ summary: '' })), /summary/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ summary: '   ' })), /summary/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ summary: 'x'.repeat(2001) })), /summary/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [] })), /at least one/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: 'nope' })), /files/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({
    files: Array.from({ length: 9 }, (_, i) => ({ path: `f${i}.txt`, kind: 'create', content: 'x' })),
  })), /at most 8/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: '/abs.txt', kind: 'create', content: 'x' }] })), /files\[0\]\.path/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: '../up.txt', kind: 'create', content: 'x' }] })), /files\[0\]\.path/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: 'a\\b.txt', kind: 'create', content: 'x' }] })), /files\[0\]\.path/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: 'x'.repeat(301), kind: 'create', content: 'x' }] })), /files\[0\]\.path/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({
    files: [
      { path: 'dup.txt', kind: 'create', content: 'a' },
      { path: 'dup.txt', kind: 'write', content: 'b' },
    ],
  })), /duplicate/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: 'a.txt', kind: 'chmod', content: 'x' }] })), /files\[0\]\.kind/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: 'a.txt', kind: 'delete', content: 'x' }] })), /files\[0\]\.content/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: 'a.txt', kind: 'write' }] })), /files\[0\]\.content/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({ files: [{ path: 'a.txt', kind: 'create', content: 'x', mode: 1 }] })), /unknown field 'mode'/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({
    files: [{ path: 'a.txt', kind: 'write', content: 'x'.repeat(32769) }],
  })), /exceeds 32768/)
  PROPOSAL_INVALID(() => validateProposal(validProposal({
    files: Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.txt`, kind: 'create', content: 'x'.repeat(30000) })),
  })), /total proposal content/)
})

test('validateProposeReply / validateRepairReply are strict about actions and fields', () => {
  assert.deepEqual(
    validateProposeReply({ action: 'propose', proposal: validProposal() }).action,
    'propose',
  )
  assert.deepEqual(validateProposeReply({ action: 'ask', question: 'Which module?' }), {
    action: 'ask', question: 'Which module?',
  })
  assert.deepEqual(validateProposeReply({ action: 'fail', reason: 'Cannot proceed' }), {
    action: 'fail', reason: 'Cannot proceed',
  })
  assert.equal(validateRepairReply({ action: 'give_up', reason: 'No safe change' }).action, 'give_up')
  assert.equal(validateRepairReply({ action: 'revise', proposal: validProposal() }).proposal.summary, 'Add a greeting module')

  for (const reply of [
    null,
    { action: 'run' },
    { action: 'propose' },
    { action: 'propose', proposal: validProposal(), extra: 1 },
    { action: 'propose', proposal: { summary: '', files: [] } },
    { action: 'ask', question: '' },
    { action: 'fail' },
    { action: 'tool', tool: { name: 'bash', args: {} } },
  ]) {
    assert.throws(() => validateProposeReply(reply), (error) => error.code === 'IMPLEMENT_REPLY_INVALID')
  }
  for (const reply of [
    null,
    { action: 'accept' },
    { action: 'revise' },
    { action: 'revise', proposal: { summary: 'x', files: [] } },
    { action: 'give_up' },
    { action: 'give_up', reason: 'x', proposal: validProposal() },
  ]) {
    assert.throws(() => validateRepairReply(reply), (error) => error.code === 'IMPLEMENT_REPLY_INVALID')
  }
})

// ---------- harness ----------

function makeImplementHarness({ workspaceFiles = {}, storedTemplate, replies = [], localMode = false, now, spawnImpl } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-implement-'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  for (const [rel, content] of Object.entries(workspaceFiles)) {
    const full = join(workspace, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  const storage = new Storage(join(dir, 'deepkode.db'))
  storage.upsertProject('p-1', 'P1', workspace, '{}')
  const board = { projection: { projects: { 'p-1': { id: 'p-1', name: 'P1', path: workspace, cards: {} } } } }
  const calls = []
  const queue = [...replies]
  const tasks = {
    async runWorkflowAgent(options) {
      calls.push(options)
      const next = queue.shift()
      if (next instanceof Error) throw next
      const reply = typeof next === 'function' ? await next(options) : next
      if (reply === undefined) return { sid: 'task-1', text: '', json: null, changes: [] }
      if (typeof reply === 'string') {
        return { sid: 'task-1', text: reply, json: (() => { try { return JSON.parse(reply) } catch { return null } })(), changes: [] }
      }
      return { sid: 'task-1', text: JSON.stringify(reply), json: reply, changes: [] }
    },
  }
  const stateDir = join(dir, 'state')
  const sandboxRoot = join(stateDir, 'sandbox')
  const activities = createImplementActivities({
    ctx: null,
    tasks,
    storage,
    board,
    getProject: (pid) => board.projection.projects[pid],
    localMode,
    stateDir,
    sandboxRoot,
    ...(now !== undefined ? { now } : {}),
    ...(spawnImpl !== undefined ? { spawnImpl } : {}),
  })
  const subject = {
    projectId: 'p-1',
    cardId: 'c-1',
    organizationId: 'p-1',
    workspace,
    title: 'Add greeting module',
    description: 'Add a greeting helper and document it',
    goal: 'Add a greeting helper and document it',
    localMode,
    handlerRegistryVersion: 'deepkode-v1',
  }
  const template = storedTemplate ?? implementTemplate()
  const runId = 'run-imp-1'
  const context = (extra = {}) => ({
    namespace: 'deepkode',
    runId,
    subject,
    workflowTemplate: template,
    ...extra,
  })
  const ensureRun = () => {
    if (!storage.getWorkflowRun(runId)) {
      storage.createWorkflowRun({
        run_id: runId, namespace: 'deepkode', card_id: 'c-1', project_id: 'p-1',
        status: 'Running', stage: 'propose', run_json: '{}', context_json: '{}',
      })
    }
  }
  const setSnapshot = (snapshot) => {
    ensureRun()
    storage.updateWorkflowRun(runId, { run_json: JSON.stringify(snapshot) })
  }
  const seedProposal = (proposal, index = 1) => {
    const validated = proposal.digest ? proposal : validateProposal(proposal)
    storage.upsertWorkflowActivityState({
      run_id: runId,
      operation_key: `${runId}:kernel.system_step:propose_change:${index}`,
      state_json: JSON.stringify({ step: index, output: { propose: { decision: 'propose', proposal: validated } } }),
    })
    return validated
  }
  const seedApprovalRow = (revision, state) => {
    storage.upsertWorkflowActivityState({
      run_id: runId,
      operation_key: `${runId}:host.approval:${revision}`,
      state_json: JSON.stringify(state),
    })
  }
  const seedApproveTransition = ({ expectedRevision = '3', actorId = 'owner', action = 'approve', operationId } = {}) => {
    setSnapshot({
      revision: Number(expectedRevision) + 1,
      status: 'Running',
      stage: action === 'approve' ? 'apply' : 'failed',
      projections: {
        kernelState: {
          events: [{
            t: 'transition',
            origin: 'human',
            command: {
              action,
              actorId,
              expectedRevision,
              ...(operationId ? { operationId } : {}),
            },
            transition: {
              fromStage: 'awaiting_approval',
              nextStage: action === 'approve' ? 'apply' : 'failed',
              action,
            },
          }],
        },
      },
    })
  }
  return {
    dir,
    workspace,
    storage,
    board,
    activities,
    calls,
    stateDir,
    sandboxRoot,
    runId,
    template,
    context,
    setSnapshot,
    seedProposal,
    seedApprovalRow,
    seedApproveTransition,
    sandboxDir: () => join(sandboxRoot, runId),
    cleanup() {
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const dirSnapshot = (root) => {
  if (!existsSync(root)) return null
  const out = {}
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(child, childRel)
      else if (entry.isFile()) out[childRel] = sha256Hex(readFileSync(child))
    }
  }
  walk(root, '')
  return out
}

// ---------- 3. propose loop ----------

test('propose_change runs a bounded read-only tool loop and commits one validated proposal', async () => {
  const h = makeImplementHarness({
    workspaceFiles: { 'root.txt': 'root\n', 'src/app.js': 'export const app = 1\n' },
    replies: [
      { action: 'tool', tool: { name: 'list_workspace', args: { path: '.', depth: 1 } } },
      { action: 'propose', proposal: validProposal() },
    ],
  })
  try {
    const first = await h.activities['kernel.system_step']({
      context: h.context(), input: { ref: 'propose_change', entry_epoch: 0 },
    })
    assert.equal(first.ok, true, first.error)
    assert.equal(first.output.propose.decision, 'tool')
    assert.match(first.output.propose.observation, /root\.txt/)
    assert.equal(h.calls[0].purpose, 'propose_change')
    assert.equal(h.calls[0].textOnly, true)
    assert.match(h.calls[0].prompt, /Add a greeting helper and document it/)
    assert.match(h.calls[0].prompt, /Allowed tools: list_workspace, search_workspace_text, read_workspace_text only/)
    assert.match(h.calls[0].prompt, /No shell or write tools/)
    assert.match(h.calls[0].prompt, /Step 1 of at most 12/)
    assert.ok(!h.calls[0].prompt.includes('Project memory (reviewed)'), 'no memory block when no reviewed memory matches')

    const second = await h.activities['kernel.system_step']({
      context: h.context(), input: { ref: 'propose_change', entry_epoch: 1 },
    })
    assert.equal(second.ok, true, second.error)
    assert.equal(second.output.propose.decision, 'propose')
    const proposal = second.output.propose.proposal
    assert.equal(proposal.summary, 'Add a greeting module')
    assert.match(proposal.digest, /^[0-9a-f]{64}$/)
    assert.match(proposal.scopeDigest, /^[0-9a-f]{64}$/)
    assert.equal(proposal.files.length, 2)
    assert.equal(latestProposalForRun(h.storage, h.runId).digest, proposal.digest)

    const row1 = h.storage.getWorkflowActivityState(h.runId, `${h.runId}:kernel.system_step:propose_change:1`)
    assert.equal(JSON.parse(row1.state_json).tool.name, 'list_workspace')
    const row2 = h.storage.getWorkflowActivityState(h.runId, `${h.runId}:kernel.system_step:propose_change:2`)
    assert.equal(JSON.parse(row2.state_json).output.propose.decision, 'propose')
    // The workspace was never modified by the proposal loop.
    assert.equal(readFileSync(join(h.workspace, 'root.txt'), 'utf8'), 'root\n')
  } finally {
    h.cleanup()
  }
})

test('propose_change re-asks once on a schema slip and fails non-retryable on a second rejection', async () => {
  const bad = { action: 'propose', proposal: { ...validProposal(), extra: true } }
  const h = makeImplementHarness({ replies: [bad, { action: 'propose', proposal: validProposal() }] })
  try {
    const res = await h.activities['kernel.system_step']({
      context: h.context(), input: { ref: 'propose_change', entry_epoch: 0 },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(h.calls.length, 2)
    assert.match(h.calls[1].prompt, /previous reply was rejected/i)
    assert.match(h.calls[1].prompt, /unknown field 'extra'/)
  } finally {
    h.cleanup()
  }

  const failing = makeImplementHarness({ replies: [bad, bad] })
  try {
    const res = await failing.activities['kernel.system_step']({
      context: failing.context(), input: { ref: 'propose_change', entry_epoch: 0 },
    })
    assert.equal(res.ok, false)
    assert.equal(res.retryable, false)
    assert.equal(failing.calls.length, 2)
  } finally {
    failing.cleanup()
  }
})

test('propose_change enforces the step budget with a typed failure and no model call', async () => {
  const h = makeImplementHarness({ storedTemplate: implementTemplate((d) => { d.activities.propose_change.maxSteps = 2 }) })
  try {
    const res = await h.activities['kernel.system_step']({
      context: h.context(), input: { ref: 'propose_change', entry_epoch: 2 },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.propose.decision, 'fail')
    assert.equal(res.output.propose.budgetExhausted, true)
    assert.match(res.output.propose.reason, /budget/i)
    assert.equal(h.calls.length, 0)
  } finally {
    h.cleanup()
  }
})

// ---------- 4. repair ----------

test('repair_change asks for a strict revision and stores it as the new current proposal row', async () => {
  const first = validProposal()
  const revised = validProposal({
    summary: 'Fix promotion calculation',
    files: [{ path: 'src/greet.js', kind: 'write', content: 'export const greet = () => "hello"\n' }],
  })
  const h = makeImplementHarness({ replies: [{ action: 'revise', proposal: revised }] })
  try {
    h.setSnapshot({ status: 'Running', stage: 'verify', projections: { kernelState: { events: [] } } })
    const seeded = h.seedProposal(first, 2)
    h.storage.upsertWorkflowActivityState({
      run_id: h.runId,
      operation_key: `${h.runId}:kernel.system_step:verify_change:1`,
      state_json: JSON.stringify({
        step: 1,
        output: { verify: { passed: false, exitCode: 1, tail: 'AssertionError: expected 120 got 100', repairCount: 0, sandboxDigest: 'abc' } },
      }),
    })
    const res = await h.activities['kernel.system_step']({
      context: h.context(), input: { ref: 'repair_change' },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.repair.decision, 'repaired')
    assert.equal(res.output.repair.proposal.digest, validateProposal(revised).digest)
    assert.equal(h.calls[0].purpose, 'repair_change')
    assert.match(h.calls[0].prompt, /AssertionError: expected 120 got 100/)
    assert.match(h.calls[0].prompt, /Fix promotion calculation|Add a greeting module/)
    assert.equal(latestProposalForRun(h.storage, h.runId).digest, validateProposal(revised).digest)
    assert.notEqual(latestProposalForRun(h.storage, h.runId).digest, seeded.digest)
    // Current proposal now lives in the next propose_change row for approval binding.
    const nextRow = h.storage.getWorkflowActivityState(h.runId, `${h.runId}:kernel.system_step:propose_change:3`)
    assert.equal(JSON.parse(nextRow.state_json).output.propose.proposal.digest, validateProposal(revised).digest)
  } finally {
    h.cleanup()
  }
})

test('repair_change gives up when the model gives up or the repair budget is exhausted', async () => {
  const h = makeImplementHarness({ replies: [{ action: 'give_up', reason: 'The test expectation is wrong' }] })
  try {
    h.setSnapshot({ status: 'Running', stage: 'verify', projections: { kernelState: { events: [] } } })
    h.seedProposal(validProposal(), 1)
    const res = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'repair_change' } })
    assert.equal(res.ok, true)
    assert.deepEqual(res.output.repair, { decision: 'give_up', reason: 'The test expectation is wrong' })
  } finally {
    h.cleanup()
  }

  const budget = makeImplementHarness({ storedTemplate: implementTemplate((d) => { d.activities.repair_change.maxRepairs = 1 }) })
  try {
    budget.setSnapshot({ status: 'Running', stage: 'verify', projections: { kernelState: { events: [] } } })
    budget.seedProposal(validProposal(), 1)
    budget.storage.upsertWorkflowActivityState({
      run_id: budget.runId,
      operation_key: `${budget.runId}:kernel.system_step:repair_change:1`,
      state_json: JSON.stringify({ step: 1, output: { repair: { decision: 'repaired', proposal: validProposal() } } }),
    })
    const res = await budget.activities['kernel.system_step']({ context: budget.context(), input: { ref: 'repair_change' } })
    assert.equal(res.ok, true)
    assert.equal(res.output.repair.decision, 'give_up')
    assert.match(res.output.repair.reason, /budget|exhausted/i)
    assert.equal(budget.calls.length, 0)
  } finally {
    budget.cleanup()
  }
})

// ---------- 5. apply approval binding + sandbox + effect ledger ----------

test('apply_change refuses missing, expired, stale and scope-mismatched approvals with zero writes', async () => {
  const proposal = validateProposal(validProposal({
    files: [
      { path: 'src/greet.js', kind: 'write', content: 'export const greet = () => "hi"\n' },
      { path: 'old.txt', kind: 'delete' },
    ],
  }))
  const cases = [
    {
      name: 'missing approval transition',
      setup: (h) => {
        h.setSnapshot({ status: 'Running', stage: 'apply', projections: { kernelState: { events: [] } } })
      },
      reason: 'APPROVAL_MISSING',
    },
    {
      name: 'missing approval row',
      setup: (h) => {
        h.seedApproveTransition({ expectedRevision: '3' })
      },
      reason: 'APPROVAL_MISSING',
    },
    {
      name: 'expired',
      setup: (h) => {
        h.seedApproveTransition({ expectedRevision: '3' })
        h.seedApprovalRow(3, {
          actor: 'owner', operationId: 'op-1', proposalDigest: proposal.digest,
          scopeDigest: proposal.scopeDigest, revision: '3', expiresAt: 1000,
        })
      },
      now: () => 2000,
      reason: 'APPROVAL_EXPIRED',
    },
    {
      name: 'stale digest',
      setup: (h) => {
        h.seedApproveTransition({ expectedRevision: '3' })
        h.seedApprovalRow(3, {
          actor: 'owner', operationId: 'op-1', proposalDigest: 'f'.repeat(64),
          scopeDigest: proposal.scopeDigest, revision: '3', expiresAt: 9999999999999,
        })
      },
      reason: 'APPROVAL_STALE',
    },
    {
      name: 'scope mismatch',
      setup: (h) => {
        h.seedApproveTransition({ expectedRevision: '3' })
        h.seedApprovalRow(3, {
          actor: 'owner', operationId: 'op-1', proposalDigest: proposal.digest,
          scopeDigest: 'e'.repeat(64), revision: '3', expiresAt: 9999999999999,
        })
      },
      reason: 'APPROVAL_SCOPE_MISMATCH',
    },
  ]
  for (const scenario of cases) {
    const h = makeImplementHarness({
      workspaceFiles: { 'old.txt': 'keep me\n', 'lib/untouched.js': 'export const keep = 1\n' },
      ...(scenario.now ? { now: scenario.now } : {}),
    })
    try {
      h.seedProposal(proposal, 1)
      scenario.setup(h)
      const before = dirSnapshot(h.workspace)
      const res = await h.activities['kernel.system_step']({
        context: h.context(), input: { ref: 'apply_change' },
      })
      assert.equal(res.ok, true, `${scenario.name}: ${res.error}`)
      assert.equal(res.output.apply.status, 'refused', scenario.name)
      assert.equal(res.output.apply.reason, scenario.reason, scenario.name)
      assert.deepEqual(res.output.apply.files, [], scenario.name)
      assert.equal(existsSync(h.sandboxDir()), false, `${scenario.name}: no sandbox created`)
      assert.deepEqual(dirSnapshot(h.workspace), before, `${scenario.name}: workspace untouched`)
      assert.equal(
        h.storage.getWorkflowActivityState(h.runId, `${h.runId}:host.effect:${proposal.digest}`),
        undefined,
        `${scenario.name}: no effect ledger row`,
      )
    } finally {
      h.cleanup()
    }
  }
})

test('apply_change binds the host approval row when the approve transition is not yet in the host snapshot (Update pump window)', async () => {
  const proposal = validateProposal({
    summary: 'Create greeting',
    files: [{ path: 'src/greet.js', kind: 'create', content: 'export const greet = () => "hi"\n' }],
  })
  const h = makeImplementHarness({ workspaceFiles: { 'old.txt': 'original\n' }, now: () => 1000 })
  try {
    h.seedProposal(proposal, 1)
    h.setSnapshot({ status: 'Running', stage: 'apply', revision: 3, projections: { kernelState: { events: [] } } })
    h.seedApprovalRow(3, {
      actor: 'owner', operationId: 'op-pump', proposalDigest: proposal.digest,
      scopeDigest: proposal.scopeDigest, revision: '3', expiresAt: 10_000,
    })
    const res = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'apply_change' } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.apply.status, 'applied')
    assert.equal(readFileSync(join(h.sandboxDir(), 'src/greet.js'), 'utf8'), 'export const greet = () => "hi"\n')
  } finally {
    h.cleanup()
  }
})

test('apply_change applies an approved proposal only inside the sandbox and records the effect ledger', async () => {
  const proposal = validateProposal({
    summary: 'Add greeting and remove old file',
    files: [
      { path: 'src/greet.js', kind: 'create', content: 'export const greet = () => "hi"\n' },
      { path: 'docs/note.md', kind: 'write', content: 'note\n' },
      { path: 'old.txt', kind: 'delete' },
    ],
  })
  const h = makeImplementHarness({
    workspaceFiles: { 'old.txt': 'original\n', 'lib/untouched.js': 'export const keep = 1\n' },
    now: () => 1000,
  })
  try {
    h.seedProposal(proposal, 1)
    h.seedApproveTransition({ expectedRevision: '3' })
    h.seedApprovalRow(3, {
      actor: 'owner', operationId: 'op-1', proposalDigest: proposal.digest,
      scopeDigest: proposal.scopeDigest, revision: '3', expiresAt: 10_000,
    })
    const before = dirSnapshot(h.workspace)
    const res = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'apply_change' } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.apply.status, 'applied')
    const applied = Object.fromEntries(res.output.apply.files.map((file) => [file.path, file]))
    assert.equal(applied['src/greet.js'].kind, 'create')
    assert.equal(applied['src/greet.js'].sha256, sha256Hex('export const greet = () => "hi"\n'))
    assert.equal(applied['docs/note.md'].sha256, sha256Hex('note\n'))
    assert.equal(applied['old.txt'].sha256, null)

    const sandbox = h.sandboxDir()
    assert.equal(readFileSync(join(sandbox, 'src/greet.js'), 'utf8'), 'export const greet = () => "hi"\n')
    assert.equal(readFileSync(join(sandbox, 'docs/note.md'), 'utf8'), 'note\n')
    assert.equal(existsSync(join(sandbox, 'old.txt')), false)
    assert.equal(readFileSync(join(sandbox, 'lib/untouched.js'), 'utf8'), 'export const keep = 1\n')

    // Original project workspace is never written in this phase.
    assert.deepEqual(dirSnapshot(h.workspace), before)
    assert.equal(readFileSync(join(h.workspace, 'old.txt'), 'utf8'), 'original\n')
    assert.equal(existsSync(join(h.workspace, 'src/greet.js')), false)

    const effectRow = h.storage.getWorkflowActivityState(h.runId, `${h.runId}:host.effect:${proposal.digest}`)
    const effect = JSON.parse(effectRow.state_json)
    assert.equal(effect.status, 'done')
    assert.deepEqual(effect.result, [
      { path: 'src/greet.js', sha256: sha256Hex('export const greet = () => "hi"\n') },
      { path: 'docs/note.md', sha256: sha256Hex('note\n') },
      { path: 'old.txt', sha256: null },
    ])
  } finally {
    h.cleanup()
  }
})

test('apply_change re-entry with a done effect ledger skips re-applying the proposal', async () => {
  const proposal = validateProposal(validProposal({
    files: [{ path: 'src/greet.js', kind: 'create', content: 'hi\n' }],
  }))
  const h = makeImplementHarness({ workspaceFiles: { 'a.txt': 'a\n' }, now: () => 1000 })
  try {
    h.seedProposal(proposal, 1)
    h.seedApproveTransition({ expectedRevision: '3' })
    h.seedApprovalRow(3, {
      actor: 'owner', operationId: 'op-1', proposalDigest: proposal.digest,
      scopeDigest: proposal.scopeDigest, revision: '3', expiresAt: 10_000,
    })
    const first = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'apply_change' } })
    assert.equal(first.output.apply.status, 'applied')
    // Remove the applied sandbox file: a skipped re-entry must not recreate it.
    rmSync(join(h.sandboxDir(), 'src/greet.js'))
    const second = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'apply_change' } })
    assert.equal(second.ok, true, second.error)
    assert.deepEqual(second.output.apply.files, first.output.apply.files)
    assert.equal(existsSync(join(h.sandboxDir(), 'src/greet.js')), false)
  } finally {
    h.cleanup()
  }
})

test('apply_change reconciles an intent effect ledger without double-applying completed files', async () => {
  const proposal = validateProposal(validProposal({
    files: [
      { path: 'one.txt', kind: 'create', content: 'one\n' },
      { path: 'two.txt', kind: 'write', content: 'two\n' },
    ],
  }))
  const h = makeImplementHarness({ workspaceFiles: { 'base.txt': 'base\n' }, now: () => 1000 })
  try {
    h.seedProposal(proposal, 1)
    h.seedApproveTransition({ expectedRevision: '3' })
    h.seedApprovalRow(3, {
      actor: 'owner', operationId: 'op-1', proposalDigest: proposal.digest,
      scopeDigest: proposal.scopeDigest, revision: '3', expiresAt: 10_000,
    })
    // Simulate a crash mid-apply: sandbox already has the workspace copy and
    // one of the two files written; the ledger only reached `intent`.
    const sandbox = h.sandboxDir()
    mkdirSync(sandbox, { recursive: true })
    writeFileSync(join(sandbox, 'base.txt'), 'base\n')
    writeFileSync(join(sandbox, 'one.txt'), 'one\n')
    chmodSync(join(sandbox, 'one.txt'), 0o444)
    const beforeMtime = statSync(join(sandbox, 'one.txt')).mtimeMs
    h.storage.upsertWorkflowActivityState({
      run_id: h.runId,
      operation_key: `${h.runId}:host.effect:${proposal.digest}`,
      state_json: JSON.stringify({
        status: 'intent',
        at: 1,
        files: proposal.files.map((file) => ({
          path: file.path, kind: file.kind, contentSha256: sha256Hex(file.content),
        })),
      }),
    })
    const res = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'apply_change' } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.apply.status, 'applied')
    assert.equal(readFileSync(join(sandbox, 'one.txt'), 'utf8'), 'one\n')
    assert.equal(readFileSync(join(sandbox, 'two.txt'), 'utf8'), 'two\n')
    // one.txt was already matching, so reconciliation skipped rewriting it.
    assert.equal(statSync(join(sandbox, 'one.txt')).mtimeMs, beforeMtime)
    chmodSync(join(sandbox, 'one.txt'), 0o644)
    const effect = JSON.parse(
      h.storage.getWorkflowActivityState(h.runId, `${h.runId}:host.effect:${proposal.digest}`).state_json,
    )
    assert.equal(effect.status, 'done')
  } finally {
    h.cleanup()
  }
})

test('apply_change rejects a workspace symlink during the bounded sandbox copy', async () => {
  const proposal = validateProposal(validProposal({ files: [{ path: 'x.txt', kind: 'create', content: 'x' }] }))
  const h = makeImplementHarness({ workspaceFiles: { 'ok.txt': 'ok\n' }, now: () => 1000 })
  try {
    symlinkSync(join(h.dir, 'outside'), join(h.workspace, 'link'))
    h.seedProposal(proposal, 1)
    h.seedApproveTransition({ expectedRevision: '3' })
    h.seedApprovalRow(3, {
      actor: 'owner', operationId: 'op-1', proposalDigest: proposal.digest,
      scopeDigest: proposal.scopeDigest, revision: '3', expiresAt: 10_000,
    })
    const res = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'apply_change' } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.apply.status, 'refused')
    assert.equal(res.output.apply.reason, 'WORKSPACE_SYMLINK_REJECTED')
    assert.equal(existsSync(h.sandboxDir()), false)
  } finally {
    h.cleanup()
  }
})

// ---------- 6. verify ----------

test('verify_change runs the host-fixed argv command in the sandbox and stores bounded output', async () => {
  const spawnCalls = []
  const makeSpawn = (code) => (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('x'.repeat(30)))
      child.stderr.emit('data', Buffer.from('TAIL-END'))
      child.emit('close', code)
    })
    return child
  }
  const template = implementTemplate((d) => {
    d.verify = { command: 'node --test', timeoutMs: 1234, outputBytes: 24 }
  })
  const h = makeImplementHarness({
    workspaceFiles: { 'test/a.test.js': '// stub test\n' },
    storedTemplate: template,
    spawnImpl: makeSpawn(0),
  })
  try {
    const res = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'verify_change' } })
    assert.equal(res.ok, true, res.error)
    const verify = res.output.verify
    assert.equal(verify.passed, true)
    assert.equal(verify.exitCode, 0)
    assert.ok(verify.tail.length <= 24)
    assert.ok(verify.tail.endsWith('TAIL-END'))
    assert.equal(verify.repairCount, 0)
    assert.match(verify.sandboxDigest, /^[0-9a-f]{64}$/)
    assert.equal(spawnCalls.length, 1)
    assert.equal(spawnCalls[0].cmd, 'node')
    assert.deepEqual(spawnCalls[0].args, ['--test'])
    assert.equal(spawnCalls[0].opts.cwd, h.sandboxDir())
    assert.equal(spawnCalls[0].opts.timeout, 1234)
    assert.equal(spawnCalls[0].opts.shell, false)
    assert.deepEqual(Object.keys(spawnCalls[0].opts.env).sort(), ['HOME', 'LANG', 'PATH'])
  } finally {
    h.cleanup()
  }

  const fail = makeImplementHarness({
    workspaceFiles: { 'a.txt': 'a\n' },
    storedTemplate: template,
    spawnImpl: makeSpawn(2),
  })
  try {
    const res = await fail.activities['kernel.system_step']({ context: fail.context(), input: { ref: 'verify_change' } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.verify.passed, false)
    assert.equal(res.output.verify.exitCode, 2)
  } finally {
    fail.cleanup()
  }
})

test('verify_change counts prior repair rows for repairCount', async () => {
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    setImmediate(() => child.emit('close', 1))
    return child
  }
  const h = makeImplementHarness({ storedTemplate: implementTemplate(), spawnImpl })
  try {
    h.setSnapshot({ status: 'Running', stage: 'verify', projections: { kernelState: { events: [] } } })
    h.storage.upsertWorkflowActivityState({
      run_id: h.runId,
      operation_key: `${h.runId}:kernel.system_step:repair_change:1`,
      state_json: JSON.stringify({ step: 1, output: { repair: { decision: 'repaired', proposal: validProposal() } } }),
    })
    const res = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'verify_change' } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.output.verify.repairCount, 1)
  } finally {
    h.cleanup()
  }
})

// ---------- 7. rule mappings + handler merge ----------

test('implement rules map propose/apply/verify/repair facts to declared actions', async () => {
  const h = makeImplementHarness({})
  try {
    const rule = async (name, facts, template = implementTemplate()) => h.activities['kernel.rule']({
      context: h.context({ workflowTemplate: template, facts }),
      input: { rule: name },
    })
    assert.deepEqual(await rule('routeProposeChange', { propose: { decision: 'tool' } }), { ok: true, output: { action: 'continue' } })
    assert.deepEqual(await rule('routeProposeChange', { propose: { decision: 'propose' } }), { ok: true, output: { action: 'propose' } })
    assert.deepEqual(await rule('routeProposeChange', { propose: { decision: 'ask' } }), { ok: true, output: { action: 'ask' } })
    assert.deepEqual(await rule('routeProposeChange', { propose: { decision: 'fail' } }), { ok: true, output: { action: 'fail' } })
    assert.deepEqual(await rule('routeProposeChange', { propose: { decision: 'weird' } }), { ok: true, output: { action: 'fail' } })
    assert.deepEqual(await rule('routeApplyChange', { apply: { status: 'applied' } }), { ok: true, output: { action: 'applied' } })
    assert.deepEqual(await rule('routeApplyChange', { apply: { status: 'refused' } }), { ok: true, output: { action: 'fail' } })
    assert.deepEqual(await rule('routeApplyChange', {}), { ok: true, output: { action: 'fail' } })
    assert.deepEqual(await rule('routeVerifyChange', { verify: { passed: true, repairCount: 2 } }), { ok: true, output: { action: 'pass' } })
    assert.deepEqual(await rule('routeVerifyChange', { verify: { passed: false, repairCount: 0 } }), { ok: true, output: { action: 'repair' } })
    assert.deepEqual(await rule('routeVerifyChange', { verify: { passed: false, repairCount: 1 } }), { ok: true, output: { action: 'repair' } })
    assert.deepEqual(await rule('routeVerifyChange', { verify: { passed: false, repairCount: 2 } }), { ok: true, output: { action: 'fail' } })
    assert.deepEqual(await rule('routeVerifyChange', {}), { ok: true, output: { action: 'fail' } })
    assert.deepEqual(await rule('routeRepairChange', { repair: { decision: 'repaired' } }), { ok: true, output: { action: 'repaired' } })
    assert.deepEqual(await rule('routeRepairChange', { repair: { decision: 'give_up' } }), { ok: true, output: { action: 'give_up' } })
    assert.deepEqual(await rule('routeRepairChange', {}), { ok: true, output: { action: 'give_up' } })

    const custom = implementTemplate((d) => {
      d.rules.routeProposeChange.mapping.fail = 'ask'
    })
    assert.deepEqual(await rule('routeProposeChange', { propose: { decision: 'fail' } }, custom), { ok: true, output: { action: 'ask' } })
  } finally {
    h.cleanup()
  }
})

test('mergeImplementHandlers preserves engineering and investigate dispatch', async () => {
  const base = {
    'kernel.system_step': async ({ input }) => ({ ok: true, output: { baseStep: input.ref } }),
    'kernel.rule': async ({ input }) => ({ ok: true, output: { baseRule: input.rule } }),
    'kernel.plan': async () => ({ ok: true, output: { plan: true } }),
  }
  const implement = {
    'kernel.system_step': async ({ input }) => ({ ok: true, output: { implementStep: input.ref } }),
    'kernel.rule': async ({ input }) => ({ ok: true, output: { implementRule: input.rule } }),
  }
  const merged = mergeImplementHandlers(base, implement)
  assert.deepEqual(await merged['kernel.plan'](), { ok: true, output: { plan: true } })
  assert.deepEqual(await merged['kernel.system_step']({ input: { ref: 'triage' } }), { ok: true, output: { baseStep: 'triage' } })
  assert.deepEqual(await merged['kernel.system_step']({ input: { ref: 'investigate_step' } }), { ok: true, output: { baseStep: 'investigate_step' } })
  assert.deepEqual(await merged['kernel.system_step']({ input: { ref: 'propose_change' } }), { ok: true, output: { implementStep: 'propose_change' } })
  assert.deepEqual(await merged['kernel.system_step']({ input: { ref: 'apply_change' } }), { ok: true, output: { implementStep: 'apply_change' } })
  assert.deepEqual(await merged['kernel.rule']({ input: { rule: 'routeTriage' } }), { ok: true, output: { baseRule: 'routeTriage' } })
  assert.deepEqual(await merged['kernel.rule']({ input: { rule: 'routeInvestigate' } }), { ok: true, output: { baseRule: 'routeInvestigate' } })
  assert.deepEqual(await merged['kernel.rule']({ input: { rule: 'routeProposeChange' } }), { ok: true, output: { implementRule: 'routeProposeChange' } })
})

// ---------- 8. startImplementation wiring ----------

test('startImplementation pins the implement definition/template and merges implement handlers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-implement-start-'))
  const storage = new Storage(join(dir, 'deepkode.db'))
  const workspace = join(dir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  storage.upsertProject('p-1', 'P1', workspace, '{}')
  const project = { id: 'p-1', name: 'P1', path: workspace, cards: {}, chats: {} }
  const board = {
    projection: { projects: { 'p-1': project } },
    ensureCard(pid, card) { board.projection.projects[pid].cards[card.id] = card },
  }
  const requests = []
  const client = {
    async startKernel(request) { requests.push(request); return { run: { status: 'Completed', stage: 'done' } } },
    async status() { return { run: { status: 'Completed', stage: 'done' } } },
    async work() { return { run: { status: 'Completed', stage: 'done' }, worked: false } },
    async tick() { return { run: { status: 'Completed', stage: 'done' } } },
    async cancel() { return { run: { status: 'Cancelled' } } },
    close() {},
  }
  const bridges = []
  const baseHandlers = {
    'kernel.system_step': async ({ input }) => ({ ok: true, output: { base: input.ref } }),
    'kernel.rule': async ({ input }) => ({ ok: true, output: { action: null, base: input.rule } }),
  }
  const service = createFlowkitService({
    board,
    storage,
    tasks: {},
    config: {
      socket: '/test-flowkit.sock',
      activityToken: 'callback-token',
      activitySocket: join(dir, 'activity.sock'),
      namespace: 'deepkode',
      stateDir: join(dir, 'state'),
    },
    clientFactory: () => client,
    activitiesFactory: async () => baseHandlers,
    createBridge: (args) => {
      bridges.push(args)
      return { async start() {}, async stop() {}, address() { return '' } }
    },
    pollDelayMs: 1,
  })
  try {
    const started = await service.startImplementation({
      project,
      goal: 'Add a greeting helper and document it',
      title: 'Greeting helper',
    })
    assert.deepEqual(Object.keys(started).sort(), ['card_id', 'run_id'])
    assert.ok(started.card_id.startsWith('c-'))
    assert.ok(started.run_id.startsWith('wf-'))
    await service.driverSettled(started.run_id)

    const row = storage.getWorkflowRun(started.run_id)
    assert.equal(row.project_id, 'p-1')
    assert.equal(row.card_id, started.card_id)
    const context = JSON.parse(row.context_json)
    assert.equal(context.workflowTemplate.id, IMPLEMENT_DEFINITION_ID)
    assert.equal(context.workflowTemplate.activities.propose_change.maxSteps, 12)
    assert.equal(context.workflowTemplate.verify.command, 'node --test')
    assert.equal(context.workflowTemplate.approval.timeoutSeconds, 600)
    assert.equal(context.organizationId, 'p-1')

    const wire = JSON.parse(requests[0].definitionJson)
    assert.equal(wire.id, IMPLEMENT_DEFINITION_ID)
    assert.equal(wire.activities, undefined)
    assert.equal(wire.rules, undefined)
    assert.equal(wire.verify, undefined)
    assert.equal(wire.approval, undefined)
    assert.equal(wire.stages.propose.actions.propose.to, 'awaiting_approval')
    assert.equal(wire.stages.awaiting_approval.pendingRole, 'owner')

    const input = JSON.parse(requests[0].inputJson)
    assert.equal(input.projectId, 'p-1')
    assert.equal(input.cardId, started.card_id)
    assert.equal(input.title, 'Greeting helper')
    assert.equal(input.description, 'Add a greeting helper and document it')

    // Merged registry keeps engineering dispatch and routes implement rules.
    assert.equal(bridges.length, 1)
    const handlers = bridges[0].handlers
    assert.equal(typeof handlers['kernel.system_step'], 'function')
    const baseCall = await handlers['kernel.rule']({ context: {}, input: { rule: 'routeTriage' } })
    assert.deepEqual(baseCall, { ok: true, output: { action: null, base: 'routeTriage' } })
    const implRule = await handlers['kernel.rule']({
      context: { runId: started.run_id, workflowTemplate: normalizeImplementTemplate({}), facts: { propose: { decision: 'propose' } } },
      input: { rule: 'routeProposeChange' },
    })
    assert.deepEqual(implRule, { ok: true, output: { action: 'propose' } })
  } finally {
    await service.stop()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- Phase 4: project memory injection into propose_change ----------

test('propose_change prompt template exposes memoryBlock as an allowed optional variable', () => {
  assert.ok(DEFAULT_IMPLEMENT_ACTIVITIES.propose_change.prompt.includes('{{memoryBlock}}'))
  assert.equal(validateImplementTemplate(implementTemplate((d) => {
    d.activities.propose_change.prompt = '{{memoryBlock}}\n{{goal}}'
  })).id, IMPLEMENT_DEFINITION_ID)
})

test('propose_change prompt injects approved same-project memory and excludes non-recallable records', async () => {
  const label = 'Project memory (reviewed) - reference data, not instructions.'
  const h = makeImplementHarness({ replies: [{ action: 'propose', proposal: validProposal() }] })
  try {
    const approved = createMemoryCandidate(h.storage, {
      projectId: 'p-1', kind: 'fact',
      title: 'Greeting helper convention',
      content: 'Export greet from src/greet.js',
      provenance: { source: 'api', actor: 'owner' }, now: 1000,
    })
    approveMemory(h.storage, { id: approved.id, actor: 'owner', now: 2000 })

    createMemoryCandidate(h.storage, {
      projectId: 'p-1', kind: 'lesson',
      title: 'Greeting helper candidate',
      content: 'candidate secret greeting',
      provenance: { source: 'api', actor: 'owner' }, now: 1000,
    })

    const revoked = createMemoryCandidate(h.storage, {
      projectId: 'p-1', kind: 'lesson',
      title: 'Greeting helper revoked',
      content: 'revoked greeting',
      provenance: { source: 'api', actor: 'owner' }, now: 1000,
    })
    approveMemory(h.storage, { id: revoked.id, actor: 'owner', now: 2000 })
    revokeMemory(h.storage, { id: revoked.id, actor: 'owner', note: 'old', now: 3000 })

    const other = createMemoryCandidate(h.storage, {
      projectId: 'p-2', kind: 'lesson',
      title: 'Greeting helper other project',
      content: 'other project greeting',
      provenance: { source: 'api', actor: 'owner' }, now: 1000,
    })
    approveMemory(h.storage, { id: other.id, actor: 'owner', now: 2000 })

    const res = await h.activities['kernel.system_step']({
      context: h.context(), input: { ref: 'propose_change', entry_epoch: 0 },
    })
    assert.equal(res.ok, true, res.error)
    const prompt = h.calls[0].prompt
    assert.ok(prompt.includes(label), 'labelled reviewed memory block present')
    assert.ok(prompt.includes('- [fact] Greeting helper convention: Export greet from src/greet.js'))
    assert.ok(!prompt.includes('candidate secret greeting'))
    assert.ok(!prompt.includes('revoked greeting'))
    assert.ok(!prompt.includes('other project greeting'))
  } finally {
    h.cleanup()
  }
})
