// Responsibility: pure workflow run-detail helpers for the drawer — normalize the
// optional detail payload, choose the selected run's brief with an honest card
// fallback for older backends, and keep activity sessions strictly non-empty.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const cleanString = (value) => (typeof value === 'string' ? value.trim() : '');

const cleanOptional = (value) => {
  const text = cleanString(value);
  return text.length > 0 ? text : undefined;
};

const DECIMAL_REVISION = /^(0|[1-9][0-9]*)$/;
const MAX_REPLY_NOTE_CHARS = 4000;
const HEX64 = /^[0-9a-fA-F]{64}$/;
const HEX64_LOWER = /^[0-9a-f]{64}$/;
const PROPOSAL_FILE_KINDS = new Set(['write', 'create', 'delete']);
const APPROVAL_ACTIONS = new Set(['approve', 'reject']);
const MAX_PROPOSAL_SUMMARY_CHARS = 2000;
const MAX_PROPOSAL_FILES = 8;
const MAX_PROPOSAL_PATH_CHARS = 300;
const MAX_PROPOSAL_TOTAL_BYTES = 131072;
const MAX_VERIFY_COMMAND_CHARS = 500;
const MAX_VERIFICATION_TAIL_CHARS = 4000;

const normalizeHex64 = (value) => {
  const text = cleanString(value);
  return HEX64.test(text) ? text.toLowerCase() : '';
};

const OUTCOME_STATES = new Set([
  'in_progress',
  'needs_input',
  'succeeded',
  'unsuccessful',
  'cancelled',
  'execution_error',
]);

const VERIFIED_STATES = new Set(['none', 'reported', 'recorded', 'unavailable']);

const OUTCOME_LABELS = {
  in_progress: 'In progress',
  needs_input: 'Needs input',
  succeeded: 'Succeeded',
  unsuccessful: 'Unsuccessful',
  cancelled: 'Cancelled',
  execution_error: 'Execution error',
};

const OUTCOME_TONES = {
  in_progress: 'info',
  needs_input: 'warn',
  succeeded: 'ok',
  unsuccessful: 'warn',
  cancelled: 'muted',
  execution_error: 'bad',
};

const outcomeStateOf = (value) => (isObject(value) ? cleanString(value.state) : cleanString(value));

/** Human-readable label for a goal outcome state (or normalised outcome object). */
export function outcomeLabel(value) {
  return OUTCOME_LABELS[outcomeStateOf(value)] ?? 'Unknown';
}

/** Visual tone token for a goal outcome state (or normalised outcome object). */
export function outcomeTone(value) {
  return OUTCOME_TONES[outcomeStateOf(value)] ?? 'muted';
}

/** True when the outcome reason only restates the (possibly truncated) final summary. */
export function outcomeReasonRepeatsSummary(reason, summary) {
  if (typeof reason !== 'string' || typeof summary !== 'string') return false;
  const trimmedSummary = summary.trim();
  if (trimmedSummary.length === 0) return false;
  const core = reason.replace(/(?:\u2026|\.\.\.)\s*$/, '').trim();
  if (core.length < 24) return false;
  return trimmedSummary === core || trimmedSummary.startsWith(core);
}

const normalizeOutcome = (value) => {
  if (!isObject(value)) return null;
  const state = cleanString(value.state);
  if (!OUTCOME_STATES.has(state)) return null;
  const verified = typeof value.verified === 'string' && VERIFIED_STATES.has(value.verified)
    ? value.verified
    : 'unavailable';
  return {
    state,
    reason: cleanString(value.reason),
    source: cleanString(value.source),
    verified,
  };
};

const normalizeResultStep = (value) => {
  if (!isObject(value)) return null;
  const stage = cleanString(value.stage);
  const activity = cleanString(value.activity);
  const sessionId = cleanOptional(value.sessionId) ?? cleanOptional(value.session_id) ?? '';
  const text = typeof value.text === 'string' ? value.text.trim() : '';
  if (!stage && !activity && !sessionId && !text) return null;
  return { stage, activity, sessionId, text };
};

/** Normalize the implement-run proposal shown in the Result pane; null when absent or malformed. */
export function normalizeProposal(value) {
  if (!isObject(value)) return null;
  const status = cleanString(value.status);
  if (!status) return null;
  const summary = cleanString(value.summary).slice(0, MAX_PROPOSAL_SUMMARY_CHARS);
  const digest = normalizeHex64(value.digest);
  const scopeDigest = normalizeHex64(value.scopeDigest ?? value.scope_digest);
  const files = (Array.isArray(value.files) ? value.files : [])
    .map((item) => {
      if (!isObject(item)) return null;
      const filePath = cleanString(item.path).slice(0, MAX_PROPOSAL_PATH_CHARS);
      if (!filePath || !PROPOSAL_FILE_KINDS.has(item.kind)) return null;
      return { path: filePath, kind: item.kind };
    })
    .filter(Boolean)
    .slice(0, MAX_PROPOSAL_FILES);
  const bytes = Number(value.totalBytes ?? value.total_bytes);
  const totalBytes = Number.isFinite(bytes) && bytes >= 0
    ? Math.min(Math.floor(bytes), MAX_PROPOSAL_TOTAL_BYTES)
    : 0;
  const verifyCommand = cleanString(value.verifyCommand ?? value.verify_command)
    .slice(0, MAX_VERIFY_COMMAND_CHARS);
  const expiresSource = value.approvalExpiresAt ?? value.approval_expires_at;
  let approvalExpiresAt;
  if (typeof expiresSource === 'string') {
    const trimmed = expiresSource.trim();
    if (trimmed) approvalExpiresAt = trimmed;
  } else if (typeof expiresSource === 'number' && Number.isFinite(expiresSource) && expiresSource > 0) {
    approvalExpiresAt = expiresSource;
  }
  return {
    status,
    summary,
    digest: digest || null,
    scopeDigest,
    files,
    totalBytes,
    verifyCommand,
    ...(approvalExpiresAt !== undefined ? { approvalExpiresAt } : {}),
  };
}

/** Normalize the stored verification record (`passed`, exit code, repair count, bounded tail). */
export function normalizeVerification(value) {
  if (!isObject(value) || typeof value.passed !== 'boolean') return null;
  const exit = Number(value.exitCode ?? value.exit_code);
  const exitCode = Number.isFinite(exit) ? Math.trunc(exit) : 0;
  const repairs = Number(value.repairCount ?? value.repair_count);
  const repairCount = Number.isFinite(repairs) && repairs > 0 ? Math.floor(repairs) : 0;
  const tail = typeof value.tail === 'string'
    ? value.tail.slice(0, MAX_VERIFICATION_TAIL_CHARS)
    : '';
  return { passed: value.passed, exitCode, repairCount, tail };
}

const normalizeResult = (value) => {
  if (!isObject(value)) return null;
  const summary = cleanOptional(value.summary) ?? null;
  const steps = (Array.isArray(value.steps) ? value.steps : [])
    .map(normalizeResultStep)
    .filter(Boolean);
  const evidence = (Array.isArray(value.evidence) ? value.evidence : [])
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  return {
    summary,
    steps,
    evidence,
    truncated: value.truncated === true,
    proposal: normalizeProposal(value.proposal),
    verification: normalizeVerification(value.verification),
  };
};

const normalizeRevision = (value) => (
  typeof value === 'string' && DECIMAL_REVISION.test(value) ? value : null
);

const normalizeWaitActions = (value) => {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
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

/**
 * Normalize an optional workflow run detail payload; returns null when the backend omitted it.
 * Goal outcome/result may arrive inside `detail` or alongside it on the response; the second
 * argument lets the drawer pass the outer response without changing older callers.
 */
export function normalizeWorkflowDetail(raw, outer) {
  if (!isObject(raw)) return null;
  const outerObject = isObject(outer) ? outer : {};
  let body = raw;
  let fallback = outerObject;
  if (
    isObject(raw.detail)
    && !Object.prototype.hasOwnProperty.call(raw, 'brief')
    && !Object.prototype.hasOwnProperty.call(raw, 'transitions')
    && !Object.prototype.hasOwnProperty.call(raw, 'activities')
    && !Object.prototype.hasOwnProperty.call(raw, 'artifacts')
  ) {
    body = raw.detail;
    fallback = raw;
  }
  const pick = (camel, snake) => {
    if (Object.prototype.hasOwnProperty.call(body, camel)) return body[camel];
    if (snake && Object.prototype.hasOwnProperty.call(body, snake)) return body[snake];
    if (Object.prototype.hasOwnProperty.call(fallback, camel)) return fallback[camel];
    if (snake && Object.prototype.hasOwnProperty.call(fallback, snake)) return fallback[snake];
    return undefined;
  };
  const transitions = (Array.isArray(body.transitions) ? body.transitions : [])
    .map(normalizeTransition)
    .filter(Boolean)
    .map((transition, index) => ({
      ...transition,
      sequence: transition.sequence === null ? index + 1 : transition.sequence,
    }))
    .sort((a, b) => (a.sequence - b.sequence) || 0);
  const activities = (Array.isArray(body.activities) ? body.activities : [])
    .map(normalizeActivity)
    .filter(Boolean);
  const artifacts = (Array.isArray(body.artifacts) ? body.artifacts : [])
    .map(normalizeArtifact)
    .filter(Boolean);
  const waitId = cleanOptional(pick('waitId', 'wait_id')) ?? null;
  return {
    brief: normalizeBrief(body.brief),
    transitions,
    activities,
    artifacts,
    truncated: body.truncated === true,
    diagnostics: normalizeDiagnostics(body.diagnostics),
    outcome: normalizeOutcome(pick('outcome')),
    result: normalizeResult(pick('result')),
    stage: cleanString(pick('stage')),
    revision: normalizeRevision(pick('revision')),
    waitId,
    waitActions: waitId ? normalizeWaitActions(pick('waitActions', 'wait_actions')) : [],
  };
}

/** Result is the default workflow tab once the goal outcome is settled, not in_progress. */
export function workflowDefaultsToResult(detail) {
  const state = isObject(detail?.outcome) ? cleanString(detail.outcome.state) : '';
  return Boolean(OUTCOME_STATES.has(state) && state !== 'in_progress');
}

/** Declared human actions for a needs_input wait; empty unless waitId and actions are present. */
export function workflowReplyActions(detail) {
  if (!isObject(detail)) return [];
  const outcome = isObject(detail.outcome) ? detail.outcome : null;
  if (!outcome || cleanString(outcome.state) !== 'needs_input') return [];
  const waitId = cleanOptional(detail.waitId) ?? cleanOptional(detail.wait_id);
  if (!waitId) return [];
  return normalizeWaitActions(detail.waitActions ?? detail.wait_actions);
}

/**
 * Pure approval model for implement-run awaiting_approval waits. Active only when
 * the outcome is needs_input and the stage is awaiting_approval; exposes only the
 * approve/reject actions and requires a valid proposal digest to approve.
 */
export function workflowApprovalModel(detail) {
  if (!isObject(detail)) {
    return { active: false, proposal: null, verification: null, actions: [], canApprove: false };
  }
  const outcome = isObject(detail.outcome) ? detail.outcome : null;
  const state = outcome ? cleanString(outcome.state) : '';
  const stage = cleanString(detail.stage);
  const result = isObject(detail.result) ? detail.result : {};
  const proposal = normalizeProposal(result.proposal);
  const verification = normalizeVerification(result.verification);
  const actions = normalizeWaitActions(detail.waitActions ?? detail.wait_actions)
    .filter((action) => APPROVAL_ACTIONS.has(action));
  const active = state === 'needs_input' && stage === 'awaiting_approval';
  const canApprove = Boolean(active && proposal && proposal.digest && actions.includes('approve'));
  return { active, proposal, verification, actions, canApprove };
}

/** Stored needs_input question (outcome reason) shown as the reply prompt; empty otherwise. */
export function workflowReplyPrompt(detail) {
  if (!isObject(detail)) return '';
  const outcome = isObject(detail.outcome) ? detail.outcome : null;
  if (!outcome || cleanString(outcome.state) !== 'needs_input') return '';
  if (cleanString(detail.stage) === 'awaiting_approval') {
    const result = isObject(detail.result) ? detail.result : {};
    const proposal = normalizeProposal(result.proposal);
    const summary = proposal ? proposal.summary.trim() : '';
    if (summary) return summary;
    return cleanString(outcome.reason) || 'Approval required for the proposed change.';
  }
  return cleanString(outcome.reason);
}

/**
 * Pure request builder for POST /api/workflows/:runId/update.
 * `confirm_local` is always true: the UI states that the reply continues in this
 * project workspace before the user clicks. An optional bounded note is only
 * included when non-empty; it is untrusted context, never authority.
 */
export function buildWorkflowReplyRequest(input) {
  const value = isObject(input) ? input : {};
  const action = cleanString(value.action);
  const operationId = cleanString(value.operationId);
  const waitId = cleanString(value.waitId);
  const revisionSource = value.expectedRevision ?? value.revision;
  const expectedRevision = typeof revisionSource === 'string' ? revisionSource.trim() : '';
  if (!action || !operationId || !waitId || !expectedRevision) {
    throw new Error('workflow reply requires action, operationId, expectedRevision, and waitId');
  }
  if (!DECIMAL_REVISION.test(expectedRevision)) {
    throw new Error('workflow reply expectedRevision must be a decimal string');
  }
  let note = '';
  if (value.note !== undefined && value.note !== null) {
    if (typeof value.note !== 'string') {
      throw new Error('workflow reply note must be a string');
    }
    const trimmed = value.note.trim();
    if ([...trimmed].length > MAX_REPLY_NOTE_CHARS) {
      throw new Error(`workflow reply note must be at most ${MAX_REPLY_NOTE_CHARS} characters`);
    }
    note = trimmed;
  }
  let proposalDigest = '';
  const digestSource = value.proposalDigest ?? value.proposal_digest;
  if (digestSource !== undefined && digestSource !== null) {
    if (typeof digestSource !== 'string') {
      throw new Error('workflow reply proposalDigest must be a 64-hex string');
    }
    const trimmedDigest = digestSource.trim();
    if (trimmedDigest.length > 0) {
      if (!HEX64_LOWER.test(trimmedDigest)) {
        throw new Error('workflow reply proposalDigest must be a 64-hex string');
      }
      proposalDigest = trimmedDigest;
    }
  }
  return {
    action,
    operationId,
    expectedRevision,
    waitId,
    ...(note.length > 0 ? { note } : {}),
    ...(action === 'approve' && proposalDigest ? { proposal_digest: proposalDigest } : {}),
    confirm_local: true,
  };
}

/** Build an approve reply body; requires the current proposal's 64-hex digest. */
export function approveProposalRequest(input) {
  const value = isObject(input) ? input : {};
  const source = value.proposalDigest ?? value.proposal_digest;
  const digest = typeof source === 'string' ? source.trim() : '';
  if (!HEX64_LOWER.test(digest)) {
    throw new Error('workflow approval requires proposalDigest as a 64-hex string');
  }
  return buildWorkflowReplyRequest({ ...value, action: 'approve', proposalDigest: digest });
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
