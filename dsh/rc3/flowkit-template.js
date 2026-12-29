// Complete authored workflow template (Deepkode host layer).
//
// FlowKit remains the generic durable state machine: it only receives the
// portable definition (stages/entry/actions/SLA). The editable Deepkode template
// additionally carries the host-owned activity specs (prompts, task types,
// model/limits) and declarative rules. Those extra fields are stripped by
// compileWorkflowDefinition() before startKernel and are pinned per run in
// workflow_runs.context_json (see deepkode-flowkit.js/startWorkflow).
//
// No secrets, shell grants or arbitrary code belong in a template. Prompts are
// plain text with declared {{variable}} placeholders; tool capability is fixed
// by the host handler (branch_task gets the scoped workspace read/write tools;
// every other step stays text-only).
import { createRequire } from 'node:module'

// flowkit-definition.js imports this module for template defaults, so load its
// action resolver lazily instead of creating an initialization cycle. This
// relies on require(esm), which needs Node >= 22.12 (the repo pins 24.x).
const requireFromHere = createRequire(import.meta.url)
let resolveWorkflowActionFn = null
function resolveActionAtStage(definition, stage, action) {
  if (!resolveWorkflowActionFn) {
    resolveWorkflowActionFn = requireFromHere('./flowkit-definition.js').resolveWorkflowAction
  }
  return resolveWorkflowActionFn(definition, stage, action)
}

export const DEFAULT_TASK_AGENTS = Object.freeze(['coder', 'tester'])
export const DEFAULT_MAX_PLAN_TASKS = 8
export const DEFAULT_MAX_ASSESS_ROUNDS = 3
export const DEFAULT_MAX_TURNS = 1
export const DEFAULT_TIMEOUT_MS = 25 * 60 * 1000
export const MAX_TIMEOUT_MS = 30 * 60 * 1000
export const MAX_PROMPT_CHARS = 32000

const TOOL_POLICY_TEXT = 'Do not call tools. Respond with a single JSON object and nothing else.'
const TOOL_POLICY_WORKSPACE = 'You may use the workspace tools to inspect and edit files inside the workspace; keep changes inside it.'

const COMMON_VARIABLES = ['taskType', 'card.title', 'card.description', 'project.name', 'workspace', 'toolPolicy']
const PLAN_VARIABLES = [...COMMON_VARIABLES, 'facts.triage.summary', 'facts.assess.findingsJson', 'plan.agents', 'plan.maxTasks']
const ASSESS_VARIABLES = [
  ...COMMON_VARIABLES,
  'facts.triage.summary',
  'assess.round',
  'assess.maxRounds',
  'assess.priorLine',
]
const BRANCH_VARIABLES = [...COMMON_VARIABLES, 'task.id', 'task.agent', 'task.goal']
const SYNTHESIZE_VARIABLES = [...COMMON_VARIABLES, 'task.results']

const DEFAULT_PROMPTS = Object.freeze({
  triage: [
    'You are one step of a Deepkode engineering workflow run.',
    'TASK TYPE: {{taskType}}',
    'Card title: {{card.title}}',
    'Card description: {{card.description}}',
    'Project: {{project.name}}',
    'Workspace: {{workspace}}',
    '',
    'Decide whether this card can proceed to implementation.',
    'Return {"route":"proceed","summary":"<one or two sentences>"}: route "proceed" to continue, "reject" if the request cannot be implemented.',
    '',
    '{{toolPolicy}}',
  ].join('\n'),
  assess_code: [
    'You are one step of a Deepkode engineering workflow run.',
    'TASK TYPE: {{taskType}}',
    'Card title: {{card.title}}',
    'Card description: {{card.description}}',
    'Project: {{project.name}}',
    'Workspace: {{workspace}}',
    '',
    'This is a pre-implementation readiness gate: implementation has not started yet and the workspace has not been modified for this card.',
    'Triage summary: {{facts.triage.summary}}',
    'Assessment round {{assess.round}} of at most {{assess.maxRounds}}.',
    '{{assess.priorLine}}',
    'Decide whether this request is ready to be planned and implemented.',
    'Return {"verdict":"proceed","findings":["..."]}: "proceed" when the request is concrete enough to plan and implement (list any assumptions in findings), "revise" with concrete, answerable findings when scope or constraints need clarification first, "block" only when the request cannot or should not be implemented at all.',
    '',
    '{{toolPolicy}}',
  ].join('\n'),
  plan: [
    'You are one step of a Deepkode engineering workflow run.',
    'TASK TYPE: {{taskType}}',
    'Card title: {{card.title}}',
    'Card description: {{card.description}}',
    'Project: {{project.name}}',
    'Workspace: {{workspace}}',
    '',
    'Triage summary: {{facts.triage.summary}}',
    'Assessment findings: {{facts.assess.findingsJson}}',
    'Produce a short implementation plan of subagent tasks.',
    'Return {"tasks":[{"id":"t1","agent":"coder","input":{"goal":"..."}}]}: unique nonempty ids, at most {{plan.maxTasks}} tasks, agent is {{plan.agents}}, and each task carries only the keys id, agent and input.',
    '',
    '{{toolPolicy}}',
  ].join('\n'),
  branch_task: [
    'You are one step of a Deepkode engineering workflow run.',
    'TASK TYPE: {{taskType}}',
    'Card title: {{card.title}}',
    'Card description: {{card.description}}',
    'Project: {{project.name}}',
    'Workspace: {{workspace}}',
    '',
    'Task {{task.id}} (agent {{task.agent}}).',
    'Goal: {{task.goal}}',
    'Work inside the workspace {{workspace}}, follow its existing conventions, and keep changes minimal and focused.',
    'When finished, return {"summary":"<what you did>","evidence":["<how it was verified>"]}.',
    '',
    '{{toolPolicy}}',
  ].join('\n'),
  synthesize: [
    'You are one step of a Deepkode engineering workflow run.',
    'TASK TYPE: {{taskType}}',
    'Card title: {{card.title}}',
    'Card description: {{card.description}}',
    'Project: {{project.name}}',
    'Workspace: {{workspace}}',
    '',
    'Summarize the completed workflow for the card.',
    'Task results: {{task.results}}',
    'Return {"summary":"<overall outcome>","evidence":["<notable result or proof>"]} and keep the JSON under 64 KiB.',
    '',
    '{{toolPolicy}}',
  ].join('\n'),
})

export const DEFAULT_WORKFLOW_ACTIVITIES = Object.freeze({
  triage: Object.freeze({
    label: 'Triage',
    taskType: 'triage',
    prompt: DEFAULT_PROMPTS.triage,
    model: '',
    maxTurns: DEFAULT_MAX_TURNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  }),
  assess_code: Object.freeze({
    label: 'Assess readiness',
    taskType: 'assess_code',
    prompt: DEFAULT_PROMPTS.assess_code,
    model: '',
    maxTurns: DEFAULT_MAX_TURNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxRounds: DEFAULT_MAX_ASSESS_ROUNDS,
  }),
  engineering: Object.freeze({
    label: 'Execute',
    plan: Object.freeze({
      label: 'Plan',
      taskType: 'plan',
      prompt: DEFAULT_PROMPTS.plan,
      model: '',
      maxTurns: DEFAULT_MAX_TURNS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      agents: DEFAULT_TASK_AGENTS,
      maxTasks: DEFAULT_MAX_PLAN_TASKS,
    }),
    branchTask: Object.freeze({
      label: 'Branch task',
      taskType: 'branch_task',
      prompts: Object.freeze({
        coder: DEFAULT_PROMPTS.branch_task,
        tester: DEFAULT_PROMPTS.branch_task,
      }),
      model: '',
      maxTurns: DEFAULT_MAX_TURNS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    }),
    synthesize: Object.freeze({
      label: 'Synthesize',
      taskType: 'synthesize',
      prompt: DEFAULT_PROMPTS.synthesize,
      model: '',
      maxTurns: DEFAULT_MAX_TURNS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    }),
  }),
})

export const DEFAULT_WORKFLOW_RULES = Object.freeze({
  routeTriage: Object.freeze({
    label: 'Route triage',
    type: 'route',
    source: 'triage.route',
    mapping: Object.freeze({ proceed: 'proceed', reject: 'reject' }),
  }),
  routeAssess: Object.freeze({
    label: 'Route assessment',
    type: 'route',
    source: 'assess.verdict',
    mapping: Object.freeze({ proceed: 'proceed', revise: 'revise', block: 'block' }),
  }),
  allTasksCompleted: Object.freeze({
    label: 'All tasks completed',
    type: 'all_tasks_completed',
    success: 'complete',
    failure: 'fail',
  }),
})

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)))
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const invalid = (message) => {
  throw Object.assign(new Error(message), { code: 'WORKFLOW_DEFINITION_INVALID' })
}

const ACTIVITY_KEYS = new Set(['triage', 'assess_code', 'engineering'])
const RULE_KEYS = new Set(['routeTriage', 'routeAssess', 'allTasksCompleted'])

const BASE_ACTIVITY_FIELDS = new Set(['label', 'taskType', 'prompt', 'model', 'maxTurns', 'timeoutMs'])
const MODEL_FIELDS = new Set(['provider', 'model'])
const ASSESS_FIELDS = new Set([...BASE_ACTIVITY_FIELDS, 'maxRounds'])
const PLAN_FIELDS = new Set([...BASE_ACTIVITY_FIELDS, 'agents', 'maxTasks'])
const BRANCH_FIELDS = new Set(['label', 'taskType', 'prompts', 'model', 'maxTurns', 'timeoutMs'])
const ENGINEERING_FIELDS = new Set(['label', 'plan', 'branchTask', 'synthesize'])
const ROUTE_RULE_FIELDS = new Set(['label', 'type', 'source', 'mapping'])
const TASK_RULE_FIELDS = new Set(['label', 'type', 'success', 'failure'])

function mergeSpec(defaults, value) {
  if (!isPlainObject(value)) return clone(defaults)
  return { ...clone(defaults), ...clone(value) }
}

function dropLegacyEmptyModel(spec) {
  if (isPlainObject(spec) && spec.model === '') delete spec.model
  return spec
}

/**
 * Resolve an authored template to a complete one for execution. Missing
 * activities/rules (portable-only saved templates, historical runs) inherit
 * the defaults; supplied prompts/specs win. Never mutates the input.
 */
export function normalizeWorkflowTemplate(definition) {
  const input = isPlainObject(definition) ? definition : {}
  const activities = isPlainObject(input.activities) ? input.activities : {}
  const rules = isPlainObject(input.rules) ? input.rules : {}

  const triage = dropLegacyEmptyModel(mergeSpec(DEFAULT_WORKFLOW_ACTIVITIES.triage, activities.triage))
  const assess = dropLegacyEmptyModel(mergeSpec(DEFAULT_WORKFLOW_ACTIVITIES.assess_code, activities.assess_code))
  const engInput = isPlainObject(activities.engineering) ? activities.engineering : {}
  const engDefault = DEFAULT_WORKFLOW_ACTIVITIES.engineering
  const plan = dropLegacyEmptyModel(mergeSpec(engDefault.plan, engInput.plan))
  const branch = dropLegacyEmptyModel(mergeSpec(engDefault.branchTask, engInput.branchTask))
  if (isPlainObject(engInput.branchTask) && hasOwn(engInput.branchTask, 'prompts')) branch.prompts = clone(engInput.branchTask.prompts)
  else branch.prompts = clone(engDefault.branchTask.prompts)
  if (Array.isArray(plan.agents)) plan.agents = [...plan.agents]
  const synthesize = dropLegacyEmptyModel(mergeSpec(engDefault.synthesize, engInput.synthesize))

  const routeTriage = mergeSpec(DEFAULT_WORKFLOW_RULES.routeTriage, rules.routeTriage)
  if (isPlainObject(rules.routeTriage) && hasOwn(rules.routeTriage, 'mapping')) routeTriage.mapping = clone(rules.routeTriage.mapping)
  const routeAssess = mergeSpec(DEFAULT_WORKFLOW_RULES.routeAssess, rules.routeAssess)
  if (isPlainObject(rules.routeAssess) && hasOwn(rules.routeAssess, 'mapping')) routeAssess.mapping = clone(rules.routeAssess.mapping)
  const allTasks = mergeSpec(DEFAULT_WORKFLOW_RULES.allTasksCompleted, rules.allTasksCompleted)

  return {
    ...clone(input),
    activities: {
      triage,
      assess_code: assess,
      engineering: { ...clone(engInput), plan, branchTask: branch, synthesize },
    },
    rules: { routeTriage, routeAssess, allTasksCompleted: allTasks },
  }
}

/** Strip Deepkode host config so only the portable FlowKit definition is sent on the wire. */
export function compileWorkflowDefinition(definition) {
  if (!isPlainObject(definition)) return {}
  const portable = {}
  for (const [key, value] of Object.entries(definition)) {
    if (key === 'activities' || key === 'rules') continue
    portable[key] = value
  }
  return portable
}

export function getPath(object, path) {
  let current = object
  for (const segment of String(path).split('.')) {
    if (!isPlainObject(current)) return undefined
    current = current[segment]
  }
  return current
}

function stringValue(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** Render a prompt template; lines whose placeholders are all empty are omitted. */
export function renderWorkflowPrompt(template, variables) {
  const text = typeof template === 'string' ? template.replace(/\r\n?/g, '\n') : ''
  const vars = isPlainObject(variables) ? variables : {}
  const lines = []
  for (const line of text.split('\n')) {
    const matches = [...line.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)]
    if (matches.length > 0) {
      const anyValue = matches.some((match) => stringValue(vars[match[1]]).trim().length > 0)
      if (!anyValue) continue
    }
    lines.push(line.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_full, key) => stringValue(vars[key])))
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function promptPolicyFor({ workspaceTask = false } = {}) {
  return workspaceTask ? TOOL_POLICY_WORKSPACE : TOOL_POLICY_TEXT
}

function checkKeys(obj, allowed, path) {
  if (!isPlainObject(obj)) return
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) invalid(`invalid ${path}: unknown field '${key}'`)
  }
}

function checkString(value, path, { required = false, max = 200, allowEmpty = true } = {}) {
  if (typeof value !== 'string') invalid(`${path} must be a string`)
  if (!allowEmpty && value.trim().length === 0) invalid(`${path} must be non-empty`)
  if (required && value.trim().length === 0) invalid(`${path} must be non-empty`)
  if (value.length > max) invalid(`${path} exceeds ${max} characters`)
  if (/[\u0000\r]/.test(value)) invalid(`${path} contains an unsupported control character`)
}

function checkPrompt(value, path, allowedVariables) {
  if (typeof value !== 'string' || value.trim().length === 0) invalid(`${path} must be a non-empty prompt`)
  if (value.length > MAX_PROMPT_CHARS) invalid(`${path} exceeds ${MAX_PROMPT_CHARS} characters`)
  if (/\u0000/.test(value)) invalid(`${path} contains an unsupported control character`)
  const allowed = new Set(allowedVariables)
  for (const match of value.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)) {
    if (!allowed.has(match[1])) {
      invalid(`${path}: unknown prompt variable '{{${match[1]}}}' (allowed: ${allowedVariables.join(', ')})`)
    }
  }
}

function checkInteger(value, path, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    invalid(`${path} must be an integer between ${min} and ${max}`)
  }
}

function checkModel(value, path) {
  if (typeof value === 'string') {
    checkString(value, path, { max: 200 })
    return
  }
  if (!isPlainObject(value)) invalid(`${path} must be a string or { provider, model }`)
  checkKeys(value, MODEL_FIELDS, path)
  checkString(value.provider, `${path}.provider`, { required: true, max: 200 })
  checkString(value.model, `${path}.model`, { required: true, max: 200 })
}

function checkCommonActivity(spec, path, { maxTurns = 20 } = {}) {
  if (hasOwn(spec, 'label')) checkString(spec.label, `${path}.label`, { max: 80 })
  checkString(spec.taskType, `${path}.taskType`, { required: true, max: 80 })
  if (hasOwn(spec, 'model')) checkModel(spec.model, `${path}.model`)
  checkInteger(spec.maxTurns, `${path}.maxTurns`, 1, maxTurns)
  checkInteger(spec.timeoutMs, `${path}.timeoutMs`, 1000, MAX_TIMEOUT_MS)
}

function checkAgentName(value, path) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)) {
    invalid(`${path} must match [A-Za-z][A-Za-z0-9_-]{0,31}`)
  }
}

function stagesReferencingRule(definition, ruleName) {
  const stages = []
  if (!isPlainObject(definition?.stages)) return stages
  for (const [stageName, stage] of Object.entries(definition.stages)) {
    if (!isPlainObject(stage) || !Array.isArray(stage.entry)) continue
    const referenced = stage.entry.some((step) => isPlainObject(step) && (
      (step.kind === 'rule' && step.ref === ruleName)
      || (step.kind === 'orchestrate' && step.decide === ruleName)
    ))
    if (referenced) stages.push(stageName)
  }
  return stages
}

function checkRouteMapping(mapping, path, actionNames, { definition, ruleName } = {}) {
  if (!isPlainObject(mapping)) invalid(`${path} must be a plain object`)
  const entries = Object.entries(mapping)
  if (entries.length === 0) invalid(`${path} must map at least one output value to an action`)
  if (entries.length > 32) invalid(`${path} has more than 32 mappings`)
  const stages = stagesReferencingRule(definition, ruleName)
  for (const [key, value] of entries) {
    if (typeof key !== 'string' || key.length === 0) invalid(`${path} has an empty output key`)
    if (typeof value !== 'string' || value.trim().length === 0) invalid(`${path}.${key} must be a non-empty action name`)
    if (value.length > 80) invalid(`${path}.${key} exceeds 80 characters`)
    if (!actionNames.has(value)) invalid(`${path}.${key} targets unknown action '${value}'`)
    for (const stage of stages) {
      if (resolveActionAtStage(definition, stage, value) === null) {
        invalid(`${path}.${key} targets action '${value}' which is not legal at stage '${stage}'`)
      }
    }
  }
}

function collectActionNames(definition) {
  const names = new Set()
  if (isPlainObject(definition?.actions)) {
    for (const name of Object.keys(definition.actions)) names.add(name)
  }
  if (isPlainObject(definition?.stages)) {
    for (const stage of Object.values(definition.stages)) {
      if (isPlainObject(stage?.actions)) {
        for (const name of Object.keys(stage.actions)) names.add(name)
      }
    }
  }
  return names
}

/**
 * Validate the Deepkode-specific activities/rules part of an authored
 * template. Called by validateWorkflowDefinition after portable structure and
 * handler-registry checks. Portable-only templates inherit defaults.
 */
export function validateWorkflowActivityRules(definition) {
  if (!isPlainObject(definition)) invalid('template must be a plain object')
  if (definition.activities !== undefined && !isPlainObject(definition.activities)) {
    invalid('activities must be a plain object')
  }
  if (definition.rules !== undefined && !isPlainObject(definition.rules)) {
    invalid('rules must be a plain object')
  }
  if (isPlainObject(definition.activities)) {
    for (const key of Object.keys(definition.activities)) {
      if (!ACTIVITY_KEYS.has(key)) invalid(`unknown activity '${key}' (known: ${[...ACTIVITY_KEYS].join(', ')})`)
    }
  }
  if (isPlainObject(definition.rules)) {
    for (const key of Object.keys(definition.rules)) {
      if (!RULE_KEYS.has(key)) invalid(`unknown rule '${key}' (known: ${[...RULE_KEYS].join(', ')})`)
    }
  }
  const originalActivities = isPlainObject(definition.activities) ? definition.activities : {}
  for (const key of ['triage', 'assess_code', 'engineering']) {
    if (hasOwn(originalActivities, key) && !isPlainObject(originalActivities[key])) {
      invalid(`activities.${key} must be a plain object`)
    }
  }
  if (isPlainObject(originalActivities.engineering)) {
    for (const key of ['plan', 'branchTask', 'synthesize']) {
      if (hasOwn(originalActivities.engineering, key) && !isPlainObject(originalActivities.engineering[key])) {
        invalid(`activities.engineering.${key} must be a plain object`)
      }
    }
  }
  const originalRules = isPlainObject(definition.rules) ? definition.rules : {}
  for (const key of RULE_KEYS) {
    if (hasOwn(originalRules, key) && !isPlainObject(originalRules[key])) {
      invalid(`rules.${key} must be a plain object`)
    }
  }

  const normalized = normalizeWorkflowTemplate(definition)
  const triage = normalized.activities.triage
  checkKeys(triage, BASE_ACTIVITY_FIELDS, 'activities.triage')
  checkCommonActivity(triage, 'activities.triage')
  checkPrompt(triage.prompt, 'activities.triage.prompt', COMMON_VARIABLES)

  const assess = normalized.activities.assess_code
  checkKeys(assess, ASSESS_FIELDS, 'activities.assess_code')
  checkCommonActivity(assess, 'activities.assess_code')
  checkInteger(assess.maxRounds, 'activities.assess_code.maxRounds', 1, 12)
  checkPrompt(assess.prompt, 'activities.assess_code.prompt', ASSESS_VARIABLES)

  const engineering = normalized.activities.engineering
  if (!isPlainObject(definition.activities?.engineering) && definition.activities?.engineering !== undefined) {
    invalid('activities.engineering must be a plain object')
  }
  checkKeys(engineering, ENGINEERING_FIELDS, 'activities.engineering')
  if (hasOwn(engineering, 'label')) checkString(engineering.label, 'activities.engineering.label', { max: 80 })

  const plan = engineering.plan
  checkKeys(plan, PLAN_FIELDS, 'activities.engineering.plan')
  checkCommonActivity(plan, 'activities.engineering.plan')
  checkInteger(plan.maxTasks, 'activities.engineering.plan.maxTasks', 1, 32)
  if (!Array.isArray(plan.agents) || plan.agents.length === 0 || plan.agents.length > 12) {
    invalid('activities.engineering.plan.agents must be a non-empty array of at most 12 task types')
  }
  const seenAgents = new Set()
  plan.agents.forEach((agent, index) => {
    checkAgentName(agent, `activities.engineering.plan.agents[${index}]`)
    if (seenAgents.has(agent)) invalid(`activities.engineering.plan.agents contains duplicate task type '${agent}'`)
    seenAgents.add(agent)
  })
  checkPrompt(plan.prompt, 'activities.engineering.plan.prompt', PLAN_VARIABLES)

  const branch = engineering.branchTask
  checkKeys(branch, BRANCH_FIELDS, 'activities.engineering.branchTask')
  checkCommonActivity(branch, 'activities.engineering.branchTask')
  if (!isPlainObject(branch.prompts)) invalid('activities.engineering.branchTask.prompts must be a plain object keyed by task type')
  for (const [agent, prompt] of Object.entries(branch.prompts)) {
    checkAgentName(agent, 'activities.engineering.branchTask.prompts key')
    checkPrompt(prompt, `activities.engineering.branchTask.prompts.${agent}`, BRANCH_VARIABLES)
  }
  for (const agent of plan.agents) {
    if (typeof branch.prompts[agent] !== 'string' || branch.prompts[agent].trim().length === 0) {
      invalid(`activities.engineering.branchTask.prompts is missing a prompt for task type '${agent}'`)
    }
  }

  const synthesize = engineering.synthesize
  checkKeys(synthesize, BASE_ACTIVITY_FIELDS, 'activities.engineering.synthesize')
  checkCommonActivity(synthesize, 'activities.engineering.synthesize')
  checkPrompt(synthesize.prompt, 'activities.engineering.synthesize.prompt', SYNTHESIZE_VARIABLES)

  const actionNames = collectActionNames(definition)
  const routeTriage = normalized.rules.routeTriage
  checkKeys(routeTriage, ROUTE_RULE_FIELDS, 'rules.routeTriage')
  if (routeTriage.type !== 'route') invalid("rules.routeTriage.type must be 'route'")
  checkString(routeTriage.source, 'rules.routeTriage.source', { required: true, max: 120 })
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(routeTriage.source)) {
    invalid('rules.routeTriage.source must be a dotted fact path like triage.route')
  }
  checkRouteMapping(routeTriage.mapping, 'rules.routeTriage.mapping', actionNames, { definition, ruleName: 'routeTriage' })

  const routeAssess = normalized.rules.routeAssess
  checkKeys(routeAssess, ROUTE_RULE_FIELDS, 'rules.routeAssess')
  if (routeAssess.type !== 'route') invalid("rules.routeAssess.type must be 'route'")
  checkString(routeAssess.source, 'rules.routeAssess.source', { required: true, max: 120 })
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(routeAssess.source)) {
    invalid('rules.routeAssess.source must be a dotted fact path like assess.verdict')
  }
  checkRouteMapping(routeAssess.mapping, 'rules.routeAssess.mapping', actionNames, { definition, ruleName: 'routeAssess' })

  const allTasks = normalized.rules.allTasksCompleted
  checkKeys(allTasks, TASK_RULE_FIELDS, 'rules.allTasksCompleted')
  if (allTasks.type !== 'all_tasks_completed') invalid("rules.allTasksCompleted.type must be 'all_tasks_completed'")
  checkString(allTasks.success, 'rules.allTasksCompleted.success', { required: true, max: 80 })
  checkString(allTasks.failure, 'rules.allTasksCompleted.failure', { required: true, max: 80 })
  if (!actionNames.has(allTasks.success)) invalid(`rules.allTasksCompleted.success targets unknown action '${allTasks.success}'`)
  if (!actionNames.has(allTasks.failure)) invalid(`rules.allTasksCompleted.failure targets unknown action '${allTasks.failure}'`)
  return definition
}

/** Resolve a workflow template for a run: explicit pinned copy, persisted run context, else defaults. */
export function resolveRunWorkflowTemplate({ template, storage, runId } = {}) {
  if (isPlainObject(template)) return normalizeWorkflowTemplate(template)
  if (storage && typeof storage.getWorkflowRun === 'function' && typeof runId === 'string' && runId) {
    try {
      const row = storage.getWorkflowRun(runId)
      if (row && typeof row.context_json === 'string') {
        const context = JSON.parse(row.context_json)
        if (isPlainObject(context?.workflowTemplate)) {
          return normalizeWorkflowTemplate(context.workflowTemplate)
        }
      }
    } catch { /* corrupt/historical row → default template */ }
  }
  return normalizeWorkflowTemplate({})
}

export const WORKFLOW_PROMPT_VARIABLES = Object.freeze({
  triage: COMMON_VARIABLES,
  assess_code: ASSESS_VARIABLES,
  plan: PLAN_VARIABLES,
  branchTask: BRANCH_VARIABLES,
  synthesize: SYNTHESIZE_VARIABLES,
})
