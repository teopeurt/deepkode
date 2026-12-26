// Responsibility: pure workflow run-detail helpers for the drawer — normalize the
// optional detail payload, choose the selected run's brief with an honest card
// fallback for older backends, and keep activity sessions strictly non-empty.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const cleanString = (value) => (typeof value === 'string' ? value.trim() : '');

const cleanOptional = (value) => {
  const text = cleanString(value);
  return text.length > 0 ? text : undefined;
};

const normalizeBrief = (value) => {
  const brief = isObject(value) ? value : {};
  return {
    title: typeof brief.title === 'string' ? brief.title : '',
    description: typeof brief.description === 'string' ? brief.description : '',
  };
};

const normalizeTransition = (value) => {
  if (!isObject(value)) return null;
  const from = typeof value.from === 'string' ? value.from : '';
  const to = typeof value.to === 'string' ? value.to : '';
  const action = typeof value.action === 'string' ? value.action : '';
  const sequence = Number(value.sequence);
  if (!from && !to && !action) return null;
  return {
    sequence: Number.isFinite(sequence) ? sequence : null,
    from,
    to,
    action,
  };
};

const normalizeActivity = (value) => {
  if (!isObject(value)) return null;
  const label = cleanString(value.label);
  const status = cleanString(value.status);
  const taskId = cleanOptional(value.task_id);
  const sessionId = cleanOptional(value.session_id);
  if (!label && !status && !taskId && !sessionId) return null;
  return {
    label,
    ...(taskId !== undefined ? { task_id: taskId } : {}),
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    status,
  };
};

const normalizeArtifact = (value) => {
  if (!isObject(value)) return null;
  const artifactPath = cleanString(value.path);
  if (!artifactPath) return null;
  if (value.kind !== 'created' && value.kind !== 'modified') return null;
  return { path: artifactPath, kind: value.kind };
};

const normalizeReportedArtifact = (value) => {
  if (!isObject(value)) return null;
  const artifactPath = cleanString(value.path);
  if (!artifactPath) return null;
  if (value.kind !== 'created' && value.kind !== 'modified') return null;
  const provenance = cleanOptional(value.provenance);
  return { path: artifactPath, kind: value.kind, ...(provenance ? { provenance } : {}) };
};

const normalizeDiagnostics = (value) => {
  if (!isObject(value)) return null;
  const status = value.artifacts_status;
  const artifactsStatus = status === 'recorded' || status === 'reported' || status === 'unavailable' || status === 'none'
    ? status
    : undefined;
  const count = (input) => (Number.isFinite(Number(input)) && Number(input) > 0 ? Math.floor(Number(input)) : 0);
  const reported = (Array.isArray(value.reported_artifacts) ? value.reported_artifacts : [])
    .map(normalizeReportedArtifact)
    .filter(Boolean);
  return {
    ...(artifactsStatus ? { artifacts_status: artifactsStatus } : {}),
    reported_artifacts: reported,
    malformed_activity_rows: count(value.malformed_activity_rows),
    session_evidence_errors: count(value.session_evidence_errors),
  };
};

/** Normalize an optional workflow run detail payload; returns null when the backend omitted it. */
export function normalizeWorkflowDetail(raw) {
  if (!isObject(raw)) return null;
  const transitions = (Array.isArray(raw.transitions) ? raw.transitions : [])
    .map(normalizeTransition)
    .filter(Boolean)
    .map((transition, index) => ({
      ...transition,
      sequence: transition.sequence === null ? index + 1 : transition.sequence,
    }))
    .sort((a, b) => (a.sequence - b.sequence) || 0);
  const activities = (Array.isArray(raw.activities) ? raw.activities : [])
    .map(normalizeActivity)
    .filter(Boolean);
  const artifacts = (Array.isArray(raw.artifacts) ? raw.artifacts : [])
    .map(normalizeArtifact)
    .filter(Boolean);
  return {
    brief: normalizeBrief(raw.brief),
    transitions,
    activities,
    artifacts,
    truncated: raw.truncated === true,
    diagnostics: normalizeDiagnostics(raw.diagnostics),
  };
}

/** Brief source: the selected run's pinned brief when present, else the card's saved requirement. */
export function workflowBriefModel(detail, card) {
  const runBrief = detail?.brief;
  const runTitle = typeof runBrief?.title === 'string' ? runBrief.title : '';
  const runDescription = typeof runBrief?.description === 'string' ? runBrief.description : '';
  if (runTitle.trim() || runDescription.trim()) {
    return {
      source: 'run',
      title: runTitle,
      description: runDescription,
    };
  }
  const title = typeof card?.title === 'string' ? card.title : '';
  const description = typeof card?.description === 'string' ? card.description : '';
  if (title.trim() || description.trim()) {
    return {
      source: 'card',
      title,
      description,
    };
  }
  return { source: 'none', title: '', description: '' };
}

/** Artifact evidence state: recorded paths, explicit none, reported-only, unavailable backend detail, loading or error. */
export function workflowArtifactState({ detail, loading, error }) {
  if (loading && !detail) return 'loading';
  if (!detail) return error ? 'error' : 'unavailable';
  if (detail.artifacts.length > 0) return 'recorded';
  const status = detail.diagnostics?.artifacts_status;
  if (status === 'reported') return 'reported';
  if (status === 'unavailable') return 'unavailable';
  return 'none';
}

/** Real mapped workflow sessions only; empty or whitespace session ids are never surfaced. */
export function workflowMappedSessions(activities) {
  if (!Array.isArray(activities)) return [];
  return activities
    .filter((activity) => isObject(activity) && typeof activity.session_id === 'string' && activity.session_id.trim().length > 0)
    .map((activity) => ({
      label: typeof activity.label === 'string' ? activity.label.trim() : '',
      task_id: cleanOptional(activity.task_id),
      session_id: activity.session_id.trim(),
      status: typeof activity.status === 'string' ? activity.status.trim() : '',
    }));
}

/** A workflow run detail response is usable only when it belongs to the open card/run. */
export function workflowDetailMatches(detail, { runId, cardId, projectId } = {}) {
  if (!isObject(detail)) return false;
  if (runId && detail.run_id !== runId) return false;
  if (cardId && detail.card_id && detail.card_id !== cardId) return false;
  if (projectId && detail.project_id && detail.project_id !== projectId) return false;
  return true;
}

/** Whether the drawer may open a full-screen session for this card/execution. */
export function hasValidSessionTarget(card, sid) {
  const id = cleanString(sid);
  return Boolean(id && card && isObject(card.executions) && card.executions[id]);
}
