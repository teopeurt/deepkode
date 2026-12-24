// Pure FlowKit graph builder for the generic workflow canvas
// (web/src/flowkit-canvas/FlowCanvas.tsx; tested by __tests__/flowkit-canvas-*.test.mjs
// and the Deepkode parity suite __tests__/workflow-graph.test.mjs).
// Dependency-free, no React imports, no host/API/store imports, no Deepkode
// strings: host semantics enter only through the optional `extension` object
// (classifyStage / expandStage / annotateEdge — see the spec's extension contract).
//
// Rendering rules (generic defaults):
//   - one node per stage (id = stage id, keeps saved layouts stable); final
//     stages become 'terminal' nodes with variant 'neutral' unless the host
//     extension classifies them success/failure — no regex on stage ids;
//   - entry metadata (refs joined ' + ', no kind prefix), pendingRole, steady,
//     SLA window and structural self-loop flag ride on node.data;
//   - action edges from stage.actions: source = the stage's exit node, target =
//     the target stage's entry node (extension expansion aware); a structural
//     self-loop (action.to === source stage) renders on dedicated right-side
//     loop handles when both ends land on the same visual node;
//   - SLA escalation annotates the referenced action edge label with ' · SLA';
//     it never invents an edge;
//   - saved layout positions win; the rest get a deterministic layered column
//     layout (longest-path relaxation from initialStage, loops ignored,
//     terminals stacked in the last column);
//   - global actions (definition.actions) are returned as descriptors for the
//     metadata panel, never drawn as edges.

import { isPlainObject, sanitizeLayout } from './schema.mjs';

/** node ids for the self-loop handles (rendered on the right side of the node) */
export const LOOP_SOURCE_HANDLE = 'fk-loop-src';
export const LOOP_TARGET_HANDLE = 'fk-loop-tgt';

export const LAYOUT_COL_W = 225;
export const LAYOUT_ROW_H = 170;

const entryRefsOf = (stage) =>
  Array.isArray(stage?.entry)
    ? stage.entry
        .map((s) => (isPlainObject(s) && typeof s.ref === 'string' ? s.ref : ''))
        .filter(Boolean)
        .join(' + ')
    : '';

const entryStepsOf = (stage) =>
  Array.isArray(stage?.entry)
    ? stage.entry
        .filter(isPlainObject)
        .map((s) => ({
          kind: typeof s.kind === 'string' ? s.kind : '',
          ref: typeof s.ref === 'string' ? s.ref : '',
        }))
    : [];

const slaWindowOf = (stage) =>
  isPlainObject(stage?.sla) && typeof stage.sla.after === 'string' ? stage.sla.after : null;

function warn(warnings, code, stageId, error) {
  warnings.push({ code, stageId, message: String(error?.message ?? error) });
}

/** Validate one extension expansion; returns an error message or null. */
function validateExpansion(exp, stageIds, expansions) {
  if (!isPlainObject(exp)) return 'expansion must be a plain object';
  if (!Array.isArray(exp.nodes) || exp.nodes.length === 0) return 'expansion.nodes must be a non-empty array';
  const ids = new Set();
  for (const n of exp.nodes) {
    if (!isPlainObject(n)) return 'expansion nodes must be plain objects';
    if (typeof n.id !== 'string' || n.id.length === 0) return 'expansion node ids must be non-empty strings';
    if (typeof n.title !== 'string' || n.title.length === 0) return `expansion node '${n.id}' needs a non-empty title`;
    if (ids.has(n.id)) return `duplicate expansion node id '${n.id}'`;
    if (stageIds.has(n.id)) return `expansion node id '${n.id}' collides with a stage id`;
    for (const other of expansions.values()) {
      if (other.nodes.some((m) => m.id === n.id)) return `expansion node id '${n.id}' collides with another expansion`;
    }
    ids.add(n.id);
  }
  if (typeof exp.entryNodeId !== 'string' || !ids.has(exp.entryNodeId)) {
    return 'expansion.entryNodeId must reference one of its nodes';
  }
  if (typeof exp.exitNodeId !== 'string' || !ids.has(exp.exitNodeId)) {
    return 'expansion.exitNodeId must reference one of its nodes';
  }
  if (exp.edges !== undefined) {
    if (!Array.isArray(exp.edges)) return 'expansion.edges must be an array';
    for (const e of exp.edges) {
      if (
        !isPlainObject(e)
        || typeof e.id !== 'string' || e.id.length === 0
        || typeof e.source !== 'string' || e.source.length === 0
        || typeof e.target !== 'string' || e.target.length === 0
      ) {
        return 'expansion edges must be plain objects with non-empty id/source/target';
      }
    }
  }
  return null;
}

/**
 * Build the React Flow graph from a FlowKit definition.
 *   buildFlowGraph(definition, { layout?, extension? })
 *     -> { nodes, edges, globalActions, warnings }
 * Node: { id, type: 'stage'|'phase'|'extension'|'terminal', position, data }
 * Edge: { id, source, target, sourceHandle?, targetHandle?, label?, kind, data }
 *   kind: 'flow' | 'loop' | 'failure' | 'phase' | 'extension'
 */
export function buildFlowGraph(definition, { layout, extension } = {}) {
  const warnings = [];
  const def = isPlainObject(definition) ? definition : {};
  const stages = isPlainObject(def.stages) ? def.stages : {};
  const ext = isPlainObject(extension) ? extension : null;
  const saved = sanitizeLayout(layout);
  const stageIds = new Set(Object.keys(stages).filter((sid) => isPlainObject(stages[sid])));

  // ---------- extension.classifyStage (visual variant/label; default neutral) ----------
  const classifyStage = (sid, stage) => {
    const result = { variant: stage.final === true ? 'neutral' : null, label: null };
    if (ext && typeof ext.classifyStage === 'function') {
      try {
        const r = ext.classifyStage(sid, stage, definition);
        if (isPlainObject(r)) {
          if (typeof r.variant === 'string' && r.variant) result.variant = r.variant;
          if (typeof r.label === 'string' && r.label) result.label = r.label;
        }
      } catch (error) {
        warn(warnings, 'FLOWKIT_CLASSIFY_FAILED', sid, error);
      }
    }
    return result;
  };

  // ---------- extension.expandStage (stage -> subflow nodes/edges) ----------
  const expansions = new Map();
  if (ext && typeof ext.expandStage === 'function') {
    for (const sid of stageIds) {
      let exp = null;
      try {
        exp = ext.expandStage(sid, stages[sid], definition) ?? null;
      } catch (error) {
        warn(warnings, 'FLOWKIT_EXPANSION_FAILED', sid, error);
        exp = null;
      }
      if (!exp) continue;
      const problem = validateExpansion(exp, stageIds, expansions);
      if (problem) {
        warnings.push({ code: 'FLOWKIT_EXPANSION_INVALID', stageId: sid, message: problem });
        continue;
      }
      expansions.set(sid, exp);
    }
  }
  const entryNodeOf = (sid) => expansions.get(sid)?.entryNodeId ?? sid;
  const exitNodeOf = (sid) => expansions.get(sid)?.exitNodeId ?? sid;

  // ---------- nodes ----------
  const nodes = [];
  const terminalVariant = new Map(); // final stage id -> variant (for failure edges)
  for (const sid of stageIds) {
    const stage = stages[sid];
    const terminal = stage.final === true;
    const cls = classifyStage(sid, stage);

    const common = {};
    const entry = entryRefsOf(stage);
    if (entry) common.entry = entry;
    const steps = entryStepsOf(stage);
    if (steps.length > 0) common.entrySteps = steps;
    if (typeof stage.pendingRole === 'string' && stage.pendingRole) common.pendingRole = stage.pendingRole;
    if (stage.steady === true) common.steady = true;
    const sla = slaWindowOf(stage);
    if (sla) common.sla = sla;

    if (terminal) {
      const variant = cls.variant ?? 'neutral';
      terminalVariant.set(sid, variant);
      nodes.push({
        id: sid,
        type: 'terminal',
        position: { x: 0, y: 0 },
        data: { title: cls.label ?? sid, stageId: sid, variant },
      });
    } else if (expansions.has(sid)) {
      const exp = expansions.get(sid);
      for (const n of exp.nodes) {
        const extra = isPlainObject(n.data) ? n.data : {};
        const data = {
          ...common,
          ...extra,
          title: n.title,
          stageId: sid,
          group: typeof extra.group === 'string' && extra.group ? extra.group : sid,
        };
        if (n.subtitle !== undefined) data.subtitle = n.subtitle;
        if (Array.isArray(n.badges) && n.badges.length > 0) data.badges = [...n.badges];
        if (n.id === exp.entryNodeId) data.entryNode = true;
        if (n.id === exp.exitNodeId) data.exitNode = true;
        nodes.push({
          id: n.id,
          type: n.kind === 'extension' ? 'extension' : 'phase',
          position: { x: 0, y: 0 },
          data,
        });
      }
    } else {
      const loop = isPlainObject(stage.actions)
        && Object.values(stage.actions).some((a) => isPlainObject(a) && a.to === sid);
      const data = { title: cls.label ?? sid, stageId: sid, ...common };
      if (loop) data.loop = true;
      nodes.push({ id: sid, type: 'stage', position: { x: 0, y: 0 }, data });
    }
  }

  // ---------- edges ----------
  const edges = [];
  for (const sid of stageIds) {
    const stage = stages[sid];
    if (!isPlainObject(stage.actions)) continue;
    for (const [name, action] of Object.entries(stage.actions)) {
      if (!isPlainObject(action) || typeof action.to !== 'string' || !stageIds.has(action.to)) continue;
      const isLoop = action.to === sid;
      const source = exitNodeOf(sid);
      const target = entryNodeOf(action.to);
      const sameNode = source === target;
      const failure = !isLoop
        && stages[action.to]?.final === true
        && terminalVariant.get(action.to) === 'failure';
      const edge = {
        id: `e-${sid}-${name}`,
        source,
        target,
        ...(sameNode ? { sourceHandle: LOOP_SOURCE_HANDLE, targetHandle: LOOP_TARGET_HANDLE } : {}),
        label: isLoop ? `${name} · loop` : name,
        kind: isLoop ? 'loop' : failure ? 'failure' : 'flow',
        data: { fromStageId: sid, actionName: name },
      };
      if (ext && typeof ext.annotateEdge === 'function') {
        try {
          const patch = ext.annotateEdge(edge, { fromStageId: sid, actionName: name, action, definition });
          if (isPlainObject(patch)) Object.assign(edge, patch);
        } catch (error) {
          warn(warnings, 'FLOWKIT_ANNOTATE_FAILED', sid, error);
        }
      }
      edges.push(edge);
    }
  }
  // SLA escalation augments the referenced action's edge label (same wire, one edge)
  for (const sid of stageIds) {
    const stage = stages[sid];
    const slaAction = isPlainObject(stage?.sla?.escalate) && typeof stage.sla.escalate.action === 'string'
      ? stage.sla.escalate.action
      : null;
    if (!slaAction) continue;
    const edge = edges.find((e) => e.id === `e-${sid}-${slaAction}`);
    if (edge) edge.label = `${edge.label} · SLA`;
  }
  // Extension phase/subflow chain edges
  for (const exp of expansions.values()) {
    for (const e of exp.edges ?? []) {
      const extraData = isPlainObject(e.data) ? e.data : {};
      edges.push({ kind: 'phase', ...e, data: extraData });
    }
  }

  // ---------- global actions (metadata descriptors, never edges) ----------
  const globalActions = [];
  if (isPlainObject(def.actions)) {
    for (const [name, action] of Object.entries(def.actions)) {
      if (!isPlainObject(action) || typeof action.to !== 'string' || !stageIds.has(action.to)) continue;
      globalActions.push({ name, to: action.to, action });
    }
  }

  applyLayout(nodes, stages, def, saved, stageIds, expansions);
  return { nodes, edges, globalActions, warnings };
}

/** Saved positions win; the rest get the deterministic layered column layout. */
function applyLayout(nodes, stages, definition, saved, stageIds, expansions) {
  const entryNodeOf = (sid) => expansions.get(sid)?.entryNodeId ?? sid;
  const exitNodeOf = (sid) => expansions.get(sid)?.exitNodeId ?? sid;

  // Saved positions first (node-id → finite x/y only)
  const laidOut = new Set();
  for (const node of nodes) {
    const pos = saved[node.id];
    if (pos) {
      node.position = { x: pos.x, y: pos.y };
      laidOut.add(node.id);
    }
  }
  // Default positions: node-level column relaxation over flow edges
  const col = new Map();
  const initial = typeof definition?.initialStage === 'string' ? definition.initialStage : null;
  if (initial && stageIds.has(initial)) {
    const start = entryNodeOf(initial);
    if (nodes.some((n) => n.id === start)) col.set(start, 0);
  }
  // Relax over action edges + extension subflow edges until fixpoint (loops ignored)
  const propagation = [];
  for (const sid of stageIds) {
    const stage = stages[sid];
    if (isPlainObject(stage.actions)) {
      for (const action of Object.values(stage.actions)) {
        if (!isPlainObject(action) || typeof action.to !== 'string' || !stageIds.has(action.to) || action.to === sid) continue;
        propagation.push([exitNodeOf(sid), entryNodeOf(action.to)]);
      }
    }
    if (expansions.has(sid)) {
      for (const e of expansions.get(sid).edges ?? []) propagation.push([e.source, e.target]);
    }
  }
  let changed = true;
  let guard = 0;
  while (changed && guard < 16) {
    changed = false;
    guard += 1;
    for (const [from, to] of propagation) {
      if (!col.has(from)) continue;
      const next = col.get(from) + 1;
      if (!col.has(to) || col.get(to) < next) {
        col.set(to, next);
        changed = true;
      }
    }
  }
  // Nodes the flow never reaches (or without an initialStage) trail the last column
  let maxCol = Math.max(-1, ...[...col.values()]);
  for (const node of nodes) {
    if (!col.has(node.id)) {
      maxCol += 1;
      col.set(node.id, maxCol);
    }
  }
  const lastCol = Math.max(...nodes.map((n) => col.get(n.id) ?? 0));
  // Terminal stages share the last column (terminals side by side at the end)
  for (const node of nodes) {
    if (node.type === 'terminal') col.set(node.id, lastCol);
  }
  const columns = new Map();
  for (const node of nodes) {
    if (laidOut.has(node.id)) continue;
    const c = col.get(node.id) ?? 0;
    columns.set(c, [...(columns.get(c) ?? []), node]);
  }
  for (const [c, colNodes] of columns) {
    const ordered = [
      ...colNodes.filter((n) => n.type !== 'terminal' && n.data?.variant !== 'failure'),
      ...colNodes.filter((n) => n.type === 'terminal' || n.data?.variant === 'failure'),
    ];
    ordered.forEach((node, i) => {
      node.position = { x: c * LAYOUT_COL_W, y: (i - (ordered.length - 1) / 2) * LAYOUT_ROW_H };
    });
  }
}
