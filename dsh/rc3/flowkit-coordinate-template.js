// Coordination workflow host template (Phase 4): defaults, normalization,
// validation, compiled portable definition and strict plan validation. The
// portable graph lives in workflows/deepkode-coordination.flow.json;
// host-owned activity specs, role tool sets, budgets and declarative rules are
// pinned per run in workflow_runs.context_json.
import { readFileSync } from 'node:fs'
import {
  DEFAULT_MAX_TURNS,
  DEFAULT_TIMEOUT_MS,
  MAX_PROMPT_CHARS,
  MAX_TIMEOUT_MS,
  compileWorkflowDefinition,
} from './flowkit-template.js'
import { resolveWorkflowAction, validateFlowDefinitionStructure } from './flowkit-definition.js'
import { INVESTIGATE_READONLY_TOOLS } from './flowkit-investigate.js'

export const COORD_DEFINITION_ID = 'deepkode-coordination'
export const DEFAULT_COORD_MAX_TASKS = 4
export const DEFAULT_COORD_MAX_STEPS = 16
export const DEFAULT_COORD_MAX_MODEL_CALLS = 24
export const DEFAULT_COORD_MAX_TASK_STEPS = 8
export const MAX_COORD_TASKS = 32
export const MAX_COORD_STEPS = 64
export const MAX_COORD_MODEL_CALLS = 256
export const MAX_COORD_TASK_STEPS = 32
export const MAX_COORD_GOAL_CHARS = 500
export const MAX_COORD_TASK_GOAL_CHARS = 500

export const COORD_PORTABLE_DEFINITION_JSON = readFileSync(
  new URL('./workflows/deepkode-coordination.flow.json', import.meta.url),
  'utf8',
)
export const COORD_PORTABLE_DEFINITION = Object.freeze(JSON.parse(COORD_PORTABLE_DEFINITION_JSON))

export const DEFAULT_COORD_ROLES = Object.freeze({
  researcher: Object.freeze(['read_workspace_text', 'list_workspace', 'search_workspace_text']),
  reviewer: Object.freeze(['read_workspace_text']),
  reasoner: Object.freeze([]),
})

export const DEFAULT_COORD_BUDGET = Object.freeze({
  maxTasks: DEFAULT_COORD_MAX_TASKS,
  maxSteps: DEFAULT_COORD_MAX_STEPS,
  maxModelCalls: DEFAULT_COORD_MAX_MODEL_CALLS,
})

export const COORD_PLAN_PROMPT_VARIABLES = Object.freeze([
  'taskType',
  'goal',
  'card.title',
  'card.description',
  'project.name',
  'workspace',
  'roles',
  'maxTasks',
  'memoryBlock',
])

export const COORD_STEP_PROMPT_VARIABLES = Object.freeze([
  'taskType',
  'goal',
  'card.title',
  'card.description',
  'project.name',
  'workspace',
  'planStatus',
  'taskId',
  'role',
  'taskGoal',
  'allowedTools',
  'handoffResults',
  'priorObservations',
  'memoryBlock',
])

export const COORD_SYNTH_PROMPT_VARIABLES = Object.freeze([
  'taskType',
  'goal',
  'card.title',
  'card.description',
  'project.name',
  'workspace',
  'taskResults',
  'memoryBlock',
])

export const DEFAULT_COORD_PLAN_PROMPT = [
  'You are the coordinator planning stage of a Deepkode coordination workflow run.',
  'TASK TYPE: {{taskType}}',
  'Goal: {{goal}}',
  'Card title: {{card.title}}',
  'Card description: {{card.description}}',
  'Project: {{project.name}}',
  'Workspace: {{workspace}}',
  '',
  'Roles: {{roles}}',
  'Maximum tasks: {{maxTasks}}',
  '{{memoryBlock}}',
  '',
  'Decompose the goal into at most {{maxTasks}} specialist tasks with dependencies.',
  'Return one JSON object and nothing else: {"action":"dispatch","plan":{"tasks":[{"id":"t1","role":"{{roles}}","goal":"...","dependsOn":["t1"]}]}} or {"action":"fail","reason":"..."}.',
  'Task ids match t<number> and are unique; roles are one of {{roles}}; goals are 1-500 characters; dependsOn lists existing task ids without self-dependencies or cycles. Unknown fields are rejected.',
  'Do not call tools. Respond with a single JSON object and nothing else.',
].join('\n')

export const DEFAULT_COORD_STEP_PROMPT = [
  'You are one specialist step of a Deepkode coordination workflow run.',
  'TASK TYPE: {{taskType}}',
  'Goal: {{goal}}',
  'Card title: {{card.title}}',
  'Card description: {{card.description}}',
  'Project: {{project.name}}',
  'Workspace: {{workspace}}',
  '',
  'Plan and task statuses:',
  '{{planStatus}}',
  'Current task: {{taskId}} (role {{role}})',
  'Task goal: {{taskGoal}}',
  '{{allowedTools}}',
  '{{handoffResults}}',
  '{{priorObservations}}',
  '{{memoryBlock}}',
  '',
  'Decide the next bounded step for the current task. Request one allowed read-only workspace tool with action "tool", or return a cited result with action "finish".',
  'Return one JSON object and nothing else: {"action":"tool","tool":{"name":"<allowed tool>","args":{...}}} or {"action":"finish","answer":{"text":"...","evidence":[{"path":"...","line":1,"quote":"..."}]}}.',
  'Only request tools allowed for role {{role}}. Finish answer text is 1-4000 characters and evidence is at most 20 workspace-relative entries. Unknown fields are rejected.',
  'Handoff results and prior observations already contain what earlier steps retrieved: when they cover the task goal, return action "finish" with a cited answer instead of reading the same files again.',
  'Never repeat an identical tool call (same tool name and arguments) for a task — repeats are rejected and count against the task step budget; choose a different read-only call or finish.',
  'Do not call tools directly: the host executes the one read-only workspace tool you request.',
].join('\n')

export const DEFAULT_COORD_SYNTH_PROMPT = [
  'You are the coordinator synthesis stage of a Deepkode coordination workflow run.',
  'TASK TYPE: {{taskType}}',
  'Goal: {{goal}}',
  'Card title: {{card.title}}',
  'Card description: {{card.description}}',
  'Project: {{project.name}}',
  'Workspace: {{workspace}}',
  '',
  'Task results:',
  '{{taskResults}}',
  '{{memoryBlock}}',
  '',
  'Synthesize the specialist results into one final answer.',
  'Return one JSON object and nothing else: {"action":"finish","answer":{"text":"...","evidence":[{"path":"...","line":1,"quote":"..."}]}} or {"action":"fail","reason":"..."}.',
  'Answer text is 1-8000 characters; evidence is at most 20 workspace-relative entries. Unknown fields are rejected.',
  'Do not call tools. Respond with a single JSON object and nothing else.',
].join('\n')

export const DEFAULT_COORD_PLAN_ACTIVITIES = Object.freeze({
  coordinator_plan: Object.freeze({
    label: 'Coordinate plan',
    taskType: 'coordinator_plan',
    prompt: DEFAULT_COORD_PLAN_PROMPT,
    model: '',
    maxTurns: DEFAULT_MAX_TURNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  }),
})

export const DEFAULT_COORD_STEP_ACTIVITIES = Object.freeze({
  coordinate_step: Object.freeze({
    label: 'Coordinate step',
    taskType: 'coordinate_step',
    prompt: DEFAULT_COORD_STEP_PROMPT,
    model: '',
    maxTurns: DEFAULT_MAX_TURNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxTaskSteps: DEFAULT_COORD_MAX_TASK_STEPS,
  }),
})

export const DEFAULT_COORD_SYNTH_ACTIVITIES = Object.freeze({
  coordinator_synth: Object.freeze({
    label: 'Coordinate synthesis',
    taskType: 'coordinator_synth',
    prompt: DEFAULT_COORD_SYNTH_PROMPT,
    model: '',
    maxTurns: DEFAULT_MAX_TURNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  }),
})

export const DEFAULT_COORD_RULES = Object.freeze({
  routeCoordPlan: Object.freeze({
    label: 'Route coordination plan',
    type: 'route',
    source: 'plan.decision',
    mapping: Object.freeze({ dispatch: 'dispatch', fail: 'fail', invalid: 'fail' }),
  }),
  routeCoordStep: Object.freeze({
    label: 'Route coordination step',
    type: 'route',
    source: 'coordinate.decision',
    mapping: Object.freeze({ continue: 'continue', synthesize: 'synthesize', fail: 'fail', invalid: 'fail' }),
  }),
  routeCoordSynth: Object.freeze({
    label: 'Route coordination synthesis',
    type: 'route',
    source: 'coordinator.decision',
    mapping: Object.freeze({ finish: 'finish', fail: 'fail', invalid: 'fail' }),
  }),
})

export const DEFAULT_COORD_TEMPLATE = Object.freeze({
  ...JSON.parse(COORD_PORTABLE_DEFINITION_JSON),
  activities: JSON.parse(JSON.stringify({
    ...DEFAULT_COORD_PLAN_ACTIVITIES,
    ...DEFAULT_COORD_STEP_ACTIVITIES,
    ...DEFAULT_COORD_SYNTH_ACTIVITIES,
  })),
  rules: JSON.parse(JSON.stringify(DEFAULT_COORD_RULES)),
  roles: JSON.parse(JSON.stringify(DEFAULT_COORD_ROLES)),
  budget: JSON.parse(JSON.stringify(DEFAULT_COORD_BUDGET)),
})

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)))
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const invalid = (message) => {
  throw Object.assign(new Error(message), { code: 'WORKFLOW_DEFINITION_INVALID' })
}

const planInvalid = (message) => {
  throw Object.assign(new Error(`invalid coordination plan: ${message}`), { code: 'COORD_PLAN_INVALID' })
}

const ACTIVITY_KEYS = new Set(['coordinator_plan', 'coordinate_step', 'coordinator_synth'])
const RULE_KEYS = new Set(['routeCoordPlan', 'routeCoordStep', 'routeCoordSynth'])
const COMMON_ACTIVITY_FIELDS = new Set(['label', 'taskType', 'prompt', 'model', 'maxTurns', 'timeoutMs'])
const STEP_FIELDS = new Set([...COMMON_ACTIVITY_FIELDS, 'maxTaskSteps'])
const BUDGET_FIELDS = new Set(['maxTasks', 'maxSteps', 'maxModelCalls'])
const MODEL_FIELDS = new Set(['provider', 'model'])
const ROUTE_RULE_FIELDS = new Set(['label', 'type', 'source', 'mapping'])
const READONLY_TOOL_SET = new Set(INVESTIGATE_READONLY_TOOLS)
const ROLE_NAME = /^[a-z][a-z0-9_-]{0,31}$/

function mergeSpec(defaults, value) {
  if (!isPlainObject(value)) return clone(defaults)
  return { ...clone(defaults), ...clone(value) }
}

function dropLegacyEmptyModel(spec) {
  if (isPlainObject(spec) && spec.model === '') delete spec.model
  return spec
}

function normalizeRoles(value) {
  const input = isPlainObject(value) ? value : {}
  const roles = {}
  for (const name of Object.keys(DEFAULT_COORD_ROLES)) {
    if (hasOwn(input, name)) {
      roles[name] = Array.isArray(input[name]) ? [...input[name]] : input[name]
    } else {
      roles[name] = [...DEFAULT_COORD_ROLES[name]]
    }
  }
  for (const name of Object.keys(input)) {
    if (hasOwn(roles, name)) continue
    roles[name] = Array.isArray(input[name]) ? [...input[name]] : input[name]
  }
  return roles
}

/** Resolve an authored coordination template to a complete template. Never mutates the input. */
export function normalizeCoordinateTemplate(definition) {
  const input = isPlainObject(definition) ? definition : {}
  const activities = isPlainObject(input.activities) ? input.activities : {}
  const rules = isPlainObject(input.rules) ? input.rules : {}

  const coordinatorPlan = dropLegacyEmptyModel(
    mergeSpec(DEFAULT_COORD_PLAN_ACTIVITIES.coordinator_plan, activities.coordinator_plan),
  )
  const coordinateStep = dropLegacyEmptyModel(
    mergeSpec(DEFAULT_COORD_STEP_ACTIVITIES.coordinate_step, activities.coordinate_step),
  )
  const coordinatorSynth = dropLegacyEmptyModel(
    mergeSpec(DEFAULT_COORD_SYNTH_ACTIVITIES.coordinator_synth, activities.coordinator_synth),
  )

  const normalizedRules = {}
  for (const name of RULE_KEYS) {
    const rule = mergeSpec(DEFAULT_COORD_RULES[name], rules[name])
    if (isPlainObject(rules[name]) && hasOwn(rules[name], 'mapping')) rule.mapping = clone(rules[name].mapping)
    normalizedRules[name] = rule
  }

  const budget = mergeSpec(DEFAULT_COORD_BUDGET, input.budget)
  const roles = normalizeRoles(input.roles)

  const portableBase = isPlainObject(input.stages) ? {} : clone(COORD_PORTABLE_DEFINITION)
  return {
    ...portableBase,
    ...clone(input),
    activities: {
      coordinator_plan: coordinatorPlan,
      coordinate_step: coordinateStep,
      coordinator_synth: coordinatorSynth,
    },
    rules: normalizedRules,
    roles,
    budget,
  }
}

/** Strip host-owned activities/rules/budget/role map for the FlowKit executor. */
export function compileCoordinateDefinition(definition) {
  const normalized = normalizeCoordinateTemplate(definition)
  const portable = compileWorkflowDefinition(normalized)
  delete portable.budget
  delete portable.roles
  portable.roles = [...COORD_PORTABLE_DEFINITION.roles]
  return portable
}

export function resolveRunCoordinateTemplate({ template, storage, runId } = {}) {
  if (isPlainObject(template)) return normalizeCoordinateTemplate(template)
  if (storage && typeof storage.getWorkflowRun === 'function' && typeof runId === 'string' && runId) {
    try {
      const row = storage.getWorkflowRun(runId)
      if (row && typeof row.context_json === 'string') {
        const context = JSON.parse(row.context_json)
        if (isPlainObject(context?.workflowTemplate)) {
          return normalizeCoordinateTemplate(context.workflowTemplate)
        }
      }
    } catch { /* corrupt/historical row -> stored/default template */ }
  }
  if (storage && typeof storage.getWorkflowDefinition === 'function') {
    try {
      const row = storage.getWorkflowDefinition(COORD_DEFINITION_ID)
      if (row && typeof row.definition_json === 'string' && row.definition_json.trim().length > 0) {
        const parsed = JSON.parse(row.definition_json)
        if (isPlainObject(parsed) && (parsed.id === undefined || parsed.id === COORD_DEFINITION_ID)) {
          return normalizeCoordinateTemplate(parsed)
        }
      }
    } catch { /* corrupt/missing stored row -> pinned defaults */ }
  }
  return normalizeCoordinateTemplate({})
}

/** Strict plan validation: 1..maxTasks tasks, existing acyclic dependencies, allowed roles. */
export function validateCoordPlan(plan, { maxTasks = DEFAULT_COORD_MAX_TASKS, roles = DEFAULT_COORD_ROLES } = {}) {
  if (!isPlainObject(plan)) planInvalid('plan must be a plain JSON object')
  for (const key of Object.keys(plan)) {
    if (key !== 'tasks') planInvalid(`plan has unknown field '${key}'`)
  }
  if (!Array.isArray(plan.tasks)) planInvalid('plan.tasks must be an array')
  if (plan.tasks.length === 0) planInvalid('plan.tasks must contain at least one task')
  const limit = Number.isInteger(maxTasks) && maxTasks > 0 ? maxTasks : DEFAULT_COORD_MAX_TASKS
  if (plan.tasks.length > limit) planInvalid(`plan must contain at most ${limit} tasks`)
  const roleNames = isPlainObject(roles) ? Object.keys(roles) : []

  const seen = new Set()
  const tasks = plan.tasks.map((item, index) => {
    const at = `tasks[${index}]`
    if (!isPlainObject(item)) planInvalid(`${at} must be a plain object`)
    for (const key of Object.keys(item)) {
      if (!['id', 'role', 'goal', 'dependsOn'].includes(key)) planInvalid(`${at} has unknown field '${key}'`)
    }
    if (typeof item.id !== 'string' || !/^t\d+$/.test(item.id)) {
      planInvalid(`${at}.id must match t<number>`)
    }
    if (seen.has(item.id)) planInvalid(`${at}.id duplicate '${item.id}'`)
    seen.add(item.id)
    if (typeof item.role !== 'string' || !roleNames.includes(item.role)) {
      planInvalid(`${at}.role must be one of ${roleNames.join(', ')} (got ${JSON.stringify(item.role)})`)
    }
    if (typeof item.goal !== 'string' || item.goal.trim().length === 0) {
      planInvalid(`${at}.goal must be a non-empty string`)
    }
    if (item.goal.length > MAX_COORD_TASK_GOAL_CHARS) {
      planInvalid(`${at}.goal exceeds ${MAX_COORD_TASK_GOAL_CHARS} characters`)
    }
    if (!Array.isArray(item.dependsOn)) planInvalid(`${at}.dependsOn must be an array of task ids`)
    const deps = []
    const depSeen = new Set()
    for (const dep of item.dependsOn) {
      if (typeof dep !== 'string') planInvalid(`${at}.dependsOn entries must be task ids`)
      if (depSeen.has(dep)) planInvalid(`${at}.dependsOn duplicate '${dep}'`)
      depSeen.add(dep)
    }
    for (const dep of item.dependsOn) {
      if (dep === item.id) planInvalid(`${at}.dependsOn must not reference itself ('${dep}')`)
      deps.push(dep)
    }
    return { id: item.id, role: item.role, goal: item.goal, dependsOn: deps }
  })

  const ids = new Set(tasks.map((task) => task.id))
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!ids.has(dep)) planInvalid(`task '${task.id}' depends on unknown task '${dep}'`)
    }
  }

  // Topological check (Kahn): every dependency edge must resolve without a cycle.
  const indegree = new Map(tasks.map((task) => [task.id, task.dependsOn.length]))
  const dependents = new Map(tasks.map((task) => [task.id, []]))
  for (const task of tasks) {
    for (const dep of task.dependsOn) dependents.get(dep).push(task.id)
  }
  const queue = tasks.filter((task) => indegree.get(task.id) === 0).map((task) => task.id)
  let visited = 0
  while (queue.length > 0) {
    const id = queue.shift()
    visited += 1
    for (const next of dependents.get(id)) {
      const remaining = indegree.get(next) - 1
      indegree.set(next, remaining)
      if (remaining === 0) queue.push(next)
    }
  }
  if (visited !== tasks.length) planInvalid('plan tasks contain a dependency cycle')

  return { tasks }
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
      if (resolveWorkflowAction(definition, stage, value) === null) {
        invalid(`${path}.${key} targets action '${value}' which is not legal at stage '${stage}'`)
      }
    }
  }
}

/** Validate the coordination template (portable graph plus host activities/rules/roles/budget). */
export function validateCoordinateTemplate(definition) {
  if (!isPlainObject(definition)) invalid('template must be a plain object')
  const normalized = normalizeCoordinateTemplate(definition)
  try {
    validateFlowDefinitionStructure(normalized)
  } catch (error) {
    invalid(String(error?.message ?? error).replace(/^invalid workflow definition: /, ''))
  }
  if (definition.activities !== undefined && !isPlainObject(definition.activities)) {
    invalid('activities must be a plain object')
  }
  if (definition.rules !== undefined && !isPlainObject(definition.rules)) {
    invalid('rules must be a plain object')
  }
  if (definition.budget !== undefined && !isPlainObject(definition.budget)) {
    invalid('budget must be a plain object')
  }
  const rolesArrayIsPortable = Array.isArray(definition.roles)
    && definition.roles.length === 1
    && definition.roles[0] === 'system'
  if (definition.roles !== undefined && !rolesArrayIsPortable && !isPlainObject(definition.roles)) {
    invalid('roles must be a plain object keyed by role name')
  }
  if (isPlainObject(definition.activities)) {
    for (const key of Object.keys(definition.activities)) {
      if (!ACTIVITY_KEYS.has(key)) invalid(`unknown activity '${key}' (known: ${[...ACTIVITY_KEYS].join(', ')})`)
    }
    for (const key of ACTIVITY_KEYS) {
      if (hasOwn(definition.activities, key) && !isPlainObject(definition.activities[key])) {
        invalid(`activities.${key} must be a plain object`)
      }
    }
  }
  if (isPlainObject(definition.rules)) {
    for (const key of Object.keys(definition.rules)) {
      if (!RULE_KEYS.has(key)) invalid(`unknown rule '${key}' (known: ${[...RULE_KEYS].join(', ')})`)
    }
    for (const key of RULE_KEYS) {
      if (hasOwn(definition.rules, key) && !isPlainObject(definition.rules[key])) {
        invalid(`rules.${key} must be a plain object`)
      }
    }
  }

  const plan = normalized.activities.coordinator_plan
  checkKeys(plan, COMMON_ACTIVITY_FIELDS, 'activities.coordinator_plan')
  checkCommonActivity(plan, 'activities.coordinator_plan')
  checkPrompt(plan.prompt, 'activities.coordinator_plan.prompt', COORD_PLAN_PROMPT_VARIABLES)

  const step = normalized.activities.coordinate_step
  checkKeys(step, STEP_FIELDS, 'activities.coordinate_step')
  checkCommonActivity(step, 'activities.coordinate_step')
  checkInteger(step.maxTaskSteps, 'activities.coordinate_step.maxTaskSteps', 1, MAX_COORD_TASK_STEPS)
  checkPrompt(step.prompt, 'activities.coordinate_step.prompt', COORD_STEP_PROMPT_VARIABLES)

  const synth = normalized.activities.coordinator_synth
  checkKeys(synth, COMMON_ACTIVITY_FIELDS, 'activities.coordinator_synth')
  checkCommonActivity(synth, 'activities.coordinator_synth')
  checkPrompt(synth.prompt, 'activities.coordinator_synth.prompt', COORD_SYNTH_PROMPT_VARIABLES)

  const budget = normalized.budget
  checkKeys(budget, BUDGET_FIELDS, 'budget')
  checkInteger(budget.maxTasks, 'budget.maxTasks', 1, MAX_COORD_TASKS)
  checkInteger(budget.maxSteps, 'budget.maxSteps', 1, MAX_COORD_STEPS)
  checkInteger(budget.maxModelCalls, 'budget.maxModelCalls', 1, MAX_COORD_MODEL_CALLS)

  const roles = normalized.roles
  if (!isPlainObject(roles)) invalid('roles must be a plain object keyed by role name')
  const roleNames = Object.keys(roles)
  if (roleNames.length === 0 || roleNames.length > 16) {
    invalid('roles must define between 1 and 16 roles')
  }
  for (const [name, tools] of Object.entries(roles)) {
    if (typeof name !== 'string' || !ROLE_NAME.test(name)) invalid(`roles key '${name}' must match [a-z][a-z0-9_-]{0,31}`)
    if (!hasOwn(DEFAULT_COORD_ROLES, name)) invalid(`roles has unknown role '${name}'`)
    if (!Array.isArray(tools)) invalid(`roles.${name} must be an array of read-only tool names`)
    if (tools.length > 12) invalid(`roles.${name} must contain at most 12 tools`)
    const seenTools = new Set()
    for (const tool of tools) {
      if (typeof tool !== 'string' || !READONLY_TOOL_SET.has(tool)) {
        invalid(`roles.${name} tool '${String(tool)}' is not an allowed read-only tool (allowed: ${INVESTIGATE_READONLY_TOOLS.join(', ')})`)
      }
      if (seenTools.has(tool)) invalid(`roles.${name} contains duplicate tool '${tool}'`)
      seenTools.add(tool)
    }
  }

  const actionNames = collectActionNames(normalized)
  for (const ruleName of RULE_KEYS) {
    const rule = normalized.rules[ruleName]
    checkKeys(rule, ROUTE_RULE_FIELDS, `rules.${ruleName}`)
    if (rule.type !== 'route') invalid(`rules.${ruleName}.type must be 'route'`)
    checkString(rule.source, `rules.${ruleName}.source`, { required: true, max: 120 })
    if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(rule.source)) {
      invalid(`rules.${ruleName}.source must be a dotted fact path`)
    }
    checkRouteMapping(rule.mapping, `rules.${ruleName}.mapping`, actionNames, {
      definition: normalized,
      ruleName,
    })
  }
  return definition
}
