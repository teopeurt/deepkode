// Investigate workflow host template: defaults, normalization, validation and
// compiled portable definition. The portable graph lives in
// workflows/deepkode-investigate.flow.json; host-owned activity specs and
// declarative rules are pinned per run in workflow_runs.context_json.
import { readFileSync } from 'node:fs'
import {
  DEFAULT_MAX_TURNS,
  DEFAULT_TIMEOUT_MS,
  MAX_PROMPT_CHARS,
  MAX_TIMEOUT_MS,
  compileWorkflowDefinition,
} from './flowkit-template.js'
import { resolveWorkflowAction, validateFlowDefinitionStructure } from './flowkit-definition.js'

export const INVESTIGATE_DEFINITION_ID = 'deepkode-investigate'
export const DEFAULT_MAX_INVESTIGATE_STEPS = 12
export const MAX_INVESTIGATE_STEPS = 32

export const INVESTIGATE_PORTABLE_DEFINITION_JSON = readFileSync(
  new URL('./workflows/deepkode-investigate.flow.json', import.meta.url),
  'utf8',
)
export const INVESTIGATE_PORTABLE_DEFINITION = Object.freeze(JSON.parse(INVESTIGATE_PORTABLE_DEFINITION_JSON))

export const INVESTIGATE_TOOL_POLICY = [
  'Allowed tools: list_workspace, search_workspace_text, read_workspace_text only. No shell or write tools exist.',
  'Do not call tools directly: the host executes the one read-only workspace tool you request.',
].join(' ')

export const INVESTIGATE_PROMPT_VARIABLES = Object.freeze([
  'taskType',
  'goal',
  'card.title',
  'card.description',
  'project.name',
  'workspace',
  'step',
  'maxSteps',
  'priorObservations',
  'ownerNote',
  'knowledgeBrief',
  'memoryBlock',
  'toolPolicy',
])

export const DEFAULT_INVESTIGATE_PROMPT = [
  'You are one step of a Deepkode investigation workflow run.',
  'TASK TYPE: {{taskType}}',
  'Goal: {{goal}}',
  'Card title: {{card.title}}',
  'Card description: {{card.description}}',
  'Project: {{project.name}}',
  'Workspace: {{workspace}}',
  '',
  'Step {{step}} of at most {{maxSteps}}.',
  '{{priorObservations}}',
  '{{ownerNote}}',
  '{{knowledgeBrief}}',
  '{{memoryBlock}}',
  '',
  'Decide the next bounded investigation step. Request one read-only workspace tool with action "tool", ask the owner a focused question with action "ask", or return a cited answer with action "finish".',
  'Return one JSON object and nothing else: {"action":"tool"|"ask"|"finish","tool":{"name":"list_workspace"|"search_workspace_text"|"read_workspace_text","args":{...}},"question":"...","answer":{"text":"...","evidence":[{"path":"...","line":1,"quote":"..."}]}}',
  'Include only the fields for the chosen action. Evidence paths must be workspace-relative and evidence entries are capped at 20.',
  '',
  '{{toolPolicy}}',
].join('\n')

export const DEFAULT_INVESTIGATE_ACTIVITIES = Object.freeze({
  investigate_step: Object.freeze({
    label: 'Investigate',
    taskType: 'investigate_step',
    prompt: DEFAULT_INVESTIGATE_PROMPT,
    model: '',
    maxTurns: DEFAULT_MAX_TURNS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxSteps: DEFAULT_MAX_INVESTIGATE_STEPS,
  }),
})

export const DEFAULT_INVESTIGATE_RULES = Object.freeze({
  routeInvestigate: Object.freeze({
    label: 'Route investigation',
    type: 'route',
    source: 'investigate.decision',
    mapping: Object.freeze({ tool: 'continue', ask: 'ask', finish: 'finish', budget_exhausted: 'fail', invalid: 'fail' }),
  }),
})

export const DEFAULT_INVESTIGATE_TEMPLATE = Object.freeze({
  ...JSON.parse(INVESTIGATE_PORTABLE_DEFINITION_JSON),
  activities: JSON.parse(JSON.stringify(DEFAULT_INVESTIGATE_ACTIVITIES)),
  rules: JSON.parse(JSON.stringify(DEFAULT_INVESTIGATE_RULES)),
})

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)))
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const invalid = (message) => {
  throw Object.assign(new Error(message), { code: 'WORKFLOW_DEFINITION_INVALID' })
}

const ACTIVITY_KEYS = new Set(['investigate_step'])
const RULE_KEYS = new Set(['routeInvestigate'])
const STEP_FIELDS = new Set(['label', 'taskType', 'prompt', 'model', 'maxTurns', 'timeoutMs', 'maxSteps'])
const MODEL_FIELDS = new Set(['provider', 'model'])
const ROUTE_RULE_FIELDS = new Set(['label', 'type', 'source', 'mapping'])

function mergeSpec(defaults, value) {
  if (!isPlainObject(value)) return clone(defaults)
  return { ...clone(defaults), ...clone(value) }
}

function dropLegacyEmptyModel(spec) {
  if (isPlainObject(spec) && spec.model === '') delete spec.model
  return spec
}

/** Resolve an authored investigate template to a complete template. Never mutates the input. */
export function normalizeInvestigateTemplate(definition) {
  const input = isPlainObject(definition) ? definition : {}
  const activities = isPlainObject(input.activities) ? input.activities : {}
  const rules = isPlainObject(input.rules) ? input.rules : {}

  const investigateStep = dropLegacyEmptyModel(
    mergeSpec(DEFAULT_INVESTIGATE_ACTIVITIES.investigate_step, activities.investigate_step),
  )
  const routeInvestigate = mergeSpec(DEFAULT_INVESTIGATE_RULES.routeInvestigate, rules.routeInvestigate)
  if (isPlainObject(rules.routeInvestigate) && hasOwn(rules.routeInvestigate, 'mapping')) {
    routeInvestigate.mapping = clone(rules.routeInvestigate.mapping)
  }

  const portableBase = isPlainObject(input.stages) ? {} : clone(INVESTIGATE_PORTABLE_DEFINITION)
  return {
    ...portableBase,
    ...clone(input),
    activities: { investigate_step: investigateStep },
    rules: { routeInvestigate },
  }
}

/** Strip host-owned activities/rules for the FlowKit executor. */
export function compileInvestigateDefinition(definition) {
  return compileWorkflowDefinition(normalizeInvestigateTemplate(definition))
}

export function resolveRunInvestigateTemplate({ template, storage, runId } = {}) {
  if (isPlainObject(template)) return normalizeInvestigateTemplate(template)
  if (storage && typeof storage.getWorkflowRun === 'function' && typeof runId === 'string' && runId) {
    try {
      const row = storage.getWorkflowRun(runId)
      if (row && typeof row.context_json === 'string') {
        const context = JSON.parse(row.context_json)
        if (isPlainObject(context?.workflowTemplate)) {
          return normalizeInvestigateTemplate(context.workflowTemplate)
        }
      }
    } catch { /* corrupt/historical row -> default template */ }
  }
  return normalizeInvestigateTemplate({})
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

/**
 * Validate the Deepkode investigate template (portable graph plus host
 * activities/rules). Throws WORKFLOW_DEFINITION_INVALID on the first broken rule.
 */
export function validateInvestigateTemplate(definition) {
  if (!isPlainObject(definition)) invalid('template must be a plain object')
  const normalized = normalizeInvestigateTemplate(definition)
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
  if (isPlainObject(definition.activities)) {
    for (const key of Object.keys(definition.activities)) {
      if (!ACTIVITY_KEYS.has(key)) invalid(`unknown activity '${key}' (known: ${[...ACTIVITY_KEYS].join(', ')})`)
    }
    if (hasOwn(definition.activities, 'investigate_step') && !isPlainObject(definition.activities.investigate_step)) {
      invalid('activities.investigate_step must be a plain object')
    }
  }
  if (isPlainObject(definition.rules)) {
    for (const key of Object.keys(definition.rules)) {
      if (!RULE_KEYS.has(key)) invalid(`unknown rule '${key}' (known: ${[...RULE_KEYS].join(', ')})`)
    }
    if (hasOwn(definition.rules, 'routeInvestigate') && !isPlainObject(definition.rules.routeInvestigate)) {
      invalid('rules.routeInvestigate must be a plain object')
    }
  }

  const step = normalized.activities.investigate_step
  checkKeys(step, STEP_FIELDS, 'activities.investigate_step')
  checkCommonActivity(step, 'activities.investigate_step')
  checkInteger(step.maxSteps, 'activities.investigate_step.maxSteps', 1, MAX_INVESTIGATE_STEPS)
  checkPrompt(step.prompt, 'activities.investigate_step.prompt', INVESTIGATE_PROMPT_VARIABLES)

  const routeInvestigate = normalized.rules.routeInvestigate
  checkKeys(routeInvestigate, ROUTE_RULE_FIELDS, 'rules.routeInvestigate')
  if (routeInvestigate.type !== 'route') invalid("rules.routeInvestigate.type must be 'route'")
  checkString(routeInvestigate.source, 'rules.routeInvestigate.source', { required: true, max: 120 })
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(routeInvestigate.source)) {
    invalid('rules.routeInvestigate.source must be a dotted fact path like investigate.decision')
  }
  const actionNames = collectActionNames(normalized)
  checkRouteMapping(routeInvestigate.mapping, 'rules.routeInvestigate.mapping', actionNames, {
    definition: normalized,
    ruleName: 'routeInvestigate',
  })
  return definition
}
