// Responsibility: workflow-aware drawer tab panes —— Brief shows the selected run's
// saved requirement (with an honest card fallback), Trajectory shows recorded
// transitions/branches, Log shows run diagnostics and real mapped sessions (never a
// fake/empty session id), Artifacts shows recorded paths, and Comments explains that
// workflow runs use Retry rather than a comment composer.
import { useMemo } from 'react';
import type { DrawerTab } from '../store/ui';
import type { WorkflowRunDetail, WorkflowSummary, WorkflowTask } from '../api/client';
import { Button } from '../components/Button';
import { Markdown } from '../components/Markdown';
// @ts-expect-error pure helper ships no type declarations (allowJs is off by design)
import { normalizeWorkflowDetail, workflowBriefModel, workflowArtifactState, workflowMappedSessions } from './workflowDetail.mjs';

type NormalizedWorkflowDetail = NonNullable<WorkflowRunDetail['detail']>;
type ArtifactState = 'loading' | 'error' | 'unavailable' | 'recorded' | 'reported' | 'none';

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
}: WorkflowDetailPaneProps) {
  const detail = useMemo<NormalizedWorkflowDetail | null>(
    () => normalizeWorkflowDetail(runDetail?.detail) as NormalizedWorkflowDetail | null,
    [runDetail],
  );

  const status = runDetail?.status ?? summary?.status ?? '';
  const stage = runDetail?.stage ?? summary?.stage ?? '';
  const runId = runDetail?.run_id ?? summary?.run_id ?? '';
  const tasks: WorkflowTask[] = runDetail?.tasks ?? summary?.tasks ?? [];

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
