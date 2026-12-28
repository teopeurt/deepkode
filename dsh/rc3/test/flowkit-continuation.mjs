// Test helper for the R7 owner-continuation integration proof.
// Pure builders + fact-driven decisions only: no production behavior lives here.

export const PHASE01_TITLE = 'Phase 0.1 owner continuation';
export const PHASE01_FACT_FILE = 'phase01-fact.json';

export const PHASE01_TEMPLATE = Object.freeze({
  id: 'deepkode-engineering',
  version: 1,
  roles: ['system'],
  initialStage: 'observe',
  initialStatus: 'pending',
  stages: {
    observe: {
      entry: [
        { kind: 'system', ref: 'triage' },
        { kind: 'rule', ref: 'routeTriage' },
      ],
      actions: {
        reject: { to: 'awaiting_owner', kind: 'system' },
        proceed: { to: 'execute', kind: 'system' },
      },
    },
    awaiting_owner: {
      pendingRole: 'owner',
      actions: {
        clarify: { to: 'observe', kind: 'human' },
        abort: { to: 'failed', kind: 'human' },
      },
    },
    execute: {
      entry: [
        { kind: 'orchestrate', ref: 'engineering', gate: 'auto', decide: 'allTasksCompleted' },
      ],
      actions: {
        complete: { to: 'done', kind: 'system' },
        fail: { to: 'failed', kind: 'system' },
      },
    },
    done: { final: true },
    failed: { final: true },
  },
  rules: {
    routeTriage: {
      label: 'Route observed fact',
      type: 'route',
      source: 'triage.route',
      mapping: { proceed: 'proceed', reject: 'reject' },
    },
    routeAssess: {
      label: 'Unused assessment route',
      type: 'route',
      source: 'assess.verdict',
      mapping: { proceed: 'complete', revise: 'fail', block: 'fail' },
    },
    allTasksCompleted: {
      label: 'All tasks completed',
      type: 'all_tasks_completed',
      success: 'complete',
      failure: 'fail',
    },
  },
});

export const PHASE01_BUDGET_TEMPLATE = Object.freeze({
  id: 'deepkode-engineering',
  version: 1,
  roles: ['system'],
  initialStage: 'budget',
  initialStatus: 'pending',
  stages: {
    budget: {
      entry: [{ kind: 'rule', ref: 'allTasksCompleted' }],
      actions: {
        fail: { to: 'budget', kind: 'system' },
        complete: { to: 'done', kind: 'system' },
      },
    },
    done: { final: true },
  },
  rules: {
    routeTriage: {
      label: 'Unused route triage',
      type: 'route',
      source: 'triage.route',
      mapping: { proceed: 'complete', reject: 'fail' },
    },
    routeAssess: {
      label: 'Unused route assess',
      type: 'route',
      source: 'assess.verdict',
      mapping: { proceed: 'complete', revise: 'fail', block: 'fail' },
    },
    allTasksCompleted: {
      label: 'Bounded automatic-transition loop',
      type: 'all_tasks_completed',
      success: 'complete',
      failure: 'fail',
    },
  },
});

export const phase01VariantTitle = (variant) => `${PHASE01_TITLE} ${variant}`;

const numberOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const textOrNull = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);

/** Decision derived from the persisted observation file, never a supplied route field. */
export function decideObservation(raw) {
  const invoice = numberOrNull(raw?.invoiceTotal);
  const observed = numberOrNull(raw?.observedTotal);
  if (invoice === null || observed === null) {
    return { route: 'proceed', summary: 'mock triage: observation missing' };
  }
  const route = observed === invoice ? 'proceed' : 'reject';
  return { route, summary: `mock triage: observed=${observed} invoice=${invoice}` };
}

/** R7 sample decision: the workspace fact + human clarification decide the route. */
export function decidePhase01(raw) {
  const invoice = numberOrNull(raw?.invoiceTotal);
  const observed = numberOrNull(raw?.observedTotal);
  const clarification = textOrNull(raw?.clarification);
  if (invoice === null || observed === null) {
    return { route: 'reject', resolved: false, summary: 'observed=missing invoice=missing clarification=none' };
  }
  const resolved = observed === invoice && clarification !== null;
  return {
    route: resolved ? 'proceed' : 'reject',
    resolved,
    summary: `observed=${observed} invoice=${invoice} clarification=${clarification ?? 'none'}`,
  };
}

const slug = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** One effect path per custom-title variant so race runs never reuse an earlier file. */
export function phase01EffectPath(title) {
  const suffix = typeof title === 'string' && title.startsWith(PHASE01_TITLE)
    ? title.slice(PHASE01_TITLE.length).trim()
    : '';
  const variant = slug(suffix);
  return variant ? `phase01-effect-${variant}.txt` : 'phase01-effect.txt';
}

export function phase01EffectContent(raw) {
  const decision = decidePhase01(raw);
  return `phase01 resolution\n${decision.summary}\n`;
}
