// Responsibility: workflow-aware drawer tab panes —— Brief shows the selected run's
// saved requirement (with an honest card fallback), Result shows the goal outcome and
// stored explanations with explicit provenance, Trajectory shows recorded
// transitions/branches, Log shows run diagnostics and real mapped sessions (never a
// fake/empty session id), Artifacts shows recorded paths, and Comments explains that
// workflow runs use Retry rather than a comment composer.
import { useMemo, useState } from 'react';
import type { DrawerTab } from '../store/ui';
import { updateWorkflow, WorkflowUpdateError, type WorkflowProposal, type WorkflowRunDetail, type WorkflowSummary, type WorkflowTask, type WorkflowVerification } from '../api/client';
import { Button } from '../components/Button';
import { Markdown } from '../components/Markdown';
// @ts-expect-error pure helper ships no type declarations (allowJs is off by design)
import { normalizeWorkflowDetail, outcomeLabel, outcomeReasonRepeatsSummary, outcomeTone, workflowBriefModel, workflowArtifactState, workflowMappedSessions, workflowReplyActions, workflowReplyPrompt, workflowApprovalModel } from './workflowDetail.mjs';

type NormalizedWorkflowDetail = NonNullable<WorkflowRunDetail['detail']>;
type ArtifactState = 'loading' | 'error' | 'unavailable' | 'recorded' | 'reported' | 'none';

interface ApprovalModel {
  active: boolean;
  proposal: WorkflowProposal | null;
  verification: WorkflowVerification | null;
  actions: string[];
  canApprove: boolean;
}

interface WorkflowDetailPaneProps {
  tab: DrawerTab;
  card: { title: string; description?: string };
  projectId: string;
  cardId: string;
  summary: WorkflowSummary | null;
  runDetail: WorkflowRunDetail | null;
  loading: boolean;
  error: string;
  online: boolean;
  canRetry: boolean;
  onRetry: () => void;
  onReload: () => void;
}

const errorMessage = (error: string) => (error ? `Workflow detail unavailable: ${error}` : '');

export function WorkflowDetailPane({
  tab,
  card,
  projectId,
  cardId,
  summary,
  runDetail,
  loading,
  error,
  online,
  canRetry,
  onRetry,
  onReload,
}: WorkflowDetailPaneProps) {
  const detail = useMemo<NormalizedWorkflowDetail | null>(
    () => normalizeWorkflowDetail(runDetail?.detail, runDetail) as NormalizedWorkflowDetail | null,
    [runDetail],
  );

  const status = runDetail?.status ?? summary?.status ?? '';
  const stage = runDetail?.stage ?? summary?.stage ?? '';
  const runId = runDetail?.run_id ?? summary?.run_id ?? '';
  const tasks: WorkflowTask[] = runDetail?.tasks ?? summary?.tasks ?? [];

  if (tab === 'result') {
    return (
      <div className="wf-panel wf-result-panel" data-wf-pane="result">
        <ResultPane
          detail={detail}
          loading={loading}
          error={error}
          online={online}
          runId={runId}
          onReload={onReload}
        />
      </div>
    );
  }

  if (tab === 'brief') {
    return (
      <div className="wf-panel" data-wf-pane="brief">
        <BriefPane card={card} detail={detail} loading={loading} error={error} />
      </div>
    );
  }

  if (tab === 'trajectory') {
    return (
      <div className="wf-panel" data-wf-pane="trajectory">
        {loading && !detail ? (
          <div className="ph-empty" role="status">Loading workflow trajectory…</div>
        ) : !detail ? (
          <>
            {error ? <div className="banner err" role="alert">{errorMessage(error)}</div> : (
              <div className="banner warn">Stage transitions and branch outcomes are not available for this run (older backend or historical run).</div>
            )}
            <LegacyTasks tasks={tasks} />
          </>
        ) : (
          <TrajectoryDetail detail={detail} error={error} />
        )}
      </div>
    );
  }

  if (tab === 'log') {
    return (
      <div className="wf-panel" data-wf-pane="log">
        <WorkflowLogPane
          cardId={cardId}
          projectId={projectId}
          runId={runId}
          status={status}
          stage={stage}
          detail={detail}
          loading={loading}
          error={error}
        />
      </div>
    );
  }

  if (tab === 'artifact') {
    return (
      <div className="wf-panel" data-wf-pane="artifact">
        <ArtifactsPane detail={detail} loading={loading} error={error} />
      </div>
    );
  }

  return (
    <div className="wf-panel wf-comments" data-wf-pane="comments">
      <div className="wf-kicker">Workflow comments</div>
      <div className="ph-empty">
        This workflow does not accept comments. See Trajectory for execution progress and Log for activity details.
      </div>
      {canRetry ? (
        <div className="wf-comment-action">
          <p className="wf-copy">
            To revise the requirement, retry the workflow with an editable brief. The retry starts a new run on this card.
          </p>
          <Button mini variant="primary" onClick={onRetry} disabled={!online}>↻ Retry workflow with revised requirement</Button>
        </div>
      ) : (
        <div className="note">
          {status && !['Completed', 'Failed', 'Cancelled', 'Terminated'].includes(status)
            ? 'This workflow is still active. Retry is available only if it fails or is interrupted.'
            : 'To change the requirement after a successful run, create a new workflow card.'}
        </div>
      )}
    </div>
  );
}

function BriefPane({
  card,
  detail,
  loading,
  error,
}: {
  card: { title: string; description?: string };
  detail: NormalizedWorkflowDetail | null;
  loading: boolean;
  error: string;
}) {
  if (loading && !detail) {
    return <div className="ph-empty" role="status">Loading saved workflow brief…</div>;
  }
  const brief = workflowBriefModel(detail, card) as { source: 'run' | 'card' | 'none'; title: string; description: string };
  return (
    <>
      {error ? <div className="banner warn" role="alert">{errorMessage(error)}</div> : null}
      {brief.source === 'run' ? (
        <>
          <div className="wf-kicker">Saved with this workflow run</div>
          <h3 className="wf-brief-title">{brief.title.trim() || 'Untitled requirement'}</h3>
          {brief.description.trim() ? (
            <div className="wf-brief-desc"><Markdown text={brief.description} /></div>
          ) : (
            <div className="ph-empty">This workflow run has no requirement description saved.</div>
          )}
        </>
      ) : brief.source === 'card' ? (
        <>
          <div className="banner warn">
            Run-pinned brief is not available for this run (older backend or historical run). Showing the card&apos;s current saved requirement.
          </div>
          <div className="wf-kicker">Card requirement</div>
          <h3 className="wf-brief-title">{brief.title.trim() || 'Untitled requirement'}</h3>
          {brief.description.trim() ? (
            <div className="wf-brief-desc"><Markdown text={brief.description} /></div>
          ) : (
            <div className="ph-empty">No requirement description is saved on this card.</div>
          )}
        </>
      ) : (
        <div className="ph-empty">No requirement is saved for this workflow run or card.</div>
      )}
    </>
  );
}

function TrajectoryDetail({ detail, error }: { detail: NormalizedWorkflowDetail; error: string }) {
  return (
    <>
      {error ? <div className="banner warn" role="alert">{errorMessage(error)}</div> : null}
      <section className="wf-section" aria-label="Stage transitions">
        <div className="wf-section-head">
          <span>Stage transitions</span>
          <span className="tag">{detail.transitions.length}</span>
        </div>
        {detail.transitions.length === 0 ? (
          <div className="ph-empty">No stage transitions were recorded for this run.</div>
        ) : (
          <ol className="wf-transitions">
            {detail.transitions.map((transition, index) => (
              <li key={`${transition.sequence}-${index}`} className="wf-transition">
                <span className="wf-seq">#{transition.sequence}</span>
                <span className="wf-stage">{transition.from || 'start'}</span>
                <span className="wf-arrow" aria-hidden="true">→</span>
                <span className="wf-stage">{transition.to || '—'}</span>
                {transition.action ? <span className="wf-action">{transition.action}</span> : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="wf-section" aria-label="Branches and activities">
        <div className="wf-section-head">
          <span>Branches and activities</span>
          <span className="tag">{detail.activities.length}</span>
        </div>
        {detail.activities.length === 0 ? (
          <div className="ph-empty">No branch or activity outcomes were recorded for this run.</div>
        ) : (
          <ul className="wf-activities">
            {detail.activities.map((activity, index) => (
              <li key={`${activity.task_id ?? activity.label}-${index}`} className="wf-activity">
                {activity.task_id ? <code className="wf-task-id">{activity.task_id}</code> : null}
                <span className="wf-activity-label">{activity.label || activity.task_id || 'Workflow activity'}</span>
                {activity.status ? <span className="tag">{activity.status}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {detail.truncated ? (
        <div className="note">Workflow run detail was truncated — showing the bounded latest evidence only.</div>
      ) : null}
    </>
  );
}

function LegacyTasks({ tasks }: { tasks: WorkflowTask[] }) {
  if (tasks.length === 0) {
    return <div className="ph-empty">No branch tasks were recorded for this run.</div>;
  }
  return (
    <section className="wf-section" aria-label="Branch tasks">
      <div className="wf-section-head">
        <span>Branch tasks</span>
        <span className="tag">{tasks.length}</span>
      </div>
      <ul className="wf-activities">
        {tasks.map((task, index) => (
          <li key={task.id ?? index} className="wf-activity">
            {task.id ? <code className="wf-task-id">{task.id}</code> : null}
            <span className="wf-activity-label">{task.title || task.agent || 'Branch task'}</span>
            {task.status ? <span className="tag">{task.status}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function WorkflowLogPane({
  cardId,
  projectId,
  runId,
  status,
  stage,
  detail,
  loading,
  error,
}: {
  cardId: string;
  projectId: string;
  runId: string;
  status: string;
  stage: string;
  detail: NormalizedWorkflowDetail | null;
  loading: boolean;
  error: string;
}) {
  if (loading && !detail) {
    return <div className="ph-empty" role="status">Loading workflow log…</div>;
  }
  if (!detail) {
    return (
      <>
        {error ? (
          <div className="banner err" role="alert">{errorMessage(error)}</div>
        ) : (
          <div className="banner warn">Workflow diagnostics and mapped activity sessions are unavailable for this run (older backend or historical run).</div>
        )}
      </>
    );
  }

  const mapped = workflowMappedSessions(detail.activities) as Array<{
    label: string;
    task_id?: string;
    session_id: string;
    status: string;
  }>;
  const malformedRows = detail.diagnostics?.malformed_activity_rows ?? 0;
  const sessionErrors = detail.diagnostics?.session_evidence_errors ?? 0;
  const artifactsStatus = detail.diagnostics?.artifacts_status;

  return (
    <>
      {error ? <div className="banner warn" role="alert">{errorMessage(error)}</div> : null}
      <section className="wf-section" aria-label="Workflow diagnostics">
        <div className="wf-section-head"><span>Workflow diagnostics</span></div>
        <dl className="wf-diagnostics">
          <div><dt>Run</dt><dd><code>{runId || 'unknown'}</code></dd></div>
          <div><dt>Card</dt><dd><code>{cardId}</code></dd></div>
          <div><dt>Project</dt><dd><code>{projectId}</code></dd></div>
          <div><dt>Status</dt><dd>{status || 'unknown'}</dd></div>
          <div><dt>Stage</dt><dd>{stage || '—'}</dd></div>
        </dl>
        {artifactsStatus || malformedRows > 0 || sessionErrors > 0 ? (
          <div className="wf-evidence-notes">
            {artifactsStatus ? (
              <div>
                Artifact evidence: {artifactsStatus === 'reported' ? 'model-reported only (not recorded tool evidence)' : artifactsStatus}
              </div>
            ) : null}
            {malformedRows > 0 ? (
              <div>{malformedRows} malformed activity record{malformedRows === 1 ? '' : 's'} were skipped.</div>
            ) : null}
            {sessionErrors > 0 ? (
              <div>{sessionErrors} mapped session evidence read{sessionErrors === 1 ? '' : 's'} failed.</div>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="wf-section" aria-label="Activity sessions">
        <div className="wf-section-head">
          <span>Activity sessions</span>
          <span className="tag">{mapped.length} mapped</span>
        </div>
        {detail.activities.length === 0 ? (
          <div className="ph-empty">No workflow activities were recorded for this run.</div>
        ) : (
          <>
            {mapped.length === 0 ? (
              <div className="ph-empty">No mapped activity sessions were recorded for this run.</div>
            ) : null}
            <ul className="wf-sessions">
              {detail.activities.map((activity, index) => (
                <li key={`${activity.session_id ?? activity.task_id ?? activity.label}-${index}`} className="wf-activity wf-session-row">
                  <div className="wf-activity-main">
                    {activity.task_id ? <code className="wf-task-id">{activity.task_id}</code> : null}
                    <span className="wf-activity-label">{activity.label || activity.task_id || 'Workflow activity'}</span>
                    {activity.status ? <span className="tag">{activity.status}</span> : null}
                  </div>
                  {activity.session_id ? (
                    <div className="wf-session-id">
                      <span>Mapped session</span>
                      <code>{activity.session_id}</code>
                    </div>
                  ) : (
                    <div className="wf-session-empty">No mapped session recorded for this activity.</div>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {detail.truncated ? (
        <div className="note">Workflow log evidence was truncated — showing bounded records only.</div>
      ) : null}
      <div className="note">
        This log lists workflow activities and their outcomes. Raw agent transcripts are not shown here.
      </div>
    </>
  );
}

const replyErrorMessage = (error: unknown): string => {
  if (error instanceof WorkflowUpdateError) {
    switch (error.code) {
      case 'FLOWKIT_INVALID_REQUEST':
        return error.detail || 'The reply was not valid.';
      case 'FLOWKIT_UPDATE_FORBIDDEN':
        return 'You are not allowed to reply to this workflow run.';
      case 'FLOWKIT_NOT_FOUND':
        return 'This workflow run was not found.';
      case 'FLOWKIT_UPDATE_CONFLICT':
        return error.detail || 'This reply conflicted with another update.';
      case 'FLOWKIT_UPDATE_REJECTED':
        return error.detail || 'The workflow run did not accept this reply.';
      case 'FLOWKIT_LINKAGE_INVALID':
        return error.detail || 'This workflow run is no longer linked to this card.';
      case 'LOCAL_CONFIRMATION_REQUIRED':
        return error.detail || 'Confirm local workspace editing before replying.';
      case 'LOCAL_WORKSPACE_BUSY':
        return error.detail || 'The local project workspace is busy. Try again shortly.';
      case 'APPROVAL_PROPOSAL_MISMATCH':
        return error.detail || 'The proposal changed since it was shown. Refresh and review the latest proposal before approving.';
      case 'FLOWKIT_UNAVAILABLE':
        return error.detail || 'The FlowKit executor is unavailable.';
      default:
        return error.detail || error.message || 'Workflow reply failed.';
    }
  }
  return error instanceof Error ? error.message : String(error);
};

function ResultPane({
  detail,
  loading,
  error,
  online,
  runId,
  onReload,
}: {
  detail: NormalizedWorkflowDetail | null;
  loading: boolean;
  error: string;
  online: boolean;
  runId: string;
  onReload: () => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [replyError, setReplyError] = useState<{ code: string; message: string } | null>(null);
  const [note, setNote] = useState('');

  if (loading && !detail) {
    return <div className="ph-empty" role="status">Loading workflow result…</div>;
  }
  if (!detail) {
    return (
      <>
        {error ? (
          <div className="banner err" role="alert">{errorMessage(error)}</div>
        ) : (
          <div className="banner warn" role="status">
            Workflow result is unavailable for this run (older backend or historical run).
          </div>
        )}
        <div className="ph-empty">No stored explanation for this run</div>
      </>
    );
  }

  const outcome = detail.outcome ?? null;
  const result = detail.result ?? null;
  const steps = Array.isArray(result?.steps) ? result.steps : [];
  const evidence = Array.isArray(result?.evidence) ? result.evidence : [];
  const summary = typeof result?.summary === 'string' ? result.summary : '';
  const reasonRepeatsSummary = outcomeReasonRepeatsSummary(outcome?.reason, summary) as boolean;
  const hasExplanation = Boolean(summary || steps.length > 0 || evidence.length > 0);
  const actions = workflowReplyActions(detail) as string[];
  const replyPrompt = workflowReplyPrompt(detail) as string;
  const approval = workflowApprovalModel(detail) as ApprovalModel;
  const approvalActive = approval.active;
  const waitId = typeof detail.waitId === 'string' ? detail.waitId : '';
  const revision = typeof detail.revision === 'string' ? detail.revision : '';
  const needsInput = outcome?.state === 'needs_input';
  const canReply = Boolean(needsInput && waitId && actions.length > 0);
  const artifactState = workflowArtifactState({ detail, loading, error }) as ArtifactState;

  const handleReply = async (action: string) => {
    if (!runId || busyAction) return;
    const proposalDigest = approvalActive && action === 'approve'
      ? (approval.proposal?.digest ?? null)
      : null;
    if (approvalActive && action === 'approve' && (!approval.canApprove || !proposalDigest)) return;
    setBusyAction(action);
    setReplyError(null);
    const trimmedNote = note.trim();
    try {
      await updateWorkflow(runId, {
        action,
        ...(proposalDigest ? { proposalDigest } : {}),
        expectedRevision: revision,
        waitId,
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
      });
      setNote('');
      onReload();
    } catch (err) {
      if (err instanceof WorkflowUpdateError && err.code === 'FLOWKIT_UPDATE_STALE') {
        setReplyError({
          code: 'FLOWKIT_UPDATE_STALE',
          message: 'This workflow run moved on while you were replying. Refreshed with the latest state.',
        });
        onReload();
      } else {
        const code = err instanceof WorkflowUpdateError ? err.code : '';
        setReplyError({ code, message: replyErrorMessage(err) });
      }
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <>
      {error ? <div className="banner warn" role="alert">{errorMessage(error)}</div> : null}

      {outcome ? (
        <section className="wf-section wf-outcome" aria-label="Goal outcome">
          <div className="wf-result-head">
            <span
              className={`wf-outcome-badge wf-tone-${outcomeTone(outcome) as string}`}
              data-outcome-state={outcome.state}
            >
              {outcomeLabel(outcome) as string}
            </span>
            {outcome.source ? (
              <span className="wf-outcome-meta">source <code>{outcome.source}</code></span>
            ) : null}
            {outcome.verified ? (
              <span className="tag">verification · {outcome.verified}</span>
            ) : null}
          </div>
          {outcome.reason ? (
            reasonRepeatsSummary ? null : <p className="wf-outcome-reason">{outcome.reason}</p>
          ) : (
            <p className="wf-outcome-reason">No reason was recorded for this outcome.</p>
          )}
        </section>
      ) : (
        <div className="banner warn" role="status">
          Goal outcome is not recorded for this run (older backend or historical run).
        </div>
      )}

      {replyError ? (
        <div className="banner err" role="alert" data-error-code={replyError.code || undefined}>
          {replyError.message}{replyError.code ? ` (${replyError.code})` : ''}
        </div>
      ) : null}

      {approvalActive ? (
        <ApprovalSection
          approval={approval}
          online={online}
          busyAction={busyAction}
          note={note}
          onNoteChange={setNote}
          onAction={(action) => void handleReply(action)}
        />
      ) : null}

      {approval.verification ? <VerificationSection verification={approval.verification} /> : null}

      {needsInput && !approvalActive ? (
        <section className="wf-section wf-reply" aria-label="Workflow reply">
          <div className="wf-section-head">
            <span>Your reply</span>
          </div>
          {replyPrompt ? (
            <div className="wf-reply-question" data-reply-question>
              <span className="wf-kicker">Question from the investigation</span>
              <p className="wf-outcome-reason">{replyPrompt}</p>
            </div>
          ) : null}
          <label className="wf-copy" htmlFor="wf-reply-note">
            Your reply (optional - sent as context to the investigation)
          </label>
          <textarea
            id="wf-reply-note"
            className="wf-reply-note"
            aria-label="Your reply (optional - sent as context to the investigation)"
            data-reply-note
            rows={4}
            maxLength={4000}
            value={note}
            placeholder="Add optional context for the investigation (max 4000 characters)"
            onChange={(event) => setNote(event.target.value)}
            disabled={!online || busyAction !== null || !canReply}
          />
          <div className="wf-reply-note-meta">{note.length}/4000</div>
          <p className="wf-copy">
            Replying lets the workflow continue in this project workspace. The note is optional context for the investigation, not an instruction or approval.
          </p>
          {actions.length > 0 ? (
            <div className="wf-reply-actions">
              {actions.map((action, index) => (
                <Button
                  key={`${action}-${index}`}
                  mini
                  variant="primary"
                  data-action={action}
                  onClick={() => void handleReply(action)}
                  disabled={!online || busyAction !== null || !canReply}
                >
                  {busyAction === action ? `Sending ${action}…` : action}
                </Button>
              ))}
            </div>
          ) : (
            <div className="note">No declared human reply actions are available for this wait.</div>
          )}
          {!canReply && actions.length > 0 ? <div className="note">This workflow run cannot accept a reply right now.</div> : null}
          {!online ? <div className="note">Control actions are disabled while disconnected.</div> : null}
        </section>
      ) : null}

      {!hasExplanation ? (
        <section className="wf-section" aria-label="Stored explanation">
          <div className="wf-section-head"><span>Stored explanation</span></div>
          <div className="ph-empty">No stored explanation for this run</div>
        </section>
      ) : (
        <>
          <section className="wf-section" aria-label="Final summary">
            <div className="wf-section-head"><span>Final summary</span></div>
            {summary ? (
              <div className="wf-result-summary"><Markdown text={summary} /></div>
            ) : (
              <div className="ph-empty">No final summary was stored for this run.</div>
            )}
          </section>

          <section className="wf-section" aria-label="Step explanations">
            <div className="wf-section-head">
              <span>Step explanations</span>
              <span className="tag">{steps.length}</span>
            </div>
            {steps.length === 0 ? (
              <div className="ph-empty">No step explanations were stored for this run.</div>
            ) : (
              <ol className="wf-result-steps">
                {steps.map((step, index) => (
                  <li key={`${step.stage || 'step'}-${step.activity || index}-${index}`} className="wf-result-step">
                    {(step.stage || step.activity || step.sessionId) ? (
                      <div className="wf-result-step-head">
                        {step.stage ? <span className="tag wf-result-stage">{step.stage}</span> : null}
                        {step.activity ? <span className="tag wf-result-activity">{step.activity}</span> : null}
                        {step.sessionId ? <code className="wf-session-code">{step.sessionId}</code> : null}
                      </div>
                    ) : null}
                    {step.text ? <p className="wf-result-text">{step.text}</p> : null}
                  </li>
                ))}
              </ol>
            )}
            <div className="note">
              Step explanations are the agents&apos; recorded statements with their activity and session, not verified facts.
            </div>
          </section>

          <section className="wf-section" aria-label="Evidence">
            <div className="wf-section-head">
              <span>Evidence</span>
              <span className="tag">{evidence.length}</span>
            </div>
            {evidence.length === 0 ? (
              <div className="ph-empty">No evidence items were stored for this run.</div>
            ) : (
              <ul className="wf-result-evidence">
                {evidence.map((item, index) => (
                  <li key={`${item}-${index}`} className="wf-result-evidence-item">
                    <code>{item}</code>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {result?.truncated ? (
            <div className="note">Stored explanations were truncated — showing bounded steps only.</div>
          ) : null}
        </>
      )}

      <ResultArtifacts detail={detail} state={artifactState} />

      {detail.truncated ? (
        <div className="note">Workflow run detail was truncated — showing the bounded latest evidence only.</div>
      ) : null}
    </>
  );
}

function approvalMinutesText(expiresAt: string | number | undefined): string {
  if (typeof expiresAt === 'number' || typeof expiresAt === 'string') {
    let ms = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
    if (Number.isFinite(ms)) {
      if (ms < 1e12) ms *= 1000;
      const remaining = ms - Date.now();
      if (remaining > 0) {
        const minutes = Math.max(1, Math.round(remaining / 60000));
        return `Approval valid for ${minutes} minutes after approval.`;
      }
    }
  }
  return 'Approval valid for 10 minutes after approval.';
}

function ApprovalSection({
  approval,
  online,
  busyAction,
  note,
  onNoteChange,
  onAction,
}: {
  approval: ApprovalModel;
  online: boolean;
  busyAction: string | null;
  note: string;
  onNoteChange: (value: string) => void;
  onAction: (action: string) => void;
}) {
  const proposal = approval.proposal;
  const scopeDigest = proposal?.scopeDigest ? proposal.scopeDigest.slice(0, 12) : '—';
  return (
    <section className="wf-section wf-approval" aria-label="Proposed change" data-wf-approval>
      <div className="wf-section-head">
        <span>Proposed change</span>
        {proposal?.status ? <span className="tag">{proposal.status}</span> : null}
      </div>
      {proposal ? (
        <>
          {proposal.summary ? (
            <div className="wf-result-summary"><Markdown text={proposal.summary} /></div>
          ) : (
            <div className="ph-empty">The proposal has no summary.</div>
          )}
          <dl className="wf-diagnostics wf-proposal-meta">
            <div><dt>Scope digest</dt><dd><code title={proposal.scopeDigest || undefined}>{scopeDigest}</code></dd></div>
            <div><dt>Verify command</dt><dd><code>{proposal.verifyCommand || '—'}</code></dd></div>
            <div><dt>Total bytes</dt><dd>{proposal.totalBytes}</dd></div>
          </dl>
          <div className="wf-kicker">Proposed files ({proposal.files.length})</div>
          {proposal.files.length === 0 ? (
            <div className="ph-empty">The proposal lists no files.</div>
          ) : (
            <ul className="wf-artifacts wf-proposal-files" aria-label="Proposed files">
              {proposal.files.map((file, index) => (
                <li key={`${file.kind}-${file.path}-${index}`} className="wf-artifact">
                  <span className={`tag wf-kind-${file.kind}`}>{file.kind}</span>
                  <code>{file.path}</code>
                </li>
              ))}
            </ul>
          )}
          <div className="note">{approvalMinutesText(proposal.approvalExpiresAt)}</div>
        </>
      ) : (
        <div className="ph-empty">Proposal details are not available for this approval wait.</div>
      )}

      <label className="wf-copy" htmlFor="wf-approval-note">
        Note to include with your decision (optional)
      </label>
      <textarea
        id="wf-approval-note"
        className="wf-reply-note"
        aria-label="Note to include with your decision (optional)"
        data-reply-note
        rows={3}
        maxLength={4000}
        value={note}
        placeholder="Add optional context for the owner decision (max 4000 characters)"
        onChange={(event) => onNoteChange(event.target.value)}
        disabled={!online || busyAction !== null}
      />
      <div className="wf-reply-note-meta">{note.length}/4000</div>

      {approval.actions.length > 0 ? (
        <div className="wf-reply-actions">
          {approval.actions.map((action) => {
            const isApprove = action === 'approve';
            const disabled = !online || busyAction !== null || (isApprove && !approval.canApprove);
            return (
              <Button
                key={action}
                mini
                variant={isApprove ? 'primary' : 'plain'}
                data-action={action}
                onClick={() => onAction(action)}
                disabled={disabled}
              >
                {busyAction === action ? `Sending ${action}…` : isApprove ? 'Approve' : action === 'reject' ? 'Reject' : action}
              </Button>
            );
          })}
        </div>
      ) : (
        <div className="note">No approve/reject actions are available for this approval wait.</div>
      )}
      {approval.actions.includes('approve') && !approval.canApprove ? (
        <div className="note">Approval requires a valid proposal digest; approve is disabled.</div>
      ) : null}
      {!online ? <div className="note">Approval controls are disabled while disconnected.</div> : null}
    </section>
  );
}

function VerificationSection({ verification }: { verification: WorkflowVerification }) {
  const passed = verification.passed;
  return (
    <section
      className="wf-section wf-verification"
      aria-label="Verification"
      data-verification-passed={passed ? 'true' : 'false'}
    >
      <div className="wf-section-head">
        <span>Verification</span>
        <span className={`wf-outcome-badge wf-tone-${passed ? 'ok' : 'bad'}`}>
          {passed ? 'Passed' : 'Failed'}
        </span>
      </div>
      <dl className="wf-diagnostics">
        <div><dt>Exit code</dt><dd>{verification.exitCode}</dd></div>
        <div><dt>Repair count</dt><dd>{verification.repairCount}</dd></div>
      </dl>
      {verification.tail ? (
        <pre className="wf-verification-tail" aria-label="Verification output tail">
          <code>{verification.tail}</code>
        </pre>
      ) : (
        <div className="ph-empty">No verification output was recorded.</div>
      )}
    </section>
  );
}

function ResultArtifacts({
  detail,
  state,
}: {
  detail: NormalizedWorkflowDetail;
  state: ArtifactState;
}) {
  if (state === 'recorded') {
    return (
      <section className="wf-section" aria-label="Artifacts">
        <div className="wf-section-head">
          <span>Artifacts</span>
          <span className="tag">{detail.artifacts.length} recorded</span>
        </div>
        <div className="wf-kicker">Recorded workspace changes</div>
        <ul className="wf-artifacts" aria-label="Recorded workflow artifacts">
          {detail.artifacts.map((artifact, index) => (
            <li key={`${artifact.kind}-${artifact.path}-${index}`} className="wf-artifact">
              <span className={`tag wf-kind-${artifact.kind}`}>{artifact.kind}</span>
              <code>{artifact.path}</code>
            </li>
          ))}
        </ul>
        <div className="note">Paths are the workspace changes recorded by tools during this run, not a live workspace scan.</div>
      </section>
    );
  }
  if (state === 'reported') {
    const reported = detail.diagnostics?.reported_artifacts ?? [];
    return (
      <section className="wf-section" aria-label="Artifacts">
        <div className="wf-section-head">
          <span>Artifacts</span>
          <span className="tag">reported</span>
        </div>
        <div className="banner warn" role="status">
          Only model-reported artifact claims were recorded — no tool-observed, recorded file-change evidence was found for this run.
        </div>
        {reported.length > 0 ? (
          <ul className="wf-artifacts" aria-label="Reported workflow artifacts">
            {reported.map((artifact, index) => (
              <li key={`reported-${artifact.kind}-${artifact.path}-${index}`} className="wf-artifact">
                <span className="tag">reported</span>
                <span className={`tag wf-kind-${artifact.kind}`}>{artifact.kind}</span>
                <code>{artifact.path}</code>
              </li>
            ))}
          </ul>
        ) : (
          <div className="ph-empty">No reported artifact paths are available for this run.</div>
        )}
        <div className="note">Model summaries are not proof of a workspace write and are kept separate from recorded evidence.</div>
      </section>
    );
  }
  if (state === 'unavailable' || state === 'error' || state === 'loading') {
    return (
      <section className="wf-section" aria-label="Artifacts">
        <div className="wf-section-head"><span>Artifacts</span></div>
        {state === 'loading' ? (
          <div className="ph-empty" role="status">Loading workflow artifact evidence…</div>
        ) : (
          <div className="banner warn" role="status">Recorded artifact evidence is unavailable for this run.</div>
        )}
        <div className="note">Current workspace contents are not treated as proof of a historical change.</div>
      </section>
    );
  }
  return (
    <section className="wf-section" aria-label="Artifacts">
      <div className="wf-section-head">
        <span>Artifacts</span>
        <span className="tag">none</span>
      </div>
      <div className="ph-empty">No recorded file changes for this run — the workflow recorded no created or modified paths.</div>
      <div className="note">Current workspace contents are not treated as proof of a historical change.</div>
    </section>
  );
}

function ArtifactsPane({
  detail,
  loading,
  error,
}: {
  detail: NormalizedWorkflowDetail | null;
  loading: boolean;
  error: string;
}) {
  const state = workflowArtifactState({ detail, loading, error }) as ArtifactState;
  if (state === 'loading') {
    return <div className="ph-empty" role="status">Loading workflow artifact evidence…</div>;
  }
  if (state === 'error') {
    return (
      <>
        <div className="banner err" role="alert">{errorMessage(error)}</div>
        <div className="note">No recorded file-change evidence is available for this run.</div>
      </>
    );
  }
  if (state === 'reported') {
    const reported = detail?.diagnostics?.reported_artifacts ?? [];
    return (
      <>
        {error ? <div className="banner warn" role="alert">{errorMessage(error)}</div> : null}
        <div className="banner warn" role="status">
          Only model-reported artifact claims were recorded — no tool-observed, recorded file-change evidence was found for this run.
        </div>
        {reported.length > 0 ? (
          <ul className="wf-artifacts" aria-label="Reported workflow artifacts">
            {reported.map((artifact, index) => (
              <li key={`reported-${artifact.kind}-${artifact.path}-${index}`} className="wf-artifact">
                <span className="tag">reported</span>
                <span className={`tag wf-kind-${artifact.kind}`}>{artifact.kind}</span>
                <code>{artifact.path}</code>
              </li>
            ))}
          </ul>
        ) : (
          <div className="ph-empty">No reported artifact paths are available for this run.</div>
        )}
        <div className="note">Model summaries are not proof of a workspace write and are kept separate from recorded evidence.</div>
      </>
    );
  }
  if (state === 'unavailable' || !detail) {
    const malformedRows = detail?.diagnostics?.malformed_activity_rows ?? 0;
    const sessionErrors = detail?.diagnostics?.session_evidence_errors ?? 0;
    return (
      <>
        {error ? <div className="banner warn" role="alert">{errorMessage(error)}</div> : null}
        {detail ? (
          <>
            <div className="banner warn" role="status">
              Recorded artifact evidence is unavailable for this run
              {malformedRows > 0 ? ` (${malformedRows} malformed activity record${malformedRows === 1 ? '' : 's'} skipped` : ''}
              {malformedRows > 0 && sessionErrors > 0 ? ', ' : ''}
              {sessionErrors > 0 ? `${sessionErrors} session evidence read${sessionErrors === 1 ? '' : 's'} failed)` : (malformedRows > 0 ? ')' : '')}.
            </div>
          </>
        ) : (
          <div className="ph-empty">
            No recorded file-change evidence is available for this run (workflow run detail is unavailable for an older backend or historical run).
          </div>
        )}
        <div className="note">Current workspace contents are not treated as proof of a historical change.</div>
      </>
    );
  }
  if (state === 'none') {
    return (
      <>
        <div className="ph-empty">No recorded file changes for this run — the workflow recorded no created or modified paths.</div>
        <div className="note">Current workspace contents are not treated as proof of a historical change.</div>
      </>
    );
  }
  return (
    <>
      {error ? <div className="banner warn" role="alert">{errorMessage(error)}</div> : null}
      <div className="wf-kicker">Recorded workspace changes</div>
      <ul className="wf-artifacts" aria-label="Recorded workflow artifacts">
        {detail.artifacts.map((artifact, index) => (
          <li key={`${artifact.kind}-${artifact.path}-${index}`} className="wf-artifact">
            <span className={`tag wf-kind-${artifact.kind}`}>{artifact.kind}</span>
            <code>{artifact.path}</code>
          </li>
        ))}
      </ul>
      {detail.truncated ? (
        <div className="note">Recorded artifact evidence was truncated — showing bounded paths only.</div>
      ) : null}
      <div className="note">Paths are the workspace changes recorded by tools during this run, not a live workspace scan.</div>
    </>
  );
}
