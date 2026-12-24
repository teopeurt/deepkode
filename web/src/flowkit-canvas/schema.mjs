// Pure FlowKit definition validation + layout sanitizer for the generic canvas
// (web/src/flowkit-canvas/). Host-agnostic: no Deepkode strings, no allow-lists
// beyond non-empty strings — hosts (e.g. dsh/rc3/flowkit-definition.js) layer
// their own handler-registry checks on top. Node-testable, no React imports.
//
// Contract:
//   validateFlowDefinitionStructure(def) -> def          (throws on first broken rule)
//   sanitizeLayout(layout) -> { nodeId: { x, y } }       (finite entries only)

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function flowkitInvalid(message) {
  return Object.assign(new Error(`invalid flow definition: ${message}`), {
    code: 'FLOWKIT_DEFINITION_INVALID',
  });
}

/**
 * Generic structural validation of a FlowKit FlowDefinition. Accepts ANY
 * definition id, stage ids, step kinds and handler refs; validates only the
 * portable shape (id/version/initialStage/stages, entry steps, actions, SLA,
 * global actions, non-final stage requirements). Returns def on success and
 * throws Error{code:'FLOWKIT_DEFINITION_INVALID'} on the first broken rule.
 */
export function validateFlowDefinitionStructure(def) {
  const fail = (message) => {
    throw flowkitInvalid(message);
  };
  if (!isPlainObject(def)) fail('definition must be a plain object');
  if (typeof def.id !== 'string' || def.id.length === 0) fail('id must be a non-empty string');
  if (typeof def.version !== 'number' || !Number.isFinite(def.version) || def.version < 1) {
    fail('version must be a finite number >= 1');
  }
  if (typeof def.initialStage !== 'string' || def.initialStage.length === 0) {
    fail('initialStage must be a non-empty string');
  }
  if (!isPlainObject(def.stages)) fail('stages must be a plain object');
  const stageIds = Object.keys(def.stages);
  if (stageIds.length === 0) fail('stages must not be empty');
  if (!stageIds.includes(def.initialStage)) {
    fail(`initialStage '${def.initialStage}' is not a defined stage`);
  }

  const checkAction = (owner, name, action, context) => {
    if (!isPlainObject(action)) fail(`${context}: action '${name}' must be a plain object`);
    if (typeof action.to !== 'string' || !stageIds.includes(action.to)) {
      fail(`${context}: action '${name}' targets unknown stage '${String(action.to)}'`);
    }
    if (action.kind !== undefined && (typeof action.kind !== 'string' || action.kind.length === 0)) {
      fail(`${context}: action '${name}' kind must be a non-empty string`);
    }
    void owner;
  };

  for (const sid of stageIds) {
    const stage = def.stages[sid];
    if (!isPlainObject(stage)) fail(`stage '${sid}' must be a plain object`);
    const isFinal = stage.final === true;
    if (stage.steady !== undefined && typeof stage.steady !== 'boolean') {
      fail(`stage '${sid}': steady must be a boolean`);
    }
    if (stage.final !== undefined && typeof stage.final !== 'boolean') {
      fail(`stage '${sid}': final must be a boolean`);
    }
    // Entry steps (shape only; hosts decide which refs/kinds exist)
    if (stage.entry !== undefined) {
      if (!Array.isArray(stage.entry) || stage.entry.length === 0) {
        fail(`stage '${sid}': entry must be a non-empty array`);
      }
      for (const step of stage.entry) {
        if (!isPlainObject(step)) fail(`stage '${sid}': entry steps must be plain objects`);
        if (typeof step.kind !== 'string' || step.kind.length === 0) {
          fail(`stage '${sid}': entry step kind must be a non-empty string`);
        }
        if (typeof step.ref !== 'string' || step.ref.length === 0) {
          fail(`stage '${sid}': entry step '${String(step.kind)}' needs a non-empty ref`);
        }
        if (step.gate !== undefined && step.gate !== 'human' && step.gate !== 'auto') {
          fail(`stage '${sid}': entry step gate must be 'human' or 'auto'`);
        }
        if (step.decide !== undefined && (typeof step.decide !== 'string' || step.decide.length === 0)) {
          fail(`stage '${sid}': entry step decide must be a non-empty rule ref`);
        }
      }
    } else if (!isFinal) {
      fail(`stage '${sid}': non-final stage must define entry steps`);
    }
    // Actions
    if (stage.actions !== undefined) {
      if (!isPlainObject(stage.actions)) fail(`stage '${sid}': actions must be a plain object`);
      for (const [name, action] of Object.entries(stage.actions)) {
        checkAction(stage, name, action, `stage '${sid}'`);
      }
    } else if (!isFinal) {
      fail(`stage '${sid}': non-final stage must define actions`);
    }
    // SLA
    if (stage.sla !== undefined) {
      if (!isPlainObject(stage.sla)) fail(`stage '${sid}': sla must be a plain object`);
      if (stage.sla.after !== undefined && (typeof stage.sla.after !== 'string' || stage.sla.after.length === 0)) {
        fail(`stage '${sid}': sla.after must be a non-empty string`);
      }
      if (stage.sla.escalate !== undefined) {
        if (!isPlainObject(stage.sla.escalate)) fail(`stage '${sid}': sla.escalate must be a plain object`);
        const action = stage.sla.escalate.action;
        if (
          typeof action !== 'string'
          || !isPlainObject(stage.actions)
          || !(action in stage.actions)
        ) {
          fail(`stage '${sid}': sla escalate action '${String(action)}' is not a defined action of the stage`);
        }
      }
    }
  }

  // Global actions (available from any non-final stage)
  if (def.actions !== undefined) {
    if (!isPlainObject(def.actions)) fail('actions must be a plain object');
    for (const [name, action] of Object.entries(def.actions)) {
      checkAction(def, name, action, 'global actions');
    }
  }
  return def;
}

/**
 * Reduce a saved canvas layout to node-id → finite x/y. Anything else (missing
 * coordinates, NaN/Infinity, non-object entries, a non-object layout) is
 * dropped; valid entries are copied through unchanged.
 */
export function sanitizeLayout(layout) {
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
