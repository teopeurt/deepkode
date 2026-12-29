// Responsibility: card detail drawer —— M2.3 (O1=B) two layers, card/execution:
//   card header (title + milestone + status = latest execution); an "execution generation" selector bar (the N in 1 card N executions; switchable + fork a new generation);
//   the comments/brief/artifact/trajectory tabs act on the **selected execution** (= session).
// Comments = the user's control channel (the server only folds user/message); the agent's execution process belongs to the "trajectory".
// Trajectory = the dsh trajectory model (see packages/client/ui-trajectory): grouped by turn, each row is #N · type tag · one-line summary ·
// offset time; tool rows merge call+result (name / success / argument details / duration); a cost block + streaming tail at the bottom.
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useUi, writeHash, openSession, type DrawerTab } from '../store/ui';
import { listApprovals, decideApproval, getMetrics, getCard, getWorkflow, MODE_LABEL, SETTING_LABEL, APPROVAL_LABEL, SANDBOX_LABEL, type WorkflowRunDetail, type WorkflowSummary } from '../api/client';
import {
  useProjection, effectiveStatus, cardStatus, cardUnmet, waitingLabel, fmtTime,
  latestExecution, executionList,
  type TaskState,
} from '../store/projection';
import { StatusPill, type PillStatus } from '../components/StatusPill';
import { RetryWorkflowModal } from '../components/modals/RetryWorkflowModal';
import { TrajectoryView } from './TrajectoryView';
import { WorkflowDetailPane } from './WorkflowDetailPanels';
import { SessionLog, SessionLogFailure } from '../components/SessionLog';
import { Markdown } from '../components/Markdown';
import { AcceptanceEvidence } from '../components/AcceptanceEvidence';
import { ContextCards } from '../components/ContextCards';
import { Button } from '../components/Button';
import { Icon } from '../components/icons';
import type { KbNoteRow } from '../api/client';

const TABS: { id: DrawerTab; label: string }[] = [
  { id: 'comments', label: 'Comments' },
  { id: 'brief', label: 'Brief' },
  { id: 'result', label: 'Result' },
  { id: 'artifact', label: 'Artifacts' },
  { id: 'trajectory', label: 'Trajectory' },
  { id: 'log', label: 'Log' },
];

/** FlowKit terminal statuses (mirrors TERMINAL_STATUSES in dsh/rc3/deepkode-flowkit.js). */
const WF_TERMINAL = new Set(['Completed', 'Failed', 'Cancelled', 'Terminated']);

// @ts-expect-error pure board module ships no type declarations
import { canRetryWorkflow, workflowPill } from './workflowBoard.mjs';
// @ts-expect-error pure helper ships no type declarations
import { workflowDetailMatches, hasValidSessionTarget, normalizeWorkflowDetail, workflowDefaultsToResult } from './workflowDetail.mjs';

export function TaskDetailDrawer({ pid, cardId }: { pid: string; cardId: string }) {
  const tab = useUi((s) => s.tab);
  const card = useProjection((s) => s.cards[pid]?.[cardId]);
  const usage = useProjection((s) => s.usage);
  const streams = useProjection((s) => s.streams);
  const conn = useProjection((s) => s.conn);
  const localMode = useProjection((s) => s.localMode);
  const projects = useProjection((s) => s.projects);
  const toast = useUi((s) => s.toast);

  // Selected execution generation (defaults to the latest; if the selected one disappears after the card refreshes, fall back to the latest)
  const execs = executionList(card);
  const [selSid, setSelSid] = useState<string | null>(null);
  const selSidEffective = selSid && card?.executions[selSid] ? selSid : (latestExecution(card)?.id ?? null);
  const task = selSidEffective ? card?.executions[selSidEffective] : undefined;
  const sid = task?.id ?? selSidEffective ?? '';
  const execUsage = usage[sid];
  const stream = streams[sid];
  const cardExecs = card ? Object.values(card.executions) : [];
  const byId: Record<string, TaskState> = {};
  cardExecs.forEach((e) => { byId[e.id] = e; });
  // Dependency contract (target contract: taskgraph): deps are card ids → the card's latest execution; scan in reverse for dependents
  const allCards = useProjection((s) => s.cards[pid] || {});
  const revDeps = Object.values(allCards)
    .filter((c) => c.deps?.includes(cardId))
    .map((c) => ({ id: c.id, title: c.title, status: cardStatus(c) }));

  // Brief snapshot (metrics.brief_snapshot, by execution sid) and card artifacts (KB notes with source_ref=cardId)
  const [briefRows, setBriefRows] = useState<Record<string, { brief_snapshot: Array<{ id: string; title: string; score?: number }>; usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens: number } }>>({});
  const [kbNotes, setKbNotes] = useState<KbNoteRow[]>([]);
  useEffect(() => {
    let alive = true;
    setBriefRows({});
    setKbNotes([]);
    void (async () => {
      try {
        const m = await getMetrics(pid);
        const map: Record<string, { brief_snapshot: Array<{ id: string; title: string; score?: number }>; usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; reasoningTokens: number } }> = {};
        m.forEach((r) => {
          if (r.task_id) {
            map[r.task_id] = {
              brief_snapshot: r.brief_snapshot ?? [],
              // Token usage persisted in metrics: backfills the cost block when there is no live WS usage (historical sessions)
              usage: {
                inputTokens: r.in_tokens ?? 0,
                outputTokens: r.out_tokens ?? 0,
                cacheReadTokens: r.cache_tokens ?? 0,
                reasoningTokens: r.reason_tokens ?? 0,
              },
            };
          }
        });
        if (alive) setBriefRows(map);
      } catch { /* a failed snapshot load has no effect */ }
      try {
        const r = await fetch(`/api/kb/notes?project=${encodeURIComponent(pid)}`);
        const notes = (await r.json()) as KbNoteRow[];
        if (alive) setKbNotes(Array.isArray(notes) ? notes : []);
      } catch { /* a failed notes load has no effect */ }
    })();
    return () => { alive = false; };
  }, [pid, cardId]);

  useEffect(() => {
    // Backfill the selected task's REST projection (including server-derived diagnostics) when the generation changes.
    if (sid) void useProjection.getState().loadTask(sid);
  }, [sid]);

  const [detailSummary, setDetailSummary] = useState<{ pid: string; cardId: string; workflow: WorkflowSummary | null; settled: boolean } | null>(null);
  const [wfState, setWfState] = useState<{ runId: string; detail: WorkflowRunDetail | null; loading: boolean; error: string } | null>(null);
  const [wfReload, setWfReload] = useState(0);
  const [retryCardId, setRetryCardId] = useState<string | null>(null);
  const userChoseTabRef = useRef(false);
  const autoResultRunRef = useRef<string | null>(null);

  // Keep the REST workflow summary separate: lightweight project refreshes can
  // replace the projected card with one that does not carry workflow metadata.
  useEffect(() => {
    let alive = true;
    setDetailSummary((prev) => {
      if (!prev || prev.pid !== pid || prev.cardId !== cardId) return null;
      return { ...prev, settled: false };
    });
    void getCard(cardId).then((detail) => {
      if (!alive) return;
      if (detail.id !== cardId || (detail.project_id && detail.project_id !== pid)) return;
      setDetailSummary({ pid, cardId, workflow: detail.workflow ?? null, settled: true });
    }).catch(() => {
      if (alive) setDetailSummary((prev) => (
        prev && prev.pid === pid && prev.cardId === cardId
          ? { ...prev, settled: true }
          : { pid, cardId, workflow: null, settled: true }
      ));
    });
    return () => { alive = false; };
  }, [pid, cardId, wfReload]);
  const summaryForCard = detailSummary?.pid === pid && detailSummary.cardId === cardId ? detailSummary : null;
  const wfSummary = summaryForCard?.settled
    ? (summaryForCard.workflow ?? card?.workflow ?? null)
    : (card?.workflow ?? null);
  const wfSummarySettled = summaryForCard?.settled ?? false;
  const wfRunId = wfSummary?.run_id ?? '';
  useEffect(() => {
    if (!wfRunId) { setWfState(null); return; }
    let alive = true;
    setWfState({ runId: wfRunId, detail: null, loading: true, error: '' });
    const load = () => {
      getWorkflow(wfRunId)
        .then((d) => {
          if (!alive) return;
          if (!workflowDetailMatches(d, { runId: wfRunId, cardId, projectId: pid })) {
            setWfState({ runId: wfRunId, detail: null, loading: false, error: 'Workflow detail does not match this card.' });
            return;
          }
          setWfState({ runId: wfRunId, detail: d, loading: false, error: '' });
        })
        .catch((e) => {
          if (!alive) return;
          const message = e instanceof Error ? e.message : String(e);
          setWfState((prev) => (
            prev && prev.runId === wfRunId
              ? { ...prev, loading: false, error: message }
              : { runId: wfRunId, detail: null, loading: false, error: message }
          ));
        });
    };
    load();
    // Poll while the drawer is open: the run progresses in the background (driver-driven).
    const timer = window.setInterval(load, 5000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [pid, cardId, wfRunId, wfReload]);
  const wfForRun = wfState && wfState.runId === wfRunId ? wfState : null;
  const wfSummaryReloading = Boolean(summaryForCard && !summaryForCard.settled);
  const wfDetail = wfSummaryReloading ? null : (wfForRun?.detail ?? null);
  const wfError = wfSummaryReloading ? '' : (wfForRun?.error ?? '');
  const wfLoading = Boolean(wfRunId) && (wfSummaryReloading || !wfForRun || wfForRun.loading);

  useEffect(() => {
    userChoseTabRef.current = false;
    autoResultRunRef.current = null;
  }, [cardId]);

  // In workflow mode a settled outcome opens Result by default; an explicit tab
  // choice (click, keyboard, or hash) is never overridden. Ordinary drawers stay put.
  useEffect(() => {
    const workflowView = Boolean(wfSummary) || card?.kind === 'workflow';
    if (!workflowView || !wfDetail || !wfRunId) return;
    if (autoResultRunRef.current === wfRunId) return;
    if (userChoseTabRef.current) {
      autoResultRunRef.current = wfRunId;
      return;
    }
    if (tab !== 'comments' && tab !== 'result') {
      userChoseTabRef.current = true;
      autoResultRunRef.current = wfRunId;
      return;
    }
    const normalized = normalizeWorkflowDetail(wfDetail.detail, wfDetail);
    if (!normalized || !workflowDefaultsToResult(normalized)) return;
    autoResultRunRef.current = wfRunId;
    if (tab === 'result') return;
    useUi.getState().setRoute({ tab: 'result' });
    writeHash(pid, useUi.getState().view, cardId, 'result');
  }, [wfSummary, wfDetail, wfRunId, card?.kind, tab, pid, cardId]);

  const setTab = (t: DrawerTab) => {
    userChoseTabRef.current = true;
    useUi.getState().setRoute({ tab: t });
    writeHash(pid, useUi.getState().view, cardId, t);
  };
  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (index + 1) % visibleTabs.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + visibleTabs.length) % visibleTabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = visibleTabs.length - 1;
    if (next === null) return;
    e.preventDefault();
    setTab(visibleTabs[next].id);
    const buttons = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[next]?.focus();
  };
  const close = () => {
    useUi.getState().closeDetail();
    writeHash(pid, useUi.getState().view, null, 'comments');
  };

  // ESC closes the drawer
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const paneRef = useRef<HTMLDivElement>(null);
  const [cInput, setCInput] = useState('');

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const workflowView = Boolean(wfSummary) || card?.kind === 'workflow';
    // Workflow tabs are read-only evidence lists: start at the top when switching
    // tabs/cards instead of inheriting the DSH log's tail-follow scroll.
    pane.scrollTop = workflowView ? 0 : pane.scrollHeight;
  }, [tab, task?.activities.length, execUsage, stream, card?.kind, wfSummary?.run_id, cardId]);

  if (!card) return <aside id="drawer" />;
  const workflowMode = Boolean(wfSummary) || card.kind === 'workflow';
  // Result is a workflow-only section; ordinary DSH tasks keep their tab set.
  const visibleTabs = workflowMode ? TABS : TABS.filter((t) => t.id !== 'result');
  const wfStatusRaw = wfDetail?.status ?? wfSummary?.status ?? '';
  const wfStageRaw = wfDetail?.stage ?? wfSummary?.stage ?? '';
  const wfPill = workflowPill(wfStatusRaw) as { status: PillStatus; label: string };
  const wfCanRetry = Boolean(wfSummary) && canRetryWorkflow(wfStatusRaw, wfStageRaw);
  const wfTasks = wfDetail?.tasks ?? wfSummary?.tasks ?? [];
  const wfPaneLoading = wfLoading || (workflowMode && !wfSummary && !wfSummarySettled);
  const st = workflowMode ? 'Pending' : (task ? effectiveStatus(task) : 'Pending');
  const locked = !workflowMode && (st === 'Running' || st === 'Waiting');
  const unmet = cardUnmet(card, allCards);   // §2.1 scheduling gate: waiting on upstream (also counts when the card has no executions)
  const comments = task?.comments || [];
  const online = conn === 'online';
  const canOpenTaskSession = !workflowMode && hasValidSessionTarget(card, sid);

  const jump = (cid: string) => {
    useUi.getState().setRoute({ openId: cid, tab: 'comments' });
    writeHash(pid, useUi.getState().view, cid, 'comments');
  };

  const fork = async () => {
    if (!online) { toast('Control actions are disabled while disconnected'); return; }
    const newSid = await useProjection.getState().forkExecution(cardId, sid || undefined);
    if (newSid) {
      toast('Forked a new execution generation (the original event stream is kept for diffing)');
      setSelSid(newSid);
    } else {
      toast('Fork failed, see the error banner');
    }
  };

  const calibrate = async () => {
    if (!online) { toast('Control actions are disabled while disconnected'); return; }
    const newSid = await useProjection.getState().calibrateCard(cardId);
    if (newSid) toast('Requirement calibration started: AI explores and proposes acceptance criteria → approve → written back automatically');
    else toast('Failed to start calibration, see the error banner');
  };

  const cancel = async () => {
    if (!online) { toast('Control actions are disabled while disconnected'); return; }
    const ok = await useProjection.getState().cancelTask(sid);
    toast(ok ? 'Stop sent (POST cancel)' : 'Stop failed');
  };

  // Cancel the linked FlowKit workflow run (plan Task 7): FlowKit marks cancelled first, late work is fenced.
  const cancelWorkflowRun = async () => {
    const runId = wfSummary?.run_id ?? wfDetail?.run_id;
    if (!runId) return;
    if (!online) { toast('Control actions are disabled while disconnected'); return; }
    const ok = await useProjection.getState().cancelWorkflow(runId);
    toast(ok ? 'Cancel sent (workflow)' : 'Workflow cancel failed');
    if (ok) {
      setWfReload((n) => n + 1);
      void useProjection.getState().loadCard(cardId); // refresh the card's workflow summary
    }
  };

  const sendComment = async (text: string) => {
    const v = text.trim();
    if (!v) return;
    if (!online) { toast('Control actions are disabled while disconnected'); return; }
    setCInput('');
    const ok = await useProjection.getState().postComment(sid, v);
    if (ok) {
      toast('Comment sent · engine running');
      useProjection.getState().loadCard(cardId);
    } else {
      toast('Failed to send comment');
      setCInput(v);
    }
  };

  // Approval decision: find this task's approval in the approval queue and approve/reject it (releasing a Waiting goes through the queue, not a comment)
  const decideWaiting = async (outcome: 'approved' | 'rejected') => {
    if (!online) { toast('Control actions are disabled while disconnected'); return; }
    if (!task?.waiting) return;
    try {
      const approvals = await listApprovals(pid);
      const appr = approvals.find((a) => a.execution_id === sid && a.outcome === null);
      if (!appr) { toast('No pending approval found (it may already have been decided)'); return; }
      const ok = await decideApproval(appr.id, outcome, outcome === 'approved' ? 'Approved, continue' : 'Needs changes');
      toast(ok ? `${outcome === 'approved' ? 'Approved' : 'Rejected'} · decision delivered to the agent` : 'Decision failed');
      if (ok) useProjection.getState().loadCard(cardId);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
  };

  const renderPane = () => {
    if (workflowMode) {
      return (
        <WorkflowDetailPane
          tab={tab}
          card={card}
          projectId={pid}
          cardId={cardId}
          summary={wfSummary}
          runDetail={wfDetail}
          loading={wfPaneLoading}
          error={wfError}
          online={online}
          canRetry={wfCanRetry}
          onRetry={() => setRetryCardId(cardId)}
          onReload={() => {
            setWfReload((n) => n + 1);
            void useProjection.getState().loadCard(cardId);
          }}
        />
      );
    }
    if (tab === 'result') return renderComments();
    if (tab === 'comments') return renderComments();
    if (tab === 'brief') {
      // Brief = the actual assembly snapshot (metrics.brief_snapshot: the KB hit list at execution start)
      const briefRow = briefRows[sid];
      const hits = briefRow?.brief_snapshot ?? [];
      return (
        <>
          <details className="rulebox" open>
            <summary>Assembly rules</summary>
            <div className="rule">Only 4 kinds of sources: task definition / parent-task conclusions / knowledge-base retrieval (with relevance) / live state fetched on demand.</div>
            <div className="rule">Live state is never cached; knowledge and citations carry a validity period and are checked first when stale; project conventions are reused long-term.</div>
            <div className="rule">On conflict: live state &gt; conclusions &gt; knowledge base; conflicts are recorded in the brief.</div>
            <div className="rule">The brief has a budget cap; comments are the highest-priority input and are never trimmed.</div>
          </details>
          {hits.length === 0 ? (
            <div className="ph-empty">No KB hit snapshot for this execution (no knowledge hits, or the execution predates snapshot recording)</div>
          ) : (
            <ContextCards
              chunks={hits.map((h) => {
                const note = kbNotes.find((x) => x.id === h.id);
                return {
                  id: h.id,
                  title: h.title,
                  content: note ? note.content.join('\n') : undefined,
                  chars: note ? note.content.reduce((s, l) => s + l.length, 0) : undefined,
                  sourceKind: note?.source.kind,
                  sourceRef: note?.source.ref,
                  score: h.score,
                };
              })}
              title="Assembled context"
              countLabel={`${hits.length} entries`}
            />
          )}
          <div className="budget">Budget 8k tokens · {hits.length} hits<div className="pipeline">Retrieval: bitemporal filter → dual-channel recall → fused re-ranking → threshold filter → into the brief</div></div>
        </>
      );
    }
    if (tab === 'artifact') {
      // Artifacts = conclusion cards linked to the card (KB notes with source_ref=cardId, captured after acceptance passes)
      const artifacts = kbNotes.filter((n) => n.source?.ref === cardId);
      return (
        <>
          {artifacts.length === 0 ? (
            <>
              <div className="ph-empty">No conclusion cards yet —— once an execution completes and passes acceptance, its conclusions are captured as knowledge-base entries (downstream work cites conclusion cards, not chat logs)</div>
              <div className="note">Artifacts = knowledge-base entries (conclusion cards). See all of them in the "Knowledge" view.</div>
            </>
          ) : (
            <div className="artifact-list">
              {artifacts.map((n) => (
                <div key={n.id} className="artifact-item">
                  <div className="artifact-title">{n.title}</div>
                  <div className="artifact-tags">
                    <span className="tag">{n.trust}</span>
                    <span className="tag">{n.source?.kind}</span>
                    {n.tags?.map((t) => <span key={t} className="tag">{t}</span>)}
                  </div>
                  {n.content?.length ? <div className="artifact-content">{n.content.slice(0, 6).join('\n')}</div> : null}
                  {n.summary ? <div className="artifact-summary">{n.summary}</div> : null}
                </div>
              ))}
            </div>
          )}
        </>
      );
    }
    if (tab === 'log') {
      return (
        <SessionLog
          sessionId={sid}
          diagnostics={task?.diagnostics}
          loading={!task}
          onRefresh={() => useProjection.getState().loadTask(sid)}
        />
      );
    }
    return task ? (
      <TrajectoryView task={task} stream={tab === 'trajectory' ? stream : undefined} usageOverride={briefRows[sid]?.usage} />
    ) : null;
  };

  const renderComments = () => {
    // Comments = the user's control channel (the server only folds user/message); the agent's execution process is in the "Trajectory" tab
    return (
      <>
        {locked ? (
          <div className="banner warn">Running / awaiting-confirmation cards are locked: comments are the only control channel; replying continues the task.</div>
        ) : null}
        {comments.length === 0 && (
          <div className="ph-empty">No comments yet · comments are your control channel (instructions / decisions / guidance)</div>
        )}
        {comments.map((c, i) => (
          <div key={i} className="cmsg user">
            <div className="avatar">You</div>
            <div className="cbody">
              <div className="cmeta">
                <span className="who">You</span>
                <span>{fmtTime(c.at)}</span>
              </div>
              <div className="cbub"><Markdown text={c.text ?? ''} /></div>
            </div>
          </div>
        ))}
        {comments.length > 0 ? (
          <div className="note">The agent's execution process and replies are in the "Trajectory" tab.</div>
        ) : null}
      </>
    );
  };

  // —— Trajectory (dsh model: grouped by turn · #N row records · offset time · tool durations) ——
  return (
    <>
    <aside id="drawer" className="open">
      <div className="drawer-head">
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <h2 style={{ flex: 1, minWidth: 0 }}>{card.title || cardId.slice(0, 16)}</h2>
          {canOpenTaskSession ? (
            <Button mini variant="ghost" onClick={() => openSession(pid, sid, useUi.getState().view, cardId)} title="Open the full-screen session (you can keep chatting)">↗ Open session</Button>
          ) : null}
          <Button variant="icon" onClick={close} title="Close (Esc)" aria-label="Close">
            <Icon name="x" size="sm" />
          </Button>
        </div>
        <div className="drawer-meta">
          {workflowMode ? (
            wfStatusRaw ? (
              <StatusPill status={wfPill.status} label={wfPill.label} />
            ) : (
              <span className="pill pill-Waiting">Loading workflow…</span>
            )
          ) : (
            <StatusPill status={st as TaskState['status']} />
          )}
          {workflowMode ? <span className="tag">⚙ FlowKit workflow</span> : null}
          {card.milestone ? <span className="milestone-chip">{card.milestone}</span> : null}
          {task?.preset ? (
            <span className="preset-chip" title={`${MODE_LABEL[task.preset.mode as keyof typeof MODE_LABEL] ?? task.preset.mode} × ${SETTING_LABEL[task.preset.setting as keyof typeof SETTING_LABEL] ?? task.preset.setting} × ${APPROVAL_LABEL[task.preset.approval as keyof typeof APPROVAL_LABEL] ?? task.preset.approval} · sandbox ${SANDBOX_LABEL[task.preset.sandbox as keyof typeof SANDBOX_LABEL] ?? task.preset.sandbox}`}>
              📋 {task.preset.name}
            </span>
          ) : null}
          <span>{projects[pid]?.name ?? pid}</span>
          {task?.recovered ? <span className="rec" style={{ fontSize: 10, color: 'var(--text3)', border: '1px solid var(--line2)', borderRadius: 6, padding: '0 5px' }}>Recovered</span> : null}
          {task?.isolated ? <span title="Creating the task isolation area failed; this execution writes directly to the shared project directory" style={{ fontSize: 10, color: 'var(--yellow)', border: '1px solid var(--yellow)', borderRadius: 6, padding: '0 5px' }}>⚠ Running in shared directory</span> : null}
          {unmet.length ? <span style={{ color: 'var(--yellow)' }}>Waiting on upstream: {unmet.join(', ')}</span> : null}
          {task?.worktree ? <span className="tag" title={task.worktree.path}>Isolated · {task.worktree.branch}</span> : null}
          {task?.local_workspace ? <span className="tag" title={task.local_workspace.path}>Local · no sandbox</span> : null}
          {task?.waiting ? <span className="waiting-chip">⏸ Awaiting approval: {waitingLabel(task.waiting.kind)}</span> : null}
          {!workflowMode && st === 'Running' ? <Button mini variant="ghost" onClick={cancel} disabled={!online}>⏹ Stop</Button> : null}
          {!workflowMode ? (
            <>
              <Button mini variant="ghost" onClick={fork} disabled={!online || unmet.length > 0} title={unmet.length ? 'Waiting on upstream: dependencies unfinished, cannot start' : 'Derive a new execution generation from the current execution (keeps the original event stream)'}>⑂ fork</Button>
              <Button mini variant="ghost" onClick={calibrate} disabled={!online || localMode} title={localMode ? 'Requirement calibration is unavailable in local directory mode' : "D1.7: AI explores and proposes acceptance criteria → you confirm → written back to the card's acceptance criteria automatically"}>🔬 Calibrate requirement</Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Latest safe failure summary near the header; full timeline lives in the Log tab */}
      {!workflowMode ? <SessionLogFailure diagnostics={task?.diagnostics} /> : null}

      {/* Acceptance criteria (requirement contract, D1.7): written back after calibration is confirmed; delivery-tier executions are accepted against it on completion */}
      {card.criteria ? (
        <div className="criteria-bar">
          <span className="criteria-label">Acceptance criteria</span>
          <code className="criteria-text">{card.criteria}</code>
        </div>
      ) : null}

      {/* FlowKit workflow panel (plan Task 7): compact stage/status/task rows + cancel for a linked run.
          Only rendered when a workflow run is linked; the existing execution panels are untouched. */}
      {wfSummary ? (
        <div className="workflow-panel" style={{ border: '1px solid var(--line2)', borderRadius: 8, padding: '8px 10px', margin: '8px 0', fontSize: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>⚙ FlowKit workflow</strong>
            <span className="tag">{wfStatusRaw || 'unknown'}</span>
            <span className="tag">stage · {wfStageRaw || '—'}</span>
            {!WF_TERMINAL.has(wfStatusRaw) ? (
              <Button mini variant="ghost" onClick={cancelWorkflowRun} disabled={!online} title="Cancel the FlowKit run (FlowKit marks cancelled first; late work is fenced)">⏹ Cancel workflow</Button>
            ) : null}
            {wfCanRetry ? (
              <Button mini variant="ghost" onClick={() => setRetryCardId(cardId)} disabled={!online} title="Start a new run for this card with an editable requirement">↻ Retry workflow</Button>
            ) : null}
          </div>
          {wfError ? <div style={{ color: 'var(--yellow)', marginTop: 4 }}>Workflow detail unavailable: {wfError}</div> : null}
          {wfTasks.length > 0 ? (
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {wfTasks.slice(0, 12).map((t, i) => (
                <li key={t.id ?? i} style={{ margin: '2px 0' }}>
                  <code>{t.id ?? `task-${i + 1}`}</code>
                  {t.agent ? <span style={{ color: 'var(--text3)' }}> · {t.agent}</span> : null}
                  {t.status ? <span className="tag" style={{ marginLeft: 6 }}>{t.status}</span> : null}
                </li>
              ))}
              {wfTasks.length > 12 ? (
                <li style={{ color: 'var(--text3)' }}>… {wfTasks.length - 12} more</li>
              ) : null}
            </ul>
          ) : wfPaneLoading ? (
            <div style={{ color: 'var(--text3)', marginTop: 4 }} role="status">Loading workflow run…</div>
          ) : (
            <div style={{ color: 'var(--text3)', marginTop: 4 }}>No branch tasks yet (triage → assess → plan run first).</div>
          )}
        </div>
      ) : null}

      {task?.local_workspace ? (
        <div className="local-evidence" style={{ border: '1px solid var(--yellow)', borderRadius: 8, padding: '8px 10px', margin: '8px 0', fontSize: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>Local · no sandbox</strong>
            <code style={{ wordBreak: 'break-all' }}>{task.local_workspace.path}</code>
          </div>
          <div style={{ color: 'var(--text3)', marginTop: 4 }}>Edits above are already in the original directory; tests are manual.</div>
          {task.local_workspace.changes.length > 0 ? (
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {task.local_workspace.changes.map((change) => (
                <li key={change.path} style={{ margin: '3px 0' }}>
                  <span style={{ textTransform: 'uppercase', fontSize: 10, marginRight: 6 }}>{change.kind}</span>
                  <code>{change.path}</code>
                  {change.diff ? (
                    <details style={{ marginTop: 4 }}>
                      <summary style={{ cursor: 'pointer' }}>Diff</summary>
                      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'break-word', margin: '4px 0', maxHeight: 260, overflow: 'auto' }}>{change.diff}</pre>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : <div style={{ marginTop: 4 }}>No file changes recorded.</div>}
          {task.local_workspace.truncated ? <div style={{ color: 'var(--yellow)', marginTop: 4 }}>Change evidence was truncated.</div> : null}
        </div>
      ) : null}

      {/* Dependency contract (target contract: taskgraph): dependencies/dependents; click a chip to jump to that card */}
      {((task?.deps?.length ?? 0) > 0 || revDeps.length > 0) ? (
        <div className="drawer-deps">
          {(task?.deps?.length ?? 0) > 0 ? (
            <div className="dd-group">
              <span className="dd-label">Depends on · finish first</span>
              <div className="dd-chips">
                {task!.deps!.map((d) => {
                  const dc = allCards[d];
                  const dle = dc ? latestExecution(dc) : null;
                  return (
                    <button key={d} className="dd-chip" onClick={() => jump(d)} title={dc?.title || d}>
                      <StatusPill status={(dle ? effectiveStatus(dle) : 'Pending') as TaskState['status']} />
                      <span className="dd-title">{dc?.title || d.slice(0, 14)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
          {revDeps.length > 0 ? (
            <div className="dd-group">
              <span className="dd-label">Depended on by · waiting for this card</span>
              <div className="dd-chips">
                {revDeps.map((r) => (
                  <button key={r.id} className="dd-chip" onClick={() => jump(r.id)} title={r.title}>
                    <StatusPill status={r.status as TaskState['status']} />
                    <span className="dd-title">{r.title || r.id.slice(0, 14)}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Waiting approval bar (§5 session drill-in): shown while the task is paused awaiting approval; decisions go through the approval queue */}
      {task?.waiting ? (
        <div className="approval-bar">
          <div className="appr-bar-info">
            <strong>⏸ Awaiting approval · {waitingLabel(task.waiting.kind)}</strong>
            <div className="muted">{task.waiting.reason || '(no reason given)'}</div>
            {task.waiting.payload?.plan ? (
              <details className="appr-plan" open>
                <summary>📋 Plan</summary>
                <div className="appr-plan-body"><Markdown text={task.waiting.payload.plan as string} /></div>
              </details>
            ) : null}
            {task.waiting.kind === 'acceptance' ? <AcceptanceEvidence payload={task.waiting.payload} /> : null}
          </div>
          <div className="appr-bar-actions">
            <Button mini variant="primary" onClick={() => void decideWaiting('approved')} disabled={!online}>✅ Approve and continue</Button>
            <Button mini onClick={() => void decideWaiting('rejected')} disabled={!online}>✋ Reject / needs changes</Button>
          </div>
        </div>
      ) : null}

      {/* Execution generation selector: the N in 1 card N executions (click to switch; the current generation is highlighted) */}
      {card.execution_count != null && card.execution_count > 1 || execs.length > 1 ? (
        <div className="exec-bar">
          <span className="exec-bar-label">Execution generations</span>
          {execs.map((e, i) => (
            <button
              key={e.id}
              className={'exec-chip' + (e.id === sid ? ' active' : '')}
              title={e.title || e.id}
              onClick={() => setSelSid(e.id)}
            >
              <span className={'dot ' + e.status} />Gen {i + 1}
              {e.status === 'Running' ? <span className="ellip" style={{ maxWidth: 60 }}> · running</span> : null}
            </button>
          ))}
          <Button mini variant="ghost" onClick={fork} disabled={!online || unmet.length > 0} title={unmet.length ? 'Waiting on upstream: dependencies unfinished, cannot start' : 'Derive a new execution from the current one'}>+ fork</Button>
        </div>
      ) : null}

      <div className="tabs" role="tablist" aria-label="Detail sections">
        {visibleTabs.map((t, index) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`drawer-tab-${t.id}`}
              aria-selected={active}
              aria-controls="drawer-tabpanel"
              tabIndex={active ? 0 : -1}
              className={'tab' + (active ? ' active' : '')}
              data-tab={t.id}
              onClick={() => setTab(t.id)}
              onKeyDown={(e) => onTabKeyDown(e, index)}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      <div
        className="tabpane"
        id="drawer-tabpanel"
        role="tabpanel"
        aria-labelledby={`drawer-tab-${tab}`}
        ref={paneRef}
      >{renderPane()}</div>
      {tab === 'comments' && !workflowMode ? (
        <div className="replybar">
          <textarea
            value={cInput}
            onChange={(e) => setCInput(e.target.value)}
            placeholder={locked ? 'Reply to the agent… (comments are control · replying continues)' : 'Reply to the agent…'}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendComment(cInput);
              }
            }}
          />
          <div className="reply-actions">
            <Button mini onClick={() => void sendComment('Decision: approved, continue')} disabled={!online} title="Quick decision (steer semantics)">👍 Approve and continue</Button>
            <Button mini onClick={() => void sendComment('Decision: needs changes')} disabled={!online} title="Quick decision (steer semantics)">✋ Needs changes</Button>
            <span className="spacer" />
            <span className="kbd">Enter to send</span>
            <Button mini variant="primary" disabled={!cInput.trim() || !online} onClick={() => void sendComment(cInput)}>Send</Button>
          </div>
        </div>
      ) : null}
    </aside>
    <RetryWorkflowModal
      pid={pid}
      cardId={retryCardId === cardId ? retryCardId : null}
      onClose={() => { setRetryCardId(null); setWfReload((n) => n + 1); }}
    />
    </>
  );
}
