// Responsibility: REST wrapper —— real endpoints (contract in docs/frontend-design-v1.md §3.1; the service is the source of truth for shapes).
// M2.3: two-layer asset cards —— the card (O1=B, 1 card N executions) is the main resource; execution = session (operated on by sid).
// Goes through the Vite dev proxy (/api → 127.0.0.1:3081; the service sends no CORS headers, so a same-origin proxy is required).
import type { Project, TaskState } from '../store/projection';

const BASE = '/api';

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BASE + path, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = await res.text();
      if (body) detail = body.slice(0, 200);
    } catch { /* ignore */ }
    throw new Error(`${res.status} ${detail}`);
  }
  return res.json() as Promise<T>;
}

/** GET /api/projects —— project list [{id,name,path,card_count,counts}] */
export function listProjects(): Promise<Project[]> {
  return req<Project[]>('/projects');
}

/** GET /api/projects/:pid —— project detail {id,name,path,cards:{<cardId>:CardState}} (cards is a dictionary) */
export async function getProject(pid: string): Promise<{ id: string; name: string; path: string; cards: Record<string, CardState> }> {
  return req('/projects/' + encodeURIComponent(pid));
}

/** GET /api/projects/:pid/cards —— card list (lightweight: latest execution status + milestone + execution count) */
export interface CardSummary {
  id: string;
  title: string;
  description: string;
  kind: string;
  milestone?: string | null;
  execution_count: number;
  created_at?: number;
  /** Linked FlowKit run summary (present when a workflow run is linked to the card). */
  workflow?: WorkflowSummary | null;
  latest?: {
    session_id: string;
    status: string;
    title?: string | null;
    started_at?: number | null;
    finished_at?: number | null;
  } | null;
}
export function listCards(pid: string): Promise<CardSummary[]> {
  return req<CardSummary[]>('/projects/' + encodeURIComponent(pid) + '/cards');
}

/** GET /api/cards/:cardId —— card detail (all execution generations; executions dictionary key = session id) */
export interface CardDetail {
  id: string;
  title: string;
  description: string;
  kind: string;
  milestone?: string | null;
  deps?: string[];          // dependency contract: ids of cards that must be completed before this one
  criteria?: string | null; // requirement contract: acceptance criteria (written back after D1.7 calibration is approved)
  created_at?: number;
  execution_count: number;
  project_id?: string;
  workflow?: WorkflowSummary | null;
  executions: Record<string, TaskState>;
  exec_order?: string[];
}
export function getCard(cardId: string): Promise<CardDetail> {
  return req<CardDetail>('/cards/' + encodeURIComponent(cardId));
}

/** POST /api/projects/:pid/cards —— create a card (asset) + first-generation execution (a new card runs automatically); 201 {card_id, session_id} */
export interface CreateCardInput {
  title: string;
  description?: string;
  kind?: string; // 'requirement' | 'bug' | 'task'
  milestone?: string;
  preset?: string; // agent preset id (per-task tool/persona assembly)
  deps?: string[]; // dependency contract: ids of existing cards in the same project (must be completed before this one)
  calibrate?: boolean; // D1.6 moment ①: calibrate the requirement first (AI proposes acceptance criteria → confirm → write back), then execute
  budget?: number; // execution budget in CNY (opt-in; Waiting{cost} suspends on overspend)
  confirm_local?: boolean;
}
export function getLocalMode(): Promise<{ enabled: boolean }> {
  return req('/local-mode');
}
export async function createCard(pid: string, input: CreateCardInput): Promise<{ card_id: string; session_id: string }> {
  const res = await fetch(BASE + '/projects/' + encodeURIComponent(pid) + '/cards', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${body.slice(0, 200)}`);
  }
  return (await res.json()) as { card_id: string; session_id: string };
}

// ---------- FlowKit workflows (plan Task 7; spec §6 "API and UI") ----------
// The wire contract lives in workflow-client.mjs (dependency-free JS, exercised by
// node --test with a stubbed fetch); these typed wrappers are the surface the UI imports.
// @ts-expect-error workflow-client.mjs ships no type declarations (allowJs is off by design)
import { startWorkflowRequest, submitGoalRequest, submitChangeRequest, getWorkflowRequest, cancelWorkflowRequest, updateWorkflowRequest, getWorkflowDefinitionRequest, saveWorkflowDefinitionRequest, resetWorkflowDefinitionRequest } from './workflow-client.mjs';
// @ts-expect-error pure helper ships no type declarations (allowJs is off by design)
import { buildWorkflowReplyRequest } from '../views/workflowDetail.mjs';
// @ts-expect-error memory-client.mjs ships no type declarations (allowJs is off by design)
import { listMemoryRequest, createMemoryRequest, approveMemoryRequest, revokeMemoryRequest, rejectMemoryRequest, deleteMemoryRequest, correctMemoryRequest } from './memory-client.mjs';

/** One branch/plan task row from a FlowKit run snapshot (tolerant: FlowKit owns the shape). */
export interface WorkflowTask {
  id?: string;
  title?: string;
  agent?: string;
  status?: string;
  summary?: string;
  [k: string]: unknown;
}

/** Workflow summary attached to a card (GET /api/cards/:id carries it when a run is linked). */
export interface WorkflowSummary {
  run_id: string;
  card_id?: string;
  status: string;
  stage: string;
  tasks?: WorkflowTask[];
}

/** Requirement brief pinned to the selected workflow run. */
export interface WorkflowRunBrief {
  title: string;
  description: string;
}

/** One chronological workflow stage transition. */
export interface WorkflowRunTransition {
  sequence: number;
  from: string;
  to: string;
  action: string;
}

/** One workflow activity/branch outcome and its optional mapped DSH session. */
export interface WorkflowRunActivity {
  label: string;
  task_id?: string;
  session_id?: string;
  status: string;
}

/** One workspace path recorded as changed by workflow tools for this run. */
export interface WorkflowRunArtifact {
  path: string;
  kind: 'created' | 'modified';
}

/** Model-reported artifact claim that was not verified as recorded tool evidence. */
export interface WorkflowReportedArtifact {
  path: string;
  kind: 'created' | 'modified';
  provenance?: string;
}

/** Goal outcome separates engine completion from whether the goal succeeded. */
export type WorkflowOutcomeState =
  | 'in_progress'
  | 'needs_input'
  | 'succeeded'
  | 'unsuccessful'
  | 'cancelled'
  | 'execution_error';

export type WorkflowOutcomeVerified = 'none' | 'reported' | 'recorded' | 'unavailable';

export interface WorkflowOutcome {
  state: WorkflowOutcomeState;
  reason: string;
  source: string;
  verified: WorkflowOutcomeVerified;
}

export interface WorkflowResultStep {
  stage: string;
  activity: string;
  sessionId: string;
  text: string;
}

export interface WorkflowProposalFile {
  path: string;
  kind: 'write' | 'create' | 'delete';
}

export interface WorkflowProposal {
  status: string;
  summary: string;
  digest: string | null;
  scopeDigest: string;
  files: WorkflowProposalFile[];
  totalBytes: number;
  verifyCommand: string;
  approvalExpiresAt?: string | number;
}

export interface WorkflowVerification {
  passed: boolean;
  exitCode: number;
  repairCount: number;
  tail: string;
}

export interface WorkflowResult {
  summary: string | null;
  steps: WorkflowResultStep[];
  evidence: string[];
  truncated: boolean;
  proposal: WorkflowProposal | null;
  verification: WorkflowVerification | null;
}

/** Server diagnostics for workflow evidence completeness (optional in older backends). */
export interface WorkflowRunDetailDiagnostics {
  artifacts_status?: 'recorded' | 'reported' | 'unavailable' | 'none';
  reported_artifacts?: WorkflowReportedArtifact[];
  malformed_activity_rows?: number;
  session_evidence_errors?: number;
}

/** Bounded workflow evidence exposed by GET /api/workflows/:runId (optional for older backends). */
export interface WorkflowRunDetailDetail {
  brief: WorkflowRunBrief;
  transitions: WorkflowRunTransition[];
  activities: WorkflowRunActivity[];
  artifacts: WorkflowRunArtifact[];
  truncated: boolean;
  diagnostics?: WorkflowRunDetailDiagnostics;
  outcome?: WorkflowOutcome | null;
  result?: WorkflowResult | null;
  stage?: string;
  revision?: string | null;
  waitId?: string | null;
  wait_id?: string | null;
  waitActions?: string[];
  wait_actions?: string[];
}

/** GET /api/workflows/:runId —— Deepkode linkage + latest FlowKit snapshot (stage/status/tasks). */
export interface WorkflowRunDetail extends WorkflowSummary {
  project_id?: string;
  /** Full latest FlowKit run snapshot (bounded JSON; FlowKit-owned). */
  workflow?: Record<string, unknown>;
  /** Run-pinned brief, recorded transitions, activities, sessions, and artifacts. */
  detail?: WorkflowRunDetailDetail;
  outcome?: WorkflowOutcome | null;
  result?: WorkflowResult | null;
  revision?: string | null;
  waitId?: string | null;
  wait_id?: string | null;
  waitActions?: string[];
  wait_actions?: string[];
}

/** POST /api/projects/:pid/workflows body (local mode requires confirm_local). */
export interface StartWorkflowInput {
  /** Existing card to retry (only when its latest run is terminal). */
  card_id?: string;
  title: string;
  description?: string;
  confirm_local?: boolean;
}

/** Start a FlowKit workflow card → 202 {card_id, run_id} (work continues in the background). */
export async function startWorkflow(pid: string, input: StartWorkflowInput): Promise<{ card_id: string; run_id: string }> {
  return (await startWorkflowRequest(pid, input)) as { card_id: string; run_id: string };
}

/** POST /api/projects/:pid/goals body. */
export interface SubmitGoalInput {
  text: string;
  confirm_local?: boolean;
}

/** Goal intent classification response (202 investigate / 200 implement / 200 question). */
export type SubmitGoalResponse =
  | { intent: 'investigate'; card_id: string; run_id: string }
  | { intent: 'implement' }
  | { intent: 'question' | 'unclear'; question: string };

/** Submit a natural-language goal; investigate starts a run, implement opens the requirement modal. */
export async function submitGoal(pid: string, input: SubmitGoalInput): Promise<SubmitGoalResponse> {
  return (await submitGoalRequest(pid, input)) as SubmitGoalResponse;
}

/** Change-run start response (202 implement with card+run / 200 question|unclear). */
export type SubmitChangeResponse =
  | { intent: 'implement'; card_id: string; run_id: string }
  | { intent: 'question' | 'unclear'; question: string };

/** Start an approval-gated change run from a natural-language request. */
export async function submitChange(pid: string, input: SubmitGoalInput): Promise<SubmitChangeResponse> {
  return (await submitChangeRequest(pid, input)) as SubmitChangeResponse;
}

/** GET /api/workflows/:runId —— workflow run detail. */
export function getWorkflow(runId: string): Promise<WorkflowRunDetail> {
  return getWorkflowRequest(runId) as Promise<WorkflowRunDetail>;
}

/** POST /api/workflows/:runId/cancel —— cancel the run (FlowKit marks cancelled first, late work is fenced). */
export async function cancelWorkflow(runId: string): Promise<boolean> {
  const r = (await cancelWorkflowRequest(runId)) as { ok?: boolean };
  return r.ok === true;
}

export interface WorkflowUpdateInput {
  action: string;
  expectedRevision: string;
  waitId: string;
  /** Current proposal digest (64-hex); required for implement approval, sent as proposal_digest. */
  proposalDigest?: string;
  /** Optional bounded untrusted context note; omitted when empty. */
  note?: string;
}

export interface WorkflowUpdateResponse {
  ok: boolean;
  run_id?: string;
  status?: string;
  stage?: string;
  workflow?: Record<string, unknown>;
  detail?: WorkflowRunDetailDetail;
  waitId?: string;
  wait_id?: string;
  [k: string]: unknown;
}

export class WorkflowUpdateError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: string;

  constructor(code: string, message: string, status: number, detail: string) {
    super(message);
    this.name = 'WorkflowUpdateError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/** POST /api/workflows/:runId/update —— owner reply; generates a fresh operationId per click. */
export async function updateWorkflow(runId: string, input: WorkflowUpdateInput): Promise<WorkflowUpdateResponse> {
  const body = buildWorkflowReplyRequest({
    action: input.action,
    operationId: crypto.randomUUID(),
    expectedRevision: input.expectedRevision,
    waitId: input.waitId,
    ...(input.proposalDigest !== undefined ? { proposalDigest: input.proposalDigest } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
  }) as Record<string, unknown>;
  try {
    return (await updateWorkflowRequest(runId, body)) as WorkflowUpdateResponse;
  } catch (error) {
    if (error && typeof error === 'object') {
      const err = error as { code?: unknown; status?: unknown; message?: unknown; detail?: unknown };
      const code = typeof err.code === 'string' ? err.code : '';
      const status = typeof err.status === 'number' ? err.status : 0;
      const detail = typeof err.detail === 'string' ? err.detail : '';
      const message = typeof err.message === 'string' ? err.message : 'Workflow update failed';
      throw new WorkflowUpdateError(code, message, status, detail);
    }
    throw error;
  }
}

// ---------- Workflow definition template (editable; edits apply to NEW runs only) ----------

/** Definition stage/entry/action shape (Spec §4; tolerant — the engine validates). */
export interface WorkflowDefinitionStage {
  steady?: boolean;
  final?: boolean;
  entry?: { kind: string; ref: string; gate?: string; decide?: string; [k: string]: unknown }[];
  actions?: Record<string, { to: string; kind?: string; [k: string]: unknown }>;
  sla?: { after?: string; escalate?: { action: string } };
  [k: string]: unknown;
}

export interface WorkflowDefinitionShape {
  id: string;
  version: number;
  roles?: string[];
  initialStage: string;
  initialStatus?: string;
  stages: Record<string, WorkflowDefinitionStage>;
  [k: string]: unknown;
}

/** Saved canvas position for one graph node. */
export interface WorkflowNodePos { x: number; y: number }

/** GET/PUT/DELETE /api/workflow-definition envelope. */
export interface WorkflowDefinitionEnvelope {
  id: string;
  definition: WorkflowDefinitionShape;
  layout: Record<string, WorkflowNodePos>;
  is_default: boolean;
  updated_at: number | null;
  available: boolean;
}

export interface SaveWorkflowDefinitionInput {
  definition: WorkflowDefinitionShape;
  layout?: Record<string, WorkflowNodePos>;
}

/** GET /api/workflow-definition —— the active template envelope (served even when the executor is disabled). */
export function getWorkflowDefinition(): Promise<WorkflowDefinitionEnvelope> {
  return getWorkflowDefinitionRequest() as Promise<WorkflowDefinitionEnvelope>;
}

/** PUT /api/workflow-definition —— save the validated definition (+ layout) → envelope; 400 on invalid. */
export function saveWorkflowDefinition(input: SaveWorkflowDefinitionInput): Promise<WorkflowDefinitionEnvelope> {
  return saveWorkflowDefinitionRequest(input) as Promise<WorkflowDefinitionEnvelope>;
}

/** DELETE /api/workflow-definition —— reset to the pinned Spec §4 default → envelope. */
export function resetWorkflowDefinition(): Promise<WorkflowDefinitionEnvelope> {
  return resetWorkflowDefinitionRequest() as Promise<WorkflowDefinitionEnvelope>;
}

// ---------- Project memory (Phase 4; review + correction API) ----------

export type MemoryKind = 'lesson' | 'fact' | 'procedure' | 'episode';
export type MemoryStatus = 'candidate' | 'approved' | 'revoked' | 'deleted';

export interface MemoryProvenance {
  source?: string;
  runId?: string;
  cardId?: string;
  step?: string;
  actor?: string;
  at?: number | null;
  corrections?: unknown[];
  [k: string]: unknown;
}

/** Project-scoped memory record returned by GET /api/projects/:pid/memory. */
export interface MemoryRecord {
  id: string;
  projectId: string;
  kind: MemoryKind;
  title: string;
  content: string;
  status: MemoryStatus;
  revision: number;
  provenance: MemoryProvenance;
  createdAt: number;
  updatedAt: number;
  reviewedBy?: string | null;
  reviewedAt?: number | null;
  expiresAt?: number | null;
  note?: string | null;
  expired?: boolean;
}

export interface CreateMemoryInput {
  kind: MemoryKind;
  title: string;
  content: string;
  expires_at?: number | string | null;
}

export interface MemoryActionInput {
  note?: string;
}

export interface CorrectMemoryInput {
  title?: string;
  content?: string;
  note?: string;
}

interface MemoryListResponse {
  records: MemoryRecord[];
}

interface MemoryRecordResponse {
  record: MemoryRecord;
}

/** GET /api/projects/:pid/memory — review list (optional status filter). */
export async function listMemory(
  pid: string,
  opts?: { status?: MemoryStatus },
): Promise<MemoryRecord[]> {
  const res = (await listMemoryRequest(pid, opts)) as MemoryListResponse;
  return Array.isArray(res.records) ? res.records : [];
}

/** POST /api/projects/:pid/memory — create an owner-authored candidate record. */
export async function createMemory(pid: string, input: CreateMemoryInput): Promise<MemoryRecord> {
  const res = (await createMemoryRequest(pid, input)) as MemoryRecordResponse;
  return res.record;
}

/** POST /api/memory/:id/approve — candidate → approved. */
export async function approveMemory(id: string): Promise<MemoryRecord> {
  const res = (await approveMemoryRequest(id)) as MemoryRecordResponse;
  return res.record;
}

/** POST /api/memory/:id/revoke — approved → revoked (optional note). */
export async function revokeMemory(id: string, input?: MemoryActionInput): Promise<MemoryRecord> {
  const res = (await revokeMemoryRequest(id, input)) as MemoryRecordResponse;
  return res.record;
}

/** POST /api/memory/:id/reject — candidate → revoked (optional note). */
export async function rejectMemory(id: string, input?: MemoryActionInput): Promise<MemoryRecord> {
  const res = (await rejectMemoryRequest(id, input)) as MemoryRecordResponse;
  return res.record;
}

/** POST /api/memory/:id/delete — approved → deleted. */
export async function deleteMemory(id: string): Promise<MemoryRecord> {
  const res = (await deleteMemoryRequest(id)) as MemoryRecordResponse;
  return res.record;
}

/** PATCH /api/memory/:id — inline title/content/note correction (revision++). */
export async function correctMemory(id: string, input: CorrectMemoryInput): Promise<MemoryRecord> {
  const res = (await correctMemoryRequest(id, input)) as MemoryRecordResponse;
  return res.record;
}

/** POST /api/cards/:cardId/status —— mark status manually (state machine design: drag / manually mark done / failed / to-do) */
export async function markStatus(cardId: string, status: 'Done' | 'Failed' | 'Pending'): Promise<boolean> {
  const res = await fetch(BASE + '/cards/' + encodeURIComponent(cardId) + '/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  return res.ok;
}

/** POST /api/cards/:cardId/executions —— start a new execution generation on a card (fork: derived from from_execution_id);
 *  new session = new execution; the original execution's event stream is kept for diffing. */
export async function forkExecution(cardId: string, fromExecutionId?: string, confirmLocal = false): Promise<{ session_id: string; forked_from?: string | null }> {
  const res = await fetch(BASE + '/cards/' + encodeURIComponent(cardId) + '/executions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(fromExecutionId ? { from_execution_id: fromExecutionId } : {}), ...(confirmLocal ? { confirm_local: true } : {}) }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${body.slice(0, 200)}`);
  }
  return (await res.json()) as { session_id: string; forked_from?: string | null };
}

/** POST /api/cards/:cardId/calibrate —— D1.7 requirement calibration (AI explores and proposes acceptance criteria → confirm → write back) */
export async function calibrateCard(cardId: string): Promise<{ session_id: string }> {
  const res = await fetch(BASE + '/cards/' + encodeURIComponent(cardId) + '/calibrate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${body.slice(0, 200)}`);
  }
  return (await res.json()) as { session_id: string };
}

/** GET /api/tasks/:sid —— TaskState of a single execution (= session) (by sid, not card id) */
export function getTask(sid: string): Promise<TaskState> {
  return req<TaskState>('/tasks/' + encodeURIComponent(sid));
}

/** POST /api/tasks/:sid/comments —— comments = the only control channel (comments are control: instructions / guidance / decisions);
 *  the server sends it to the engine via ACP session/prompt; WS user/message + assistant/message flow back into the comment thread. */
export async function postComment(sid: string, text: string, confirmLocal = false): Promise<boolean> {
  const res = await fetch(BASE + '/tasks/' + encodeURIComponent(sid) + '/comments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, ...(confirmLocal ? { confirm_local: true } : {}) }),
  });
  if (!res.ok) throw new Error('comment ' + res.status);
  const data = (await res.json()) as { ok?: boolean };
  return data.ok === true;
}

/** POST /api/tasks/:sid/cancel —— stop; {ok:true} */
export async function cancelTask(sid: string): Promise<boolean> {
  const res = await fetch(BASE + '/tasks/' + encodeURIComponent(sid) + '/cancel', { method: 'POST' });
  if (!res.ok) throw new Error('cancel ' + res.status);
  const data = (await res.json()) as { ok?: boolean };
  return data.ok === true;
}

/** POST /api/fs/pick —— the server opens the native "choose folder" dialog and returns the absolute path directly (cancel → cancelled) */
export async function pickFs(): Promise<{ cancelled: boolean; path?: string }> {
  const res = await fetch(BASE + '/fs/pick', { method: 'POST' });
  if (!res.ok) throw new Error('fs/pick ' + res.status);
  return (await res.json()) as { cancelled: boolean; path?: string };
}

/** GET /api/fs/list?path= —— local directory browsing (pick a directory for a new project; directories first, hidden entries filtered) */
export interface FsEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
}
export interface FsList {
  path: string;
  parent: string | null;
  entries: FsEntry[];
}
export function listFs(path?: string): Promise<FsList> {
  const q = path ? '?path=' + encodeURIComponent(path) : '';
  return req<FsList>('/fs/list' + q);
}

/** DELETE /api/projects/:pid —— remove a project.
 *  mode=archive: recoverable removal (session logs archived + SQLite flag; re-importing the same directory restores it automatically)
 *  mode=purge: full cleanup (deletes session logs + records); neither touches the user's project files */
export async function removeProject(pid: string, mode: 'archive' | 'purge'): Promise<boolean> {
  const res = await fetch(BASE + '/projects/' + encodeURIComponent(pid), {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw new Error('remove ' + res.status);
  const data = (await res.json()) as { ok?: boolean };
  return data.ok === true;
}

/** POST /api/projects —— register a project explicitly (interface suggested in design doc §5.1; id derived from name, idempotent) */
export async function createProject(path: string, name?: string): Promise<Project> {
  const res = await fetch(BASE + '/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(name ? { path, name } : { path }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${body.slice(0, 200)}`);
  }
  return (await res.json()) as Project;
}

import type { CardState } from '../store/projection';
// ---------- Approval queue (P0: Waiting state machine) ----------

export interface ApprovalItem {
  id: number;
  project_id: string;
  execution_id: string;
  kind: 'plan' | 'permission' | 'acceptance' | 'cost' | 'calibrate' | 'checkpoint';
  payload: Record<string, unknown>;
  reason: string | null;
  outcome: 'approved' | 'rejected' | 'suspended' | null;
  comment: string | null;
  created_at: number;
  decided_at: number | null;
  suspended_at: number | null;
  task_title?: string;
  card_id?: string | null;
  card_kind?: string | null;
  /** Policy suggestion (P1 O6): captured history of similar decisions, count>=2; { scope, outcome, count } | null */
  policy_suggestion?: { scope: string; outcome: 'approved' | 'rejected'; count: number } | null;
}

/** GET /api/approvals?project= —— pending approval queue */
export function listApprovals(pid: string): Promise<ApprovalItem[]> {
  return req<ApprovalItem[]>('/approvals?project=' + encodeURIComponent(pid));
}

/** POST /api/tasks/:sid/waiting —— trigger Waiting{kind} (for testing/control) */
export async function triggerWaiting(sid: string, kind: string, reason: string): Promise<boolean> {
  const res = await fetch(BASE + '/tasks/' + encodeURIComponent(sid) + '/waiting', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, reason }),
  });
  return res.ok;
}

/** POST /api/approvals/:id —— decide (approve/reject + comment delivered to the agent); remember=true captures a policy atom.
 *  Throws on failure (includes the server error body, e.g. a 409 acceptance merge conflict). */
export async function decideApproval(id: number, outcome: 'approved' | 'rejected', comment: string, remember = false): Promise<boolean> {
  const res = await fetch(BASE + '/approvals/' + id, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ outcome, comment, remember }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(body.slice(0, 300) || `${res.status}`);
  }
  return true;
}

// ---------- Policy learning (P1 O6: rules can be viewed and deleted) ----------

export interface PolicyRow {
  id: number;
  project_id: string;
  kind: string;
  scope: string;
  outcome: 'approved' | 'rejected';
  count: number;
  created_at: number;
  updated_at: number;
}

export function listPolicies(pid: string): Promise<PolicyRow[]> {
  return req<PolicyRow[]>('/policies?project=' + encodeURIComponent(pid));
}

export async function deletePolicy(id: number): Promise<boolean> {
  const res = await fetch(BASE + '/policies/' + id, { method: 'DELETE' });
  return res.ok;
}

/** GET /api/approvals/suspended —— suspended approvals (O5: a Waiting that times out is suspended automatically) */
export function listSuspendedApprovals(pid: string): Promise<ApprovalItem[]> {
  return req<ApprovalItem[]>('/approvals/suspended?project=' + encodeURIComponent(pid));
}

/** POST /api/approvals/:id/resume —— resume a single suspended item (the original session continues from the Waiting point) */
export async function resumeApproval(id: number): Promise<boolean> {
  const res = await fetch(BASE + '/approvals/' + id + '/resume', { method: 'POST' });
  return res.ok;
}

/** POST /api/projects/:pid/approvals/resume-all —— bulk resume */
export async function resumeAllApprovals(pid: string): Promise<boolean> {
  const res = await fetch(BASE + '/projects/' + encodeURIComponent(pid) + '/approvals/resume-all', { method: 'POST' });
  return res.ok;
}

/** GET /api/presets —— available agent presets (per-task tool/persona assembly) */
export interface PresetInfo { id: string; name: string; description: string }
export function listPresets(): Promise<PresetInfo[]> {
  return req<PresetInfo[]>('/presets');
}

// ---------- Preset profiles (P0 §2.6: three-axis combination = named profile) ----------

export interface Profile {
  id: string;
  project_id: string;
  name: string;
  is_builtin: boolean;
  mode: 'normal' | 'plan' | 'goal';
  setting: 'light' | 'balanced' | 'delivery';
  approval: 'ask' | 'auto' | 'yolo';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  is_default: boolean;
}

/** GET /api/projects/:pid/presets —— profile list (with the three axes + default flag) */
export function listProfiles(pid: string): Promise<Profile[]> {
  return req<Profile[]>('/projects/' + encodeURIComponent(pid) + '/presets');
}

/** POST /api/projects/:pid/presets —— custom profile (save a new three-axis combination) */
export async function createProfile(pid: string, input: Omit<Profile, 'project_id' | 'is_builtin' | 'is_default'>): Promise<Profile | null> {
  const res = await fetch(BASE + '/projects/' + encodeURIComponent(pid) + '/presets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) return null;
  return (await res.json()) as Profile;
}

/** POST /api/projects/:pid/presets/:id/default —— set the project default */
export async function setDefaultProfile(pid: string, id: string): Promise<boolean> {
  const res = await fetch(BASE + '/projects/' + encodeURIComponent(pid) + '/presets/' + encodeURIComponent(id) + '/default', { method: 'POST' });
  return res.ok;
}

/** DELETE /api/projects/:pid/presets/:id —— delete a custom preset */
export async function deleteProfile(pid: string, id: string): Promise<boolean> {
  const res = await fetch(BASE + '/projects/' + encodeURIComponent(pid) + '/presets/' + encodeURIComponent(id), { method: 'DELETE' });
  return res.ok;
}

/** Three axes → display labels (new-card dropdown / preset management) */
export const MODE_LABEL: Record<Profile['mode'], string> = { normal: 'Normal', plan: 'Plan', goal: 'Goal' };
export const SETTING_LABEL: Record<Profile['setting'], string> = { light: 'Light', balanced: 'Balanced', delivery: 'Delivery' };
export const APPROVAL_LABEL: Record<Profile['approval'], string> = { ask: 'Ask', auto: 'Auto', yolo: 'Yolo (hands off)' };
export const SANDBOX_LABEL: Record<Profile['sandbox'], string> = { 'read-only': 'Read-only', 'workspace-write': 'Write project', 'danger-full-access': 'Full access' };

export function profileSummary(p: Profile): string {
  return `${MODE_LABEL[p.mode]} × ${SETTING_LABEL[p.setting]} × ${APPROVAL_LABEL[p.approval]}`;
}

// ---------- Metrics (M4 §5.2 sequential task curve / metrics panel) ----------

/** Metrics for a single execution (a metrics table row) */
export interface MetricRow {
  id: number;
  project_id: string;
  task_id: string;
  brief_snapshot: Array<{ id: string; title: string; score: number }>;
  outcome: string;
  cited_entries: string[];
  turns: number;
  steps: number;
  group_tag?: string;
  verified?: boolean;
  cost: number;
  cache_hit: number;
  in_tokens: number;
  cache_tokens: number;
  out_tokens: number;
  reason_tokens: number;
  created_at: number;
}

/** GET /api/metrics?project= —— all execution metrics for the project (newest first; the frontend reverses it to draw the sequence curve) */
export function getMetrics(pid: string): Promise<MetricRow[]> {
  return req<MetricRow[]>('/metrics?project=' + encodeURIComponent(pid));
}

export type DebtStatus = 'idle' | 'useful' | 'unused' | 'toxic';

export interface NoteDebt {
  injected: number;
  cited: number;
  failedWhenCited: number;
  status: DebtStatus;
}

export interface KbNoteRow {
  id: string;
  project_id: string;
  title: string;
  content: string[];
  tags: string[];
  keywords: string[];
  summary: string;
  antiPatterns?: string[];
  applicability?: string;
  source: { kind: string; ref: string };
  validFrom: number;
  validUntil: number | null;
  trust: 'human-approved' | 'agent-generated' | 'unverified';
  debt?: NoteDebt;
}

export function listKbNotes(pid: string): Promise<KbNoteRow[]> {
  return req<KbNoteRow[]>('/kb/notes?project=' + encodeURIComponent(pid));
}
/** GET /api/kb/search —— server-side fused retrieval (scored on title/content/keywords/summary/tags; unused/toxic demoted) */
export function searchKbNotes(pid: string, q: string): Promise<KbNoteRow[]> {
  return req<KbNoteRow[]>('/kb/search?project=' + encodeURIComponent(pid) + '&q=' + encodeURIComponent(q));
}


export async function invalidateKbNote(id: string): Promise<boolean> {
  const res = await fetch(BASE + '/kb/notes/' + encodeURIComponent(id) + '/invalidate', { method: 'POST' });
  return res.ok;
}

/** POST /api/kb/notes/:id/stable —— pin into / unpin from the cross-task stable prefix */
export async function setKbNoteStable(id: string, pinned: boolean): Promise<KbNoteRow | null> {
  const res = await fetch(BASE + '/kb/notes/' + encodeURIComponent(id) + '/stable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned }),
  });
  if (!res.ok) return null;
  return (await res.json()) as KbNoteRow;
}

// ---------- Simple chats (group A: the loose entry point of the two-tier model) ----------

export interface ChatSummary {
  session_id: string;
  title: string | null;
  status: string;
  turns: number;
  steps: number;
  last_text: string | null;
  started_at: number | null;
}

/** POST /api/projects/:pid/chats —— create a standalone chat (not attached to a card) */
export async function createChat(pid: string, modelSelection?: ModelSelection): Promise<{ session_id: string }> {
  const res = await fetch(BASE + '/projects/' + encodeURIComponent(pid) + '/chats', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelSelection }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return (await res.json()) as { session_id: string };
}

export function listChats(pid: string): Promise<ChatSummary[]> {
  return req<ChatSummary[]>('/projects/' + encodeURIComponent(pid) + '/chats');
}

export function getChat(sid: string): Promise<TaskState> {
  return req<TaskState>('/chats/' + encodeURIComponent(sid));
}

/** POST /api/chats/:sid —— send a message (blocks until the agent's end_turn) */
export async function sendChat(sid: string, text: string): Promise<{ stop_reason: string }> {
  const res = await fetch(BASE + '/chats/' + encodeURIComponent(sid), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return (await res.json()) as { stop_reason: string };
}

/** POST /api/chats/:sid/title —— user renames the title (once pinned, auto-generation stops) */
export async function renameChat(sid: string, title: string): Promise<boolean> {
  const res = await fetch(BASE + '/chats/' + encodeURIComponent(sid) + '/title', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${body.slice(0, 200)}`);
  }
  return true;
}

/** POST /api/chats/:sid/fork —— fork the chat (copy history into a new session) */
export async function forkChat(sid: string): Promise<{ session_id: string; forked_from?: string }> {
  const res = await fetch(BASE + '/chats/' + encodeURIComponent(sid) + '/fork', { method: 'POST' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${body.slice(0, 200)}`);
  }
  return (await res.json()) as { session_id: string; forked_from?: string };
}

/** POST /api/chats/:sid/archive —— archive the chat (remove from list) */
export async function archiveChat(sid: string): Promise<boolean> {
  const res = await fetch(BASE + '/chats/' + encodeURIComponent(sid) + '/archive', { method: 'POST' });
  return res.ok;
}

/** GET /api/projects/:pid/chats/archived —— archived chat list */
export function listArchivedChats(pid: string): Promise<ChatSummary[]> {
  return req<ChatSummary[]>('/projects/' + encodeURIComponent(pid) + '/chats/archived');
}

/** POST /api/chats/:sid/restore —— restore an archived chat */
export async function restoreChat(sid: string): Promise<boolean> {
  const res = await fetch(BASE + '/chats/' + encodeURIComponent(sid) + '/restore', { method: 'POST' });
  return res.ok;
}

/** POST /api/chats/:sid/promote —— promote to a task (chat context goes into the brief → the new card runs automatically) */
export async function promoteChat(sid: string, input: { title?: string; description?: string }): Promise<{ card_id: string; session_id: string }> {
  const res = await fetch(BASE + '/chats/' + encodeURIComponent(sid) + '/promote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return (await res.json()) as { card_id: string; session_id: string };
}

/** POST /api/chats/:sid/kb —— save to the knowledge base (chat conclusions → KB note) */
export async function saveChatToKb(sid: string, title?: string): Promise<{ note_id: string }> {
  const res = await fetch(BASE + '/chats/' + encodeURIComponent(sid) + '/kb', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(title ? { title } : {}),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  return (await res.json()) as { note_id: string };
}

// ---------- Per-session model selection (server-backed; no optimistic client state) ----------
// Contract:
//   GET  /api/models                  -> { models: [{ provider, model }] }
//   GET  /api/sessions/:sid/model     -> { selected: { provider, model } | null }
//   PUT  /api/sessions/:sid/model     -> { selected: { provider, model } }
//   Errors: 404 unknown session, 400 unsupported model, 409 session not live.

export interface ModelSelection {
  provider: string;
  model: string;
}

export interface ModelOption extends ModelSelection {}

/** HTTP error carrying the status so callers can distinguish 404 / 400 / 409. */
export class ApiRequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
  }
}

function isModelSelection(value: unknown): value is ModelSelection {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.provider === 'string' && v.provider.length > 0
    && typeof v.model === 'string' && v.model.length > 0;
}

async function responseError(res: Response): Promise<ApiRequestError> {
  let detail = res.statusText || 'Request failed';
  try {
    const body = await res.text();
    if (body) detail = body.slice(0, 200);
  } catch { /* ignore */ }
  return new ApiRequestError(res.status, detail);
}

/** GET /api/models —— available provider/model routes */
export async function listModels(): Promise<ModelOption[]> {
  const res = await fetch(BASE + '/models', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw await responseError(res);
  const data = (await res.json()) as { models?: unknown };
  if (!Array.isArray(data?.models)) throw new ApiRequestError(500, 'Invalid model list response');
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const item of data.models) {
    if (!isModelSelection(item)) continue;
    const key = item.provider + '\u0000' + item.model;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: item.provider, model: item.model });
  }
  return out;
}

/** GET /api/sessions/:sid/model —— the session's confirmed selection (null when none was chosen) */
export async function getSessionModel(sid: string): Promise<ModelSelection | null> {
  const res = await fetch(BASE + '/sessions/' + encodeURIComponent(sid) + '/model', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw await responseError(res);
  const data = (await res.json()) as { selected?: unknown };
  if (data?.selected === null || data?.selected === undefined) return null;
  if (!isModelSelection(data.selected)) throw new ApiRequestError(500, 'Invalid session model response');
  return { provider: data.selected.provider, model: data.selected.model };
}

/** PUT /api/sessions/:sid/model —— commit a selection; resolves with the server-confirmed selection */
export async function putSessionModel(sid: string, selection: ModelSelection): Promise<ModelSelection> {
  const res = await fetch(BASE + '/sessions/' + encodeURIComponent(sid) + '/model', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ provider: selection.provider, model: selection.model }),
  });
  if (!res.ok) throw await responseError(res);
  const data = (await res.json()) as { selected?: unknown };
  if (!isModelSelection(data?.selected)) throw new ApiRequestError(500, 'Invalid session model response');
  return { provider: data.selected.provider, model: data.selected.model };
}
