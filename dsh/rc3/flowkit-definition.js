// Pinned FlowKit workflow definition (Spec §4) and its handler registry version.
// The workflow service sends FLOWKIT_DEFINITION_JSON unchanged on the wire;
// FLOWKIT_DEFINITION is a frozen read-only copy for checks and never mutated.
//
// The definition is also an editable template (dsh/rc3/deepkode-flowkit.js
// getDefinition/saveDefinition/resetDefinition + /api/workflow-definition):
// validateWorkflowDefinition guards what may be persisted, and
// sanitizeWorkflowLayout reduces a saved canvas layout to node-id → finite x/y.
// Edits apply to NEW runs only — every run pins the definition JSON it started
// with (startWorkflow sends the active stored JSON, falling back to the pinned
// default below, whose JSON is exactly Spec §4).
import { readFileSync } from 'node:fs';

export const FLOWKIT_DEFINITION_JSON = readFileSync(
  new URL('./workflows/deepkode-engineering.flow.json', import.meta.url),
  'utf8',
);
export const FLOWKIT_DEFINITION = Object.freeze(JSON.parse(FLOWKIT_DEFINITION_JSON));
export const FLOWKIT_HANDLER_REGISTRY_VERSION = 'deepkode-v1';

// ---------- Definition validation ----------

/** Known activity handler refs the runtime resolves (registry deepkode-v1). */
const KNOWN_SYSTEM_REFS = new Set(['triage', 'assess_code']);
const KNOWN_RULE_REFS = new Set(['routeTriage', 'routeAssess', 'allTasksCompleted']);
const KNOWN_ORCHESTRATE_REFS = new Set(['engineering']);
const ENTRY_KINDS = new Set(['system', 'rule', 'orchestrate']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const definitionInvalid = (message) =>
  Object.assign(new Error(`invalid workflow definition: ${message}`), {
    code: 'WORKFLOW_DEFINITION_INVALID',
  });

/**
 * Validate an editable workflow definition (Spec §4 shape). Throws an Error
 * with code WORKFLOW_DEFINITION_INVALID on the first broken rule; returns the
 * definition unchanged when valid.
 *   - plain object with non-empty string id, finite number version >= 1,
 *     non-empty stages map, and initialStage naming a stage
 *   - non-final stages carry non-empty entry steps (kind system|rule|orchestrate
 *     with a known handler ref for the kind; orchestrate may pin decide to a
 *     known rule ref)
 *   - actions are plain objects whose `to` targets an existing stage
 *   - sla.escalate.action must reference a defined action of the same stage
 */
export function validateWorkflowDefinition(def) {
  if (!isPlainObject(def)) throw definitionInvalid('definition must be a plain object');
  if (typeof def.id !== 'string' || def.id.length === 0) throw definitionInvalid('id must be a non-empty string');
  if (typeof def.version !== 'number' || !Number.isFinite(def.version) || def.version < 1) {
    throw definitionInvalid('version must be a finite number >= 1');
  }
  if (typeof def.initialStage !== 'string' || def.initialStage.length === 0) {
    throw definitionInvalid('initialStage must be a non-empty string');
  }
  if (!isPlainObject(def.stages)) throw definitionInvalid('stages must be a plain object');
  const stageIds = Object.keys(def.stages);
  if (stageIds.length === 0) throw definitionInvalid('stages must not be empty');
  if (!stageIds.includes(def.initialStage)) {
    throw definitionInvalid(`initialStage '${def.initialStage}' is not a defined stage`);
  }
  for (const sid of stageIds) {
    const stage = def.stages[sid];
    if (!isPlainObject(stage)) throw definitionInvalid(`stage '${sid}' must be a plain object`);
    const isFinal = stage.final === true;
    if (stage.steady !== undefined && typeof stage.steady !== 'boolean') {
      throw definitionInvalid(`stage '${sid}': steady must be a boolean`);
    }
    if (stage.final !== undefined && typeof stage.final !== 'boolean') {
      throw definitionInvalid(`stage '${sid}': final must be a boolean`);
    }
    // Entry steps
    if (stage.entry !== undefined) {
      if (!Array.isArray(stage.entry) || stage.entry.length === 0) {
        throw definitionInvalid(`stage '${sid}': entry must be a non-empty array`);
      }
      for (const step of stage.entry) {
        if (!isPlainObject(step)) throw definitionInvalid(`stage '${sid}': entry steps must be plain objects`);
        if (!ENTRY_KINDS.has(step.kind)) {
          throw definitionInvalid(`stage '${sid}': entry step kind '${String(step.kind)}' is not allowed (system|rule|orchestrate)`);
        }
        if (typeof step.ref !== 'string' || step.ref.length === 0) {
          throw definitionInvalid(`stage '${sid}': ${step.kind} entry step needs a non-empty ref`);
        }
        if (step.kind === 'system' && !KNOWN_SYSTEM_REFS.has(step.ref)) {
          throw definitionInvalid(`stage '${sid}': unknown system handler ref '${step.ref}' (known: triage|assess_code)`);
        }
        if (step.kind === 'rule' && !KNOWN_RULE_REFS.has(step.ref)) {
          throw definitionInvalid(`stage '${sid}': unknown rule ref '${step.ref}' (known: routeTriage|routeAssess|allTasksCompleted)`);
        }
        if (step.kind === 'orchestrate' && !KNOWN_ORCHESTRATE_REFS.has(step.ref)) {
          throw definitionInvalid(`stage '${sid}': unknown orchestrate ref '${step.ref}' (known: engineering)`);
        }
        if (step.kind === 'orchestrate' && step.decide !== undefined
          && !(typeof step.decide === 'string' && KNOWN_RULE_REFS.has(step.decide))) {
          throw definitionInvalid(`stage '${sid}': orchestrate decide must be a known rule ref (routeTriage|routeAssess|allTasksCompleted)`);
        }
      }
    } else if (!isFinal) {
      throw definitionInvalid(`stage '${sid}': non-final stage must define entry steps`);
    }
    // Actions
    if (stage.actions !== undefined) {
      if (!isPlainObject(stage.actions)) throw definitionInvalid(`stage '${sid}': actions must be a plain object`);
      for (const [name, action] of Object.entries(stage.actions)) {
        if (!isPlainObject(action)) throw definitionInvalid(`stage '${sid}': action '${name}' must be a plain object`);
        if (typeof action.to !== 'string' || !stageIds.includes(action.to)) {
          throw definitionInvalid(`stage '${sid}': action '${name}' targets unknown stage '${String(action.to)}'`);
        }
        if (action.kind !== undefined && (typeof action.kind !== 'string' || action.kind.length === 0)) {
          throw definitionInvalid(`stage '${sid}': action '${name}' kind must be a non-empty string`);
        }
      }
    } else if (!isFinal) {
      throw definitionInvalid(`stage '${sid}': non-final stage must define actions`);
    }
    // SLA
    if (stage.sla !== undefined) {
      if (!isPlainObject(stage.sla)) throw definitionInvalid(`stage '${sid}': sla must be a plain object`);
      if (stage.sla.after !== undefined && (typeof stage.sla.after !== 'string' || stage.sla.after.length === 0)) {
        throw definitionInvalid(`stage '${sid}': sla.after must be a non-empty string`);
      }
      if (stage.sla.escalate !== undefined) {
        if (!isPlainObject(stage.sla.escalate)) throw definitionInvalid(`stage '${sid}': sla.escalate must be a plain object`);
        const action = stage.sla.escalate.action;
        if (typeof action !== 'string' || !isPlainObject(stage.actions) || !(action in stage.actions)) {
          throw definitionInvalid(`stage '${sid}': sla escalate action '${String(action)}' is not a defined action of the stage`);
        }
      }
    }
  }
  return def;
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
