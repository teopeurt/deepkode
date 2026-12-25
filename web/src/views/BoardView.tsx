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
// @ts-expect-error pure board module ships no type declarations (allowJs is off by design)
import { boardColumns, workflowPill } from './workflowBoard.mjs';

interface BoardColumn {
  id: string;
  label: string;
  cards: CardState[];
}

type ColumnTone = 'Pending' | 'Running' | 'Failed' | 'Done';

/** Workflow run states that may be retried with an editable requirement. */
const WF_RETRYABLE = new Set(['Failed', 'Cancelled', 'Terminated']);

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
  const toast = useUi((s) => s.toast);
  const [definition, setDefinition] = useState<api.WorkflowDefinitionShape | null>(null);
  const [defLoading, setDefLoading] = useState(true);
  const [milestoneFilter, setMilestoneFilter] = useState<string | null>(null);
  const [wfById, setWfById] = useState<Record<string, api.WorkflowSummary | null>>({});
  const [retryTarget, setRetryTarget] = useState<CardState | null>(null);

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

  if ((loading || defLoading) && !all.length) {
    return (
      <div className="kanban-wrap" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <LoadingState variant="drive" label="Loading board…" />
      </div>
    );
  }

  if (all.length === 0) {
    return (
      <div className="kanban-wrap">
        <div className="kempty">No cards yet</div>
      </div>
    );
  }

  const milestones = [...new Set(all.map((c) => c.milestone).filter((m): m is string => !!m))].sort((a, b) => a.localeCompare(b, 'zh'));

  return (
    <>
    <div className="kanban-wrap">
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
                  act = WF_RETRYABLE.has(wf.status) ? (
                    <button className="btn mini ghost" onClick={(e) => { e.stopPropagation(); setRetryTarget(c); }}>Retry workflow</button>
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
      card={retryTarget ? { id: retryTarget.id, title: retryTarget.title, description: retryTarget.description ?? '' } : null}
      onClose={() => setRetryTarget(null)}
    />
    </>
  );
}
