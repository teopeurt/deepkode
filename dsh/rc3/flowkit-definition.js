// Pinned FlowKit workflow template and its handler registry version.
// The JSON file is the PORTABLE FlowKit definition (stages/actions/SLA).
// FLOWKIT_DEFINITION is the complete editable Deepkode template: that portable
// graph plus host activities (prompts/task types/model/limits) and declarative
// rules. compileWorkflowDefinition() strips activities/rules before startKernel
// so the generic executor only ever sees the portable definition.
//
// The template is editable (dsh/rc3/deepkode-flowkit.js getDefinition/saveDefinition/
// resetDefinition + /api/workflow-definition): validateWorkflowDefinition guards
// what may be persisted, and sanitizeWorkflowLayout reduces a saved canvas
// layout to node-id → finite x/y. Edits apply to NEW runs only — every run pins
// the COMPLETE authored template in workflow_runs.context_json at start.
import { readFileSync } from 'node:fs';
import {
  DEFAULT_WORKFLOW_ACTIVITIES,
  DEFAULT_WORKFLOW_RULES,
  compileWorkflowDefinition,
  validateWorkflowActivityRules,
} from './flowkit-template.js';

export { compileWorkflowDefinition };
export const FLOWKIT_PORTABLE_DEFINITION_JSON = readFileSync(
  new URL('./workflows/deepkode-engineering.flow.json', import.meta.url),
  'utf8',
);
/** Portable FlowKit definition JSON sent to the executor (no host-owned prompts). */
export const FLOWKIT_DEFINITION_JSON = FLOWKIT_PORTABLE_DEFINITION_JSON;
export const FLOWKIT_PORTABLE_DEFINITION = Object.freeze(JSON.parse(FLOWKIT_DEFINITION_JSON));
/** Complete editable Deepkode template: portable graph + host activities/rules. */
export const FLOWKIT_DEFINITION = Object.freeze({
  ...JSON.parse(FLOWKIT_DEFINITION_JSON),
  activities: JSON.parse(JSON.stringify(DEFAULT_WORKFLOW_ACTIVITIES)),
  rules: JSON.parse(JSON.stringify(DEFAULT_WORKFLOW_RULES)),
});
export const FLOWKIT_HANDLER_REGISTRY_VERSION = 'deepkode-v1';

// ---------- Definition validation ----------

/** Known activity handler refs the runtime resolves (registry deepkode-v1). */
const KNOWN_SYSTEM_REFS = new Set(['triage', 'assess_code']);
const KNOWN_RULE_REFS = new Set(['routeTriage', 'routeAssess', 'allTasksCompleted']);
const KNOWN_ORCHESTRATE_REFS = new Set(['engineering']);
const DEEPKODE_ENTRY_KINDS = new Set(['system', 'rule', 'orchestrate']);
const FLOW_STEP_KINDS = new Set(['system', 'ai', 'rule', 'orchestrate']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const definitionInvalid = (code, message) =>
  Object.assign(new Error(`invalid workflow definition: ${message}`), { code });

/**
 * Generic FlowKit structural validation. Accepts any definition id and any
 * handler refs; validates only the portable definition shape shared by FlowKit
 * and hosts (stages, entry steps, actions, SLA targets, initialStage).
 * Throws FLOWKIT_DEFINITION_INVALID on the first broken rule.
 */
export function validateFlowDefinitionStructure(def) {
  const fail = (message) => definitionInvalid('FLOWKIT_DEFINITION_INVALID', message);
  if (!isPlainObject(def)) throw fail('definition must be a plain object');
  if (typeof def.id !== 'string' || def.id.length === 0) throw fail('id must be a non-empty string');
  if (typeof def.version !== 'number' || !Number.isFinite(def.version) || def.version < 1) {
    throw fail('version must be a finite number >= 1');
  }
  if (typeof def.initialStage !== 'string' || def.initialStage.length === 0) {
    throw fail('initialStage must be a non-empty string');
  }
  if (!isPlainObject(def.stages)) throw fail('stages must be a plain object');
  const stageIds = Object.keys(def.stages);
  if (stageIds.length === 0) throw fail('stages must not be empty');
  if (!stageIds.includes(def.initialStage)) {
    throw fail(`initialStage '${def.initialStage}' is not a defined stage`);
  }
  for (const sid of stageIds) {
    const stage = def.stages[sid];
    if (!isPlainObject(stage)) throw fail(`stage '${sid}' must be a plain object`);
    const isFinal = stage.final === true;
    if (stage.steady !== undefined && typeof stage.steady !== 'boolean') {
      throw fail(`stage '${sid}': steady must be a boolean`);
    }
    if (stage.final !== undefined && typeof stage.final !== 'boolean') {
      throw fail(`stage '${sid}': final must be a boolean`);
    }
    const pendingRoleRaw = stage.pendingRole !== undefined ? stage.pendingRole : stage.pending_role;
    if (pendingRoleRaw !== undefined && pendingRoleRaw !== null
      && (typeof pendingRoleRaw !== 'string' || pendingRoleRaw.trim().length === 0)) {
      throw fail(`stage '${sid}': pendingRole must be a non-empty string or null`);
    }
    // A pendingRole stage with no entry steps parks for a human/role actor.
    const humanGate = typeof pendingRoleRaw === 'string' && pendingRoleRaw.trim().length > 0;
    // Entry steps (shape only; host handlers decide which refs/kinds exist)
    if (stage.entry !== undefined) {
      if (!Array.isArray(stage.entry)) {
        throw fail(`stage '${sid}': entry must be an array`);
      }
      if (stage.entry.length === 0 && !(humanGate && !isFinal)) {
        throw fail(`stage '${sid}': entry must be a non-empty array`);
      }
      for (const step of stage.entry) {
        if (!isPlainObject(step)) throw fail(`stage '${sid}': entry steps must be plain objects`);
        if (!FLOW_STEP_KINDS.has(step.kind)) {
          throw fail(`stage '${sid}': entry step kind '${String(step.kind)}' is not allowed (system|ai|rule|orchestrate)`);
        }
        if (typeof step.ref !== 'string' || step.ref.length === 0) {
          throw fail(`stage '${sid}': ${step.kind} entry step needs a non-empty ref`);
        }
        if (step.gate !== undefined && step.gate !== 'human' && step.gate !== 'auto') {
          throw fail(`stage '${sid}': ${step.kind} gate must be 'human' or 'auto'`);
        }
        if (step.decide !== undefined && (typeof step.decide !== 'string' || step.decide.length === 0)) {
          throw fail(`stage '${sid}': ${step.kind} decide must be a non-empty rule ref`);
        }
      }
    } else if (!isFinal && !humanGate) {
      throw fail(`stage '${sid}': non-final stage must define entry steps`);
    }
    // Actions
    if (stage.actions !== undefined) {
      if (!isPlainObject(stage.actions)) throw fail(`stage '${sid}': actions must be a plain object`);
      for (const [name, action] of Object.entries(stage.actions)) {
        validateActionShape(action, `stage '${sid}': action '${name}'`, stageIds);
      }
    } else if (!isFinal) {
      const hasGlobalActions = isPlainObject(def.actions) && Object.keys(def.actions).length > 0;
      if (!hasGlobalActions) throw fail(`stage '${sid}': non-final stage must define actions`);
    }
    // SLA
    if (stage.sla !== undefined) {
      if (!isPlainObject(stage.sla)) throw fail(`stage '${sid}': sla must be a plain object`);
      if (stage.sla.after !== undefined && (typeof stage.sla.after !== 'string' || stage.sla.after.length === 0)) {
        throw fail(`stage '${sid}': sla.after must be a non-empty string`);
      }
      if (stage.sla.escalate !== undefined) {
        if (!isPlainObject(stage.sla.escalate)) throw fail(`stage '${sid}': sla.escalate must be a plain object`);
        const action = stage.sla.escalate.action;
        if (typeof action !== 'string' || !isPlainObject(stage.actions) || !(action in stage.actions)) {
          throw fail(`stage '${sid}': sla escalate action '${String(action)}' is not a defined action of the stage`);
        }
      }
    }
  }
  if (def.actions !== undefined) {
    if (!isPlainObject(def.actions)) throw fail('actions must be a plain object');
    for (const [name, action] of Object.entries(def.actions)) {
      validateActionShape(action, `action '${name}'`, stageIds);
    }
  }
  return def;

  function validateActionShape(action, label, stageIds) {
    if (!isPlainObject(action)) throw fail(`${label} must be a plain object`);
    if (typeof action.to !== 'string' || !stageIds.includes(action.to)) {
      throw fail(`${label} targets unknown stage '${String(action.to)}'`);
    }
    if (action.kind !== undefined && (typeof action.kind !== 'string' || action.kind.length === 0)) {
      throw fail(`${label} kind must be a non-empty string`);
    }
    if (action.pendingRole !== undefined && action.pendingRole !== null
      && (typeof action.pendingRole !== 'string' || action.pendingRole.trim().length === 0)) {
      throw fail(`${label} pendingRole must be a non-empty string or null`);
    }
  }
}

/**
 * Deepkode workflow validation (compatibility surface): generic structure plus
 * the pinned handler catalog and template semantics. Error code and messages
 * remain WORKFLOW_DEFINITION_INVALID for the Deepkode service/API/tests.
 */
export function validateWorkflowDefinition(def) {
  const fail = (message) => definitionInvalid('WORKFLOW_DEFINITION_INVALID', message);
  // Re-run the generic structural checks with Deepkode's error code so callers
  // keeping WORKFLOW_DEFINITION_INVALID receive identical diagnostics.
  try {
    validateFlowDefinitionStructure(def);
  } catch (error) {
    throw fail(String(error?.message ?? error).replace(/^invalid workflow definition: /, ''));
  }
  for (const [sid, stage] of Object.entries(def.stages)) {
    if (!isPlainObject(stage) || !Array.isArray(stage.entry)) continue;
    for (const step of stage.entry) {
      if (!isPlainObject(step)) continue;
      if (!DEEPKODE_ENTRY_KINDS.has(step.kind)) {
        throw fail(`stage '${sid}': entry step kind '${String(step.kind)}' is not allowed (system|rule|orchestrate)`);
      }
      if (step.kind === 'system' && !KNOWN_SYSTEM_REFS.has(step.ref)) {
        throw fail(`stage '${sid}': unknown system handler ref '${step.ref}' (known: triage|assess_code)`);
      }
      if (step.kind === 'rule' && !KNOWN_RULE_REFS.has(step.ref)) {
        throw fail(`stage '${sid}': unknown rule ref '${step.ref}' (known: routeTriage|routeAssess|allTasksCompleted)`);
      }
      if (step.kind === 'orchestrate' && !KNOWN_ORCHESTRATE_REFS.has(step.ref)) {
        throw fail(`stage '${sid}': unknown orchestrate ref '${step.ref}' (known: engineering)`);
      }
      if (step.kind === 'orchestrate' && step.decide !== undefined
        && !(typeof step.decide === 'string' && KNOWN_RULE_REFS.has(step.decide))) {
        throw fail(`stage '${sid}': orchestrate decide must be a known rule ref (routeTriage|routeAssess|allTasksCompleted)`);
      }
    }
  }
  validateWorkflowActivityRules(def);
  return def;
}

// ---------- Action resolution (mirrors FlowKit Definition.action_definition) ----------

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Resolve an action from a stage-local declaration, otherwise from the
 * definition's global actions unless disabled on the stage. Returns null when
 * the action is not a legal choice for that stage.
 */
export function resolveWorkflowAction(definition, stageName, actionName) {
  if (!isPlainObject(definition) || typeof stageName !== 'string' || typeof actionName !== 'string') return null;
  const stage = isPlainObject(definition.stages) ? definition.stages[stageName] : null;
  if (!isPlainObject(stage) || stage.final === true) return null;
  if (isPlainObject(stage.actions) && hasOwn(stage.actions, actionName)) {
    const action = stage.actions[actionName];
    return isPlainObject(action) ? action : null;
  }
  const disabled = stage.disabledGlobalActions ?? stage.disabled_global_actions;
  if (Array.isArray(disabled) && disabled.includes(actionName)) return null;
  if (isPlainObject(definition.actions) && hasOwn(definition.actions, actionName)) {
    const action = definition.actions[actionName];
    return isPlainObject(action) ? action : null;
  }
  return null;
}

/** FlowKit treats an omitted action kind as "human"; only explicit kinds differ. */
export function isHumanWorkflowAction(action) {
  if (!isPlainObject(action)) return false;
  return action.kind === undefined || action.kind === null || action.kind === '' || action.kind === 'human';
}

// ---------- Layout sanitizer ----------

/**
 * Reduce a saved canvas layout to node-id → finite x/y. Anything else (missing
 * coordinates, NaN/Infinity, non-object entries, a non-object layout) is
 * dropped; valid entries are copied through unchanged.
 */
export function sanitizeWorkflowLayout(layout) {
  if (!isPlainObject(layout)) return {};
  const out = {};
  for (const [id, pos] of Object.entries(layout)) {
    if (!isPlainObject(pos)) continue;
    const { x, y } = pos;
    if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
      out[id] = { x, y };
    }
  }
  return out;
}
