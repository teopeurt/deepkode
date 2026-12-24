// Deepkode host extension for the generic FlowKit canvas
// (web/src/flowkit-canvas/). All Deepkode-specific semantics live here, NOT in
// the generic modules: terminal success/failure classification, orchestrate
// phase expansion (engineering → plan/branches/synthesize), 'bounded loop'
// edge wording, run-status → overlay mapping and kernel_failed failure-reason
// extraction. Dependency-free (node-testable); imports only the generic
// schema helper.
import { isPlainObject } from '../flowkit-canvas/schema.mjs';

/** Orchestrate phases for the 'engineering' ref (IDs stay `${stageId}:${phase}`). */
const PHASES = ['plan', 'branches', 'synthesize'];

/**
 * Visual classification for a stage: final stages become success terminals,
 * unless the stage id is failure-like (failed/cancel/error family), and
 * non-final stages are neutral (no variant). Keeps the current Deepkode look
 * (done → green, failed → red) without putting regexes into the generic code.
 */
function classifyStage(stageId, stage) {
  if (!isPlainObject(stage) || stage.final !== true) return undefined;
  const variant = /^failed$|fail|cancel|error/i.test(stageId) ? 'failure' : 'success';
  return { variant };
}

/**
 * Expand an orchestrate stage into its subflow: entry kind 'orchestrate' with
 * ref 'engineering' renders as three chained phase nodes (plan → branches →
 * synthesize) with the historical IDs `${stageId}:plan` etc., so saved layouts
 * keep working. Any other orchestrate ref (or non-orchestrate stage) stays an
 * unexpanded single stage node.
 */
function expandStage(stageId, stage) {
  const entry = isPlainObject(stage) && Array.isArray(stage.entry) ? stage.entry : [];
  const orchestrate = entry.find(
    (s) => isPlainObject(s) && s.kind === 'orchestrate' && s.ref === 'engineering',
  );
  if (!orchestrate) return null;
  const nodes = PHASES.map((phase, index) => ({
    id: `${stageId}:${phase}`,
    title: phase,
    kind: 'phase',
    data: { index },
  }));
  const edges = [];
  for (let i = 0; i + 1 < PHASES.length; i++) {
    edges.push({
      id: `e-${stageId}-phase-${PHASES[i]}`,
      source: `${stageId}:${PHASES[i]}`,
      target: `${stageId}:${PHASES[i + 1]}`,
      kind: 'phase',
    });
  }
  return {
    entryNodeId: `${stageId}:plan`,
    exitNodeId: `${stageId}:synthesize`,
    nodes,
    edges,
  };
}

/**
 * Edge wording: the generic builder labels self-loops '<action> · loop';
 * Deepkode keeps its historical '<action> · bounded loop' wording. Everything
 * else (incl. the ' · SLA' augmentation applied by the builder) passes through.
 */
function annotateEdge(edge, ctx) {
  if (!isPlainObject(edge) || edge.kind !== 'loop') return undefined;
  const name = typeof ctx?.actionName === 'string' ? ctx.actionName : (edge.data?.actionName ?? '');
  return { label: `${name} · bounded loop` };
}

/**
 * Map a Deepkode workflow run summary/card ({ status, stage, ... }) to the
 * normalized FlowRunOverlay: failed-like statuses → 'failed', cancelled →
 * 'cancelled', completed/succeeded/done → 'succeeded', everything else
 * 'running'; the run's current stage (if any) is the active stage set.
 */
function overlayFromRun(run) {
  if (!isPlainObject(run)) return null;
  const status = typeof run.status === 'string' ? run.status : '';
  const failed = /fail|error|abort/i.test(status);
  const cancelled = /cancel/i.test(status);
  const completed = /complet|succeed|^done$/i.test(status);
  const stage = typeof run.stage === 'string' && run.stage ? run.stage : null;
  return {
    status: failed ? 'failed' : cancelled ? 'cancelled' : completed ? 'succeeded' : 'running',
    activeStageIds: stage ? [stage] : [],
  };
}
export { overlayFromRun };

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

export const deepkodeFlowExtension = {
  id: 'deepkode',
  classifyStage,
  expandStage,
  annotateEdge,
  overlayFromRun,
};
