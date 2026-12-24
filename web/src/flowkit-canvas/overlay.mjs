// Generic run overlay / highlighting for the FlowKit canvas
// (web/src/flowkit-canvas/). Consumes the normalized FlowRunOverlay shape
// ({ status, activeStageIds?, activeNodeIds?, failureReason? }) produced by a
// host extension (e.g. views/deepkodeFlowExtension.mjs overlayFromRun) — this
// module never regex-scans host status strings and never mentions host stage
// names or failure-history formats. Node-testable, no React imports.

import { isPlainObject } from './schema.mjs';

const stringsOf = (v) =>
  Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length > 0) : [];

/**
 * Apply a normalized run overlay to graph nodes/edges:
 *   applyRunOverlay(nodes, edges, overlay) -> { nodes, edges }
 * Active node set = overlay.activeNodeIds ∪ nodes whose data.stageId is in
 * overlay.activeStageIds ∪ (by variant) terminal outcome nodes: status
 * 'succeeded' activates variant 'success' terminals, 'failed'/'cancelled'
 * activate variant 'failure' terminals. Nodes/edges are cloned with
 * data.highlight = 'active' | null; an absent/empty overlay clears highlights.
 */
export function applyRunOverlay(nodes, edges, overlay) {
  const o = isPlainObject(overlay) ? overlay : {};
  const activeIds = new Set(stringsOf(o.activeNodeIds));
  const activeStages = new Set(stringsOf(o.activeStageIds));
  const status = typeof o.status === 'string' ? o.status : '';
  const outcomeVariant = status === 'succeeded'
    ? 'success'
    : status === 'failed' || status === 'cancelled'
      ? 'failure'
      : null;

  for (const n of nodes) {
    if (!isPlainObject(n) || !isPlainObject(n.data)) continue;
    if (activeStages.size > 0 && typeof n.data.stageId === 'string' && activeStages.has(n.data.stageId)) {
      activeIds.add(n.id);
    }
    if (outcomeVariant && n.data.variant === outcomeVariant) activeIds.add(n.id);
  }

  const outNodes = nodes.map((n) => ({
    ...n,
    data: {
      ...(isPlainObject(n?.data) ? n.data : {}),
      highlight: activeIds.has(n?.id) ? 'active' : null,
    },
  }));
  const outEdges = edges.map((e) => {
    const active = activeIds.has(e?.source) || activeIds.has(e?.target);
    return {
      ...e,
      data: { ...(isPlainObject(e?.data) ? e.data : {}), highlight: active ? 'active' : null },
    };
  });
  return { nodes: outNodes, edges: outEdges };
}
