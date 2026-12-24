// Pure React Flow graph builder for the editable workflow definition template
// (semantic flow the user sees; consumed by views/WorkflowView.tsx and tested by
// __tests__/workflow-graph.test.mjs — dependency-free, no React imports).
//
// Rendering rules (derived from the definition, so renamed stage ids/targets
// keep working):
//   - triage/assess-style stages → one 'stage' node (assess carries a self-loop
//     edge with a bounded-loop label and two right-side handles)
//   - an orchestrate stage (execute) → three 'phase' nodes plan/branches/
//     synthesize chained left-to-right; stage actions map from the synthesize
//     phase (the stage's exit node)
//   - final stages (done/failed) → 'terminal' nodes; action edges into them are
//     failure edges (reject/block/fail, incl. the SLA escalation, which
//     augments the referenced action's label)
//   - saved layout positions win over the default left-to-right column layout;
//     invalid layout entries are ignored

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const PHASES = ['plan', 'branches', 'synthesize'];

/** node ids for the self-loop handles (rendered on the right side of the node) */
export const LOOP_SOURCE_HANDLE = 'wf-loop-src';
export const LOOP_TARGET_HANDLE = 'wf-loop-tgt';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

const orchestrateOf = (stage) =>
  isPlainObject(stage) && Array.isArray(stage.entry)
    ? stage.entry.find((s) => isPlainObject(s) && s.kind === 'orchestrate' && typeof s.ref === 'string') ?? null
    : null;

const entryLabel = (stage) =>
  Array.isArray(stage?.entry)
    ? stage.entry
        .map((s) => (isPlainObject(s) && typeof s.ref === 'string' ? s.ref : ''))
        .filter(Boolean)
        .join(' + ')
    : '';

const slaLabel = (stage) =>
  isPlainObject(stage?.sla) && typeof stage.sla.after === 'string' ? stage.sla.after : '';

/** First-rendered node id of a stage (phase entry for orchestrate stages). */
const stageEntryNode = (stageId, stages) =>
  orchestrateOf(stages[stageId]) ? `${stageId}:plan` : stageId;

/** Last-rendered node id of a stage (synthesize phase for orchestrate stages). */
const stageExitNode = (stageId, stages) =>
  orchestrateOf(stages[stageId]) ? `${stageId}:synthesize` : stageId;

/**
 * Build React Flow nodes/edges from a definition.
 *   buildWorkflowGraph(definition, { layout? }) -> { nodes, edges }
 * Node: { id, type: 'stage'|'phase'|'terminal', position, data }
 * Edge: { id, source, target, sourceHandle?, targetHandle?, label?, kind }
 *   kind: 'flow' | 'loop' | 'failure' | 'phase'
 */
export function buildWorkflowGraph(definition, { layout } = {}) {
  const stages = isPlainObject(definition?.stages) ? definition.stages : {};
  const cleanLayout = isPlainObject(layout) ? layout : {};
  const nodes = [];
  for (const [sid, stage] of Object.entries(stages)) {
    if (!isPlainObject(stage)) continue;
    const orchestrate = orchestrateOf(stage);
    const terminal = stage.final === true;
    if (terminal) {
      const variant = /fail|cancel/i.test(sid) ? 'failure' : 'success';
      nodes.push({
        id: sid,
        type: 'terminal',
        position: { x: 0, y: 0 },
        data: { title: sid, stageId: sid, variant },
      });
    } else if (orchestrate) {
      PHASES.forEach((phase, index) => {
        nodes.push({
          id: `${sid}:${phase}`,
          type: 'phase',
          position: { x: 0, y: 0 },
          data: { title: phase, group: sid, stageId: sid, index, entry: entryLabel(stage) },
        });
      });
    } else {
      const loop = isPlainObject(stage.actions) && Object.values(stage.actions).some(
        (a) => isPlainObject(a) && a.to === sid,
      );
      nodes.push({
        id: sid,
        type: 'stage',
        position: { x: 0, y: 0 },
        data: { title: sid, stageId: sid, entry: entryLabel(stage), sla: slaLabel(stage), loop },
      });
    }
  }

  const edges = [];
  const failureVariant = (sid) => {
    const stage = stages[sid];
    return isPlainObject(stage) && stage.final === true && /fail|cancel|error/i.test(sid);
  };
  // Stage action edges (source = the stage's exit node; loops stay on the stage node)
  for (const [sid, stage] of Object.entries(stages)) {
    if (!isPlainObject(stage) || !isPlainObject(stage.actions)) continue;
    for (const [name, action] of Object.entries(stage.actions)) {
      if (!isPlainObject(action) || typeof action.to !== 'string' || !stages[action.to]) continue;
      const isLoop = action.to === sid;
      const failure = !isLoop && failureVariant(action.to);
      edges.push({
        id: `e-${sid}-${name}`,
        source: stageExitNode(sid, stages),
        target: isLoop ? sid : stageEntryNode(action.to, stages),
        ...(isLoop ? { sourceHandle: LOOP_SOURCE_HANDLE, targetHandle: LOOP_TARGET_HANDLE } : {}),
        label: isLoop ? `${name} · bounded loop` : name,
        kind: isLoop ? 'loop' : failure ? 'failure' : 'flow',
      });
    }
  }
  // SLA escalation augments the referenced action's edge label (same wire, one edge)
  for (const [sid, stage] of Object.entries(stages)) {
    const slaAction = isPlainObject(stage?.sla?.escalate) && typeof stage.sla.escalate.action === 'string'
      ? stage.sla.escalate.action
      : null;
    if (!slaAction) continue;
    const edge = edges.find((e) => e.id === `e-${sid}-${slaAction}`);
    if (edge) edge.label = `${edge.label} · SLA`;
  }
  // Orchestrate phase chain edges
  for (const [sid, stage] of Object.entries(stages)) {
    if (!orchestrateOf(stage)) continue;
    for (let i = 0; i + 1 < PHASES.length; i++) {
      edges.push({
        id: `e-${sid}-phase-${PHASES[i]}`,
        source: `${sid}:${PHASES[i]}`,
        target: `${sid}:${PHASES[i + 1]}`,
        kind: 'phase',
      });
    }
  }

  applyLayout(nodes, stages, definition, cleanLayout);
  return { nodes, edges };
}

/** Left-to-right column layout, overridden by valid saved positions. */
function applyLayout(nodes, stages, definition, cleanLayout) {
  // Saved positions first (node-id → finite x/y only)
  const laidOut = new Set();
  for (const node of nodes) {
    const pos = cleanLayout[node.id];
    if (isPlainObject(pos) && finite(pos.x) && finite(pos.y)) {
      node.position = { x: pos.x, y: pos.y };
      laidOut.add(node.id);
    }
  }
  // Default positions for the rest: node-level column relaxation over flow edges
  const col = new Map();
  const initial = definition?.initialStage;
  if (typeof initial === 'string' && stages[initial]) {
    const start = stageEntryNode(initial, stages);
    if (nodes.some((n) => n.id === start)) col.set(start, 0);
  }
  // Relax over action edges + phase chains until fixpoint (loop edges ignored)
  const propagation = [];
  for (const [sid, stage] of Object.entries(stages)) {
    if (!isPlainObject(stage) || !isPlainObject(stage.actions)) continue;
    for (const action of Object.values(stage.actions)) {
      if (!isPlainObject(action) || typeof action.to !== 'string' || !stages[action.to] || action.to === sid) continue;
      propagation.push([stageExitNode(sid, stages), stageEntryNode(action.to, stages)]);
    }
    if (orchestrateOf(stage)) {
      for (let i = 0; i + 1 < PHASES.length; i++) {
        propagation.push([`${sid}:${PHASES[i]}`, `${sid}:${PHASES[i + 1]}`]);
      }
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
  // Terminal stages share the last column (done/failed side by side at the end)
  for (const node of nodes) {
    if (node.type === 'terminal') col.set(node.id, lastCol);
  }
  const columns = new Map();
  for (const node of nodes) {
    if (laidOut.has(node.id)) continue;
    const c = col.get(node.id) ?? 0;
    columns.set(c, [...(columns.get(c) ?? []), node]);
  }
  const COL_W = 225;
  const ROW_H = 170;
  for (const [c, colNodes] of columns) {
    const ordered = [
      ...colNodes.filter((n) => n.type !== 'terminal' && n.data?.variant !== 'failure'),
      ...colNodes.filter((n) => n.type === 'terminal' || n.data?.variant === 'failure'),
    ];
    ordered.forEach((node, i) => {
      node.position = { x: c * COL_W, y: (i - (ordered.length - 1) / 2) * ROW_H };
    });
  }
}

/**
 * Status highlighting: mark the active stage's nodes/edges given the latest
 * workflow run's stage/status (from the workflow card summary in useProjection).
 *   highlightWorkflowGraph(nodes, edges, stage?, status?) -> { nodes, edges }
 *   node.data.highlight: 'active' | null; edge style carries the CSS var stroke.
 */
export function highlightWorkflowGraph(nodes, edges, stage, status) {
  const s = typeof stage === 'string' && stage ? stage : null;
  const failed = typeof status === 'string' && /fail|error|abort/i.test(status);
  const completed = typeof status === 'string' && /complet|succeed|^done$/i.test(status);
  const cancelled = typeof status === 'string' && /cancel/i.test(status);
  const activeIds = new Set();
  for (const n of nodes) {
    if (!s) break;
    const data = n?.data ?? {};
    if (failed && data.variant === 'failure') activeIds.add(n.id);
    else if (completed && data.variant === 'success') activeIds.add(n.id);
    else if (cancelled && data.variant === 'failure') activeIds.add(n.id);
    else if (data.stageId === s) activeIds.add(n.id);
  }
  const outNodes = nodes.map((n) => ({
    ...n,
    data: { ...n.data, highlight: activeIds.has(n.id) ? 'active' : null },
  }));
  const outEdges = edges.map((e) => {
    const active = activeIds.has(e.source) || activeIds.has(e.target);
    return { ...e, data: { ...(e.data ?? {}), highlight: active ? 'active' : null } };
  });
  return { nodes: outNodes, edges: outEdges };
}

/**
 * Extract a human-readable failure reason from a workflow run snapshot:
 * prefers the kernel_failed history entry's data message (executor history),
 * then the run's top-level error string. Returns null when the run did not fail.
 */
export function failureReasonOf(run) {
  if (!isPlainObject(run)) return null;
  const histories = [run.history, run.events, run.projections?.history].filter(Array.isArray);
  for (const history of histories) {
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i];
      if (!isPlainObject(entry)) continue;
      const type = `${entry.type ?? entry.kind ?? entry.name ?? ''}`;
      if (!/kernel_failed/i.test(type)) continue;
      const data = entry.data;
      const fromData = isPlainObject(data)
        ? (data.message ?? data.error ?? data.reason)
        : (typeof data === 'string' ? data : null);
      const message = fromData ?? entry.message ?? entry.error ?? null;
      if (typeof message === 'string' && message.trim()) return message.trim();
    }
  }
  if (typeof run.error === 'string' && run.error.trim()) return run.error.trim();
  return null;
}
