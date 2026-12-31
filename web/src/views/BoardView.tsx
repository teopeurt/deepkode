// Responsibility: Board view —— card board aligned to workflow definition stages.
// Stage columns come from GET /api/workflow-definition (missing/empty definition falls back to
// the trailing "No workflow" bucket); workflow cards bucket by their linked run's stage,
// unknown/empty stages collect in "Other stages", unlinked cards in "No workflow".
// No drag&drop and no manual status marking: stage is run-driven; control via the card detail.
import { useEffect, useMemo, useState } from 'react';
import * as api from '../api/client';
import { useUi, writeHash } from '../store/ui';
import {
  useProjection, cardStatus, latestExecution, cardUnmet, activityText, fmtTime,
  type CardState,
} from '../store/projection';
import { LoadingState } from '../components/LoadingState';
import { StatusPill } from '../components/StatusPill';
import { RetryWorkflowModal } from '../components/modals/RetryWorkflowModal';
import { NewTaskModal } from '../components/modals/NewTaskModal';
// @ts-expect-error pure board module ships no type declarations (allowJs is off by design)
import { boardColumns, canRetryWorkflow, workflowPill } from './workflowBoard.mjs';
// @ts-expect-error pure goal-intake helpers ship no type declarations (allowJs is off by design)
import { buildGoalRequest, interpretChangeResponse, interpretGoalResponse } from './goalIntake.mjs';

interface BoardColumn {
  id: string;
  label: string;
  cards: CardState[];
}

type ColumnTone = 'Pending' | 'Running' | 'Failed' | 'Done';

const shortRunId = (runId: string) => (runId.length > 11 ? runId.slice(0, 11) : runId);

const columnTone = (cards: CardState[]): ColumnTone => {
  const statuses = cards.map((c) => cardStatus(c));
  if (statuses.some((s) => s === 'Running' || s === 'Waiting')) return 'Running';
  if (statuses.some((s) => s === 'Failed')) return 'Failed';
  if (statuses.length > 0 && statuses.every((s) => s === 'Done')) return 'Done';
  return 'Pending';
};

export function BoardView({ pid }: { pid: string }) {
  const cards = useProjection((s) => s.cards[pid] || {});
  const revision = useProjection((s) => s.revision);
  const conn = useProjection((s) => s.conn);
  const loading = useProjection((s) => s.loading);
  const localMode = useProjection((s) => s.localMode);
  const toast = useUi((s) => s.toast);
  const [definition, setDefinition] = useState<api.WorkflowDefinitionShape | null>(null);
  const [defLoading, setDefLoading] = useState(true);
  const [milestoneFilter, setMilestoneFilter] = useState<string | null>(null);
  const [wfById, setWfById] = useState<Record<string, api.WorkflowSummary | null>>({});
  const [retryTarget, setRetryTarget] = useState<string | null>(null);
  const [goalText, setGoalText] = useState('');
  const [goalConfirmLocal, setGoalConfirmLocal] = useState(false);
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalError, setGoalError] = useState('');
  const [goalQuestion, setGoalQuestion] = useState<{ intent: string; question: string } | null>(null);
  const [goalModalText, setGoalModalText] = useState<string | null>(null);
  const [goalChangeChoice, setGoalChangeChoice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.getWorkflowDefinition()
      .then((env) => { if (alive) setDefinition(env.definition); })
      .catch(() => { if (alive) setDefinition(null); })
      .finally(() => { if (alive) setDefLoading(false); });
    return () => { alive = false; };
  }, []);

  // The projection cards do not carry the linked FlowKit run summary; the
  // lightweight card list (GET /projects/:pid/cards) does — merge it by card id,
  // same source WorkflowView uses for its banner/overlay.
  useEffect(() => {
    let alive = true;
    api.listCards(pid)
      .then((list) => {
        if (!alive) return;
        const next: Record<string, api.WorkflowSummary | null> = {};
        for (const c of list ?? []) next[c.id] = c.workflow ?? null;
        setWfById(next);
      })
      .catch(() => { if (alive) setWfById({}); });
    return () => { alive = false; };
  }, [pid, revision]);

  const all = useMemo(
    () =>
      Object.values(cards).map((c) =>
        Object.prototype.hasOwnProperty.call(wfById, c.id)
          ? { ...c, workflow: wfById[c.id] }
          : c,
      ),
    [cards, wfById],
  );
  const filtered = useMemo(
    () => (milestoneFilter ? all.filter((c) => c.milestone === milestoneFilter) : all),
    [all, milestoneFilter],
  );
  const columns = useMemo(
    () => boardColumns(definition, filtered) as BoardColumn[],
    [definition, filtered],
  );

  const openDetail = (cardId: string) => {
    useUi.getState().setRoute({ openId: cardId, tab: 'comments' });
    writeHash(pid, 'board', cardId, 'comments');
  };

  const runCard = async (c: CardState) => {
    if (conn !== 'online') { toast('Control actions are disabled while disconnected'); return; }
    const sid = await useProjection.getState().forkExecution(c.id, undefined);
    if (sid) toast('Execution started');
  };

  const retryCard = async (c: CardState) => {
    if (conn !== 'online') { toast('Control actions are disabled while disconnected'); return; }
    const sid = await useProjection.getState().forkExecution(c.id, undefined);
    if (sid) toast('Rerun = new execution generation (the original event stream is kept for diffing)');
  };

  const submitGoalIntake = async () => {
    const text = goalText.trim();
    if (!text || goalBusy) return;
    if (localMode && !goalConfirmLocal) {
      setGoalError('Confirm editing the original local directory before starting an investigation.');
      return;
    }
    setGoalBusy(true);
    setGoalError('');
    setGoalQuestion(null);
    try {
      const request = buildGoalRequest(goalText, localMode ? goalConfirmLocal : false);
      const body = await api.submitGoal(pid, request);
      const result = interpretGoalResponse(body?.intent === 'investigate' ? 202 : 200, body);
      if (result.mode === 'started') {
        setGoalText('');
        setGoalBusy(false);
        const projection = useProjection.getState();
        void projection.loadProject(pid).then(() => projection.loadCard(result.cardId));
        useUi.getState().setRoute({ openId: result.cardId, tab: 'result' });
        writeHash(pid, 'board', result.cardId, 'result');
        toast('Investigation started');
        return;
      }
      if (result.mode === 'open_modal') {
        setGoalBusy(false);
        setGoalChangeChoice(text);
        return;
      }
      if (result.mode === 'question') {
        setGoalBusy(false);
        setGoalQuestion({ intent: result.intent, question: result.question });
        return;
      }
      setGoalBusy(false);
      setGoalError(result.error || 'Goal request failed');
    } catch (e) {
      setGoalBusy(false);
      const err = e as { status?: number; code?: string; detail?: string; message?: string };
      const interpreted = interpretGoalResponse(err?.status ?? 503, {
        error: err?.detail ?? err?.message ?? 'Goal request failed',
        code: err?.code,
      });
      setGoalError(interpreted.mode === 'error' ? (interpreted.error || 'Goal request failed') : (err?.message || 'Goal request failed'));
    }
  };

  const startChangeRun = async () => {
    const text = (goalChangeChoice ?? goalText).trim();
    if (!text || goalBusy) return;
    if (localMode && !goalConfirmLocal) {
      setGoalError('Confirm editing the original local directory before starting a change run.');
      return;
    }
    setGoalBusy(true);
    setGoalError('');
    setGoalQuestion(null);
    try {
      const request = buildGoalRequest(text, localMode ? goalConfirmLocal : false);
      const body = await api.submitChange(pid, request);
      const looksStarted = Boolean(body && typeof (body as { card_id?: unknown }).card_id === 'string');
      const interpreted = interpretChangeResponse(looksStarted ? 202 : 200, body);
      if (interpreted.mode === 'started') {
        setGoalBusy(false);
        setGoalText('');
        setGoalChangeChoice(null);
        const projection = useProjection.getState();
        void projection.loadProject(pid).then(() => projection.loadCard(interpreted.cardId));
        useUi.getState().setRoute({ openId: interpreted.cardId, tab: 'result' });
        writeHash(pid, 'board', interpreted.cardId, 'result');
        toast('Change run started — approval required');
        return;
      }
      setGoalBusy(false);
      if (interpreted.mode === 'question') {
        setGoalQuestion({ intent: interpreted.intent, question: interpreted.question });
      } else {
        setGoalError(interpreted.error || 'Change request failed');
      }
    } catch (e) {
      setGoalBusy(false);
      const err = e as { status?: number; code?: string; detail?: string; message?: string };
      const interpreted = interpretChangeResponse(err?.status ?? 503, {
        error: err?.detail ?? err?.message ?? 'Change request failed',
        code: err?.code,
      });
      setGoalError(interpreted.mode === 'error' ? (interpreted.error || 'Change request failed') : (err?.message || 'Change request failed'));
    }
  };

  const goalPanel = (
    <div
      className="kgoal-panel"
      style={{
        margin: '0 20px 8px',
        padding: 10,
        border: '1px solid var(--line)',
        borderRadius: 8,
        background: 'var(--surface)',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <label htmlFor="goal-intake-text" style={{ fontSize: 11.5, color: 'var(--text2)' }}>New goal</label>
      <textarea
        id="goal-intake-text"
        rows={2}
        value={goalText}
        disabled={goalBusy}
        onChange={(e) => { setGoalText(e.target.value); setGoalError(''); setGoalQuestion(null); setGoalChangeChoice(null); }}
        placeholder="Describe a goal: investigate the codebase, or implement a change"
        style={{
          width: '100%',
          resize: 'vertical',
          font: 'inherit',
          fontSize: 12.5,
          padding: '6px 8px',
          border: '1px solid var(--line2)',
          borderRadius: 6,
          background: 'var(--surface2)',
          color: 'var(--text)',
        }}
      />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn mini primary"
          disabled={!goalText.trim() || goalBusy || (localMode && !goalConfirmLocal)}
          onClick={() => { void submitGoalIntake(); }}
        >
          {goalBusy ? 'Classifying…' : 'New goal'}
        </button>
        {localMode ? (
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text2)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={goalConfirmLocal}
              onChange={(e) => setGoalConfirmLocal(e.target.checked)}
            />
            Confirm local directory
          </label>
        ) : null}
      </div>
      {goalError ? (
        <div role="alert" style={{ fontSize: 12.5, color: 'var(--red, #9F2F2D)' }}>⚠ {goalError}</div>
      ) : null}
      {goalQuestion ? (
        <div
          role="status"
          style={{
            fontSize: 12.5,
            color: 'var(--text2)',
            borderLeft: '2px solid var(--blue)',
            paddingLeft: 8,
          }}
        >
          <strong>{goalQuestion.intent === 'unclear' ? 'Clarify' : 'Question'}:</strong> {goalQuestion.question}
        </div>
      ) : null}
      {goalChangeChoice ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5 }}>
          <span style={{ color: 'var(--text2)' }}>
            This reads as a change request — it runs with an owner approval gate and applies only in a sandbox.
          </span>
          <button
            type="button"
            className="btn mini primary"
            disabled={goalBusy || (localMode && !goalConfirmLocal)}
            onClick={() => { void startChangeRun(); }}
          >
            {goalBusy ? 'Starting…' : 'Start change run (needs approval)'}
          </button>
          <button
            type="button"
            className="btn mini"
            disabled={goalBusy}
            onClick={() => { setGoalChangeChoice(null); setGoalModalText(goalChangeChoice); }}
          >
            Create task instead
          </button>
        </div>
      ) : null}
    </div>
  );

  const goalModalEl = (
    <NewTaskModal
      open={goalModalText !== null}
      onClose={() => setGoalModalText(null)}
      initialTitle={goalModalText ?? ''}
      initialDescription={goalModalText ?? ''}
    />
  );

  if ((loading || defLoading) && !all.length) {
    return (
      <div className="kanban-wrap" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <LoadingState variant="drive" label="Loading board…" />
      </div>
    );
  }

  if (all.length === 0) {
    return (
      <>
      <div className="kanban-wrap">
        {goalPanel}
        <div className="kempty">No cards yet</div>
      </div>
      {goalModalEl}
      </>
    );
  }

  const milestones = [...new Set(all.map((c) => c.milestone).filter((m): m is string => !!m))].sort((a, b) => a.localeCompare(b, 'zh'));

  return (
    <>
    <div className="kanban-wrap">
      {goalPanel}
      {milestones.length > 0 ? (
        <div className="kbar" role="tablist" aria-label="Filter by milestone">
          <span className="kbar-label">Milestone</span>
          <button
            type="button"
            className={'kbar-chip' + (milestoneFilter === null ? ' active' : '')}
            onClick={() => setMilestoneFilter(null)}
          >All</button>
          {milestones.map((m) => {
            const done = all.filter((c) => c.milestone === m && cardStatus(c) === 'Done').length;
            const total = all.filter((c) => c.milestone === m).length;
            return (
              <button
                type="button"
                key={m}
                className={'kbar-chip' + (milestoneFilter === m ? ' active' : '')}
                onClick={() => setMilestoneFilter(milestoneFilter === m ? null : m)}
                title={`${m}: ${done}/${total} done`}
              >
                {m}
                <span className="kbar-count">{done}/{total}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      <div id="kanban">
        {columns.map((col) => (
          <div key={col.id} className="kcol" data-col={col.id}>
            <div className="kcol-head">
              <span className={'dot ' + columnTone(col.cards)} />
              {col.label}
              <span className="count">{col.cards.length}</span>
            </div>
            <div className="kcol-body">
              {col.cards.length === 0 && <div className="kempty">Empty</div>}
              {col.cards.map((c, k) => {
                const st = cardStatus(c);
                const wf = c.workflow ?? null;
                // Workflow cards show the linked run's status (Completed/Failed/Running/Waiting),
                // never the card's own task-execution status: the card can be task-Done while
                // its run failed at triage.
                const pill: { status: typeof st | 'Waiting'; label?: string } = wf
                  ? workflowPill(wf.status)
                  : { status: st };
                const locked = pill.status === 'Running' || pill.status === 'Waiting';
                const exec = latestExecution(c);
                const unmet = cardUnmet(c, cards);
                const lastAct = exec && exec.activities.length ? exec.activities[exec.activities.length - 1] : null;
                const execCount = c.execution_count ?? Object.keys(c.executions).length;
                let act: React.ReactNode = null;
                if (wf) {
                  act = canRetryWorkflow(wf.status, wf.stage) ? (
                    <button className="btn mini ghost" onClick={(e) => { e.stopPropagation(); setRetryTarget(c.id); }}>Retry workflow</button>
                  ) : (
                    <span className="run-state">Stage from workflow run · control via card detail</span>
                  );
                } else if (st === 'Pending') {
                  act = unmet.length
                    ? <span className="run-state">Waiting on upstream: {unmet.join(', ')}</span>
                    : <button className="btn mini" onClick={(e) => { e.stopPropagation(); void runCard(c); }}>Run</button>;
                } else if (st === 'Running') {
                  act = <span className="run-state">Running · locked (control via comments)</span>;
                } else if (st === 'Waiting') {
                  act = <span className="waiting-q">Awaiting approval · locked</span>;
                } else if (st === 'Failed' || st === 'Cancelled') {
                  act = <button className="btn mini ghost" onClick={(e) => { e.stopPropagation(); void retryCard(c); }}>Rerun</button>;
                } else {
                  act = <span className="run-state">Done</span>;
                }
                return (
                  <div
                    key={c.id}
                    className={'kcard st-' + pill.status + (locked ? ' locked' : '')}
                    style={{ ['--i' as string]: k }}
                    onClick={() => openDetail(c.id)}
                  >
                    <div className="kt">
                      {c.title || c.id.slice(0, 14)}
                      {c.milestone ? <span className="milestone-chip">{c.milestone}</span> : null}
                      {locked ? <span className="lock-tag">🔒 locked</span> : null}
                    </div>
                    <div className="ksum">
                      <StatusPill status={pill.status} label={pill.label} />
                    </div>
                    {wf ? (
                      <div className="ksum">
                        <span className="ellip">
                          {`${shortRunId(wf.run_id)} · ${wf.status} · stage ${wf.stage || '—'}`}
                        </span>
                      </div>
                    ) : null}
                    {unmet.length ? <div className="ksum"><span className="dep blocked">← {unmet.join(', ')}</span></div> : null}
                    {lastAct ? (
                      <div className="ksum">
                        <span className="ellip">{fmtTime(exec?.started_at ?? exec?.finished_at)} · {activityText(lastAct).slice(0, 26)}</span>
                      </div>
                    ) : null}
                    <div className="ksum kexec">
                      <span className="exec-count">⚙ Executions ×{execCount}</span>
                      {exec?.model ? <span className="ellip">{exec.model}</span> : null}
                    </div>
                    <div className="kact">{act}</div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
    <RetryWorkflowModal
      pid={pid}
      cardId={retryTarget}
      onClose={() => setRetryTarget(null)}
    />
    {goalModalEl}
    </>
  );
}
