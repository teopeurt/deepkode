// Responsibility: pure board-column projection —— workflow definition stages drive the
// column order; workflow-linked cards bucket by their run stage, unknown/empty stages
// collect in an "Other stages" column, and unlinked cards land in a trailing
// "No workflow" column. Never drops a card.
const OTHER_STAGES_ID = 'other';
const OTHER_STAGES_LABEL = 'Other stages';
const NO_WORKFLOW_ID = 'no-workflow';
const NO_WORKFLOW_LABEL = 'No workflow';

const toCardList = (cards) => {
  if (!cards) return [];
  if (Array.isArray(cards)) return cards;
  if (typeof cards === 'object') return Object.values(cards);
  return [];
};

const stageOf = (card) => {
  const wf = card?.workflow;
  if (!wf || typeof wf !== 'object') return '';
  return typeof wf.stage === 'string' ? wf.stage.trim() : '';
};

export function boardColumns(definition, cards) {
  const all = toCardList(cards).filter(Boolean);
  const stages = definition && typeof definition === 'object' ? definition.stages : null;
  const stageIds =
    stages && typeof stages === 'object' && !Array.isArray(stages) ? Object.keys(stages) : [];

  const columns = stageIds.map((id) => ({ id, label: id, cards: [] }));
  const byStage = new Map(stageIds.map((id, i) => [id, columns[i]]));

  const otherCards = [];
  const noWorkflowCards = [];

  for (const card of all) {
    if (card.workflow == null) {
      noWorkflowCards.push(card);
      continue;
    }
    const stage = stageOf(card);
    const col = stage ? byStage.get(stage) : undefined;
    if (col) col.cards.push(card);
    else otherCards.push(card);
  }

  if (otherCards.length > 0) {
    otherCards.sort((a, b) => stageOf(a).localeCompare(stageOf(b)));
    columns.push({ id: OTHER_STAGES_ID, label: OTHER_STAGES_LABEL, cards: otherCards });
  }
  columns.push({ id: NO_WORKFLOW_ID, label: NO_WORKFLOW_LABEL, cards: noWorkflowCards });
  return columns;
}

// Workflow run status → board pill (PillStatus vocabulary + label). Workflow cards
// show the run's status, never the card's own task-execution status: a card can be
// "Done" at the task level while its workflow run is Failed at triage.
const RETRYABLE_WORKFLOW_STATUSES = new Set(['Failed', 'Cancelled', 'Terminated']);

export const canRetryWorkflow = (status, stage) =>
  RETRYABLE_WORKFLOW_STATUSES.has(status) || (status === 'Completed' && stage === 'failed');

export function workflowPill(status) {
  const raw = typeof status === 'string' ? status.trim() : '';
  const s = raw.toLowerCase();
  if (s === 'completed' || s === 'complete' || s === 'done') return { status: 'Done', label: 'Completed' };
  if (s === 'failed' || s === 'failure' || s === 'error') return { status: 'Failed', label: 'Failed' };
  if (s === 'running' || s === 'in_progress' || s === 'active') return { status: 'Running', label: 'Running' };
  if (s === 'cancelled' || s === 'canceled') return { status: 'Cancelled', label: 'Cancelled' };
  if (s === 'waiting' || s === 'awaiting' || s === 'pending' || s === 'blocked' || s === 'paused') {
    return { status: 'Waiting', label: 'Waiting' };
  }
  return { status: 'Waiting', label: raw || 'Waiting' };
}
