// Responsibility: Workflow view —— React Flow canvas (@xyflow/react) rendering the
// editable workflow definition template (semantic flow: triage → assess (bounded
// self-loop) → plan → branch subagents → synthesize → done/failed), replacing the
// old cards-dependency Graph tab as the primary project view.
// Data flow: GET /api/workflow-definition → graph builder (workflowGraph.mjs) →
// canvas; dragging nodes persists layout (PUT definition+layout); "Edit definition"
// opens a side panel that saves/resets the JSON template (edits affect NEW runs
// only — every run pins the definition JSON it started with). The latest workflow
// card (useProjection + /api/projects/:pid/cards summaries) drives the status
// banner and stage highlighting; a Failed run surfaces its failure reason
// (kernel_failed history message / run error).
// Styling: CSS variables + base.css `.wf-*` classes only; React Flow is themed by
// overriding its --xy-* CSS variables (no hard-coded colors).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Handle,
  Position,
  useReactFlow,
  useNodesInitialized,
  MarkerType,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Button } from '../components/Button';
import * as api from '../api/client';
import { useProjection } from '../store/projection';
// @ts-expect-error workflowGraph.mjs ships no type declarations (allowJs is off by design)
import { buildWorkflowGraph, highlightWorkflowGraph, failureReasonOf } from './workflowGraph.mjs';

// ---------- Graph shapes (mirror of the pure builder's contract) ----------

interface WfNodeData {
  title: string;
  stageId?: string;
  group?: string;
  entry?: string;
  sla?: string;
  loop?: boolean;
  variant?: string;
  highlight?: string | null;
  [k: string]: unknown;
}

interface WfNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: WfNodeData;
  [k: string]: unknown;
}

interface WfEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
  kind?: string;
  data?: { highlight?: string | null };
  [k: string]: unknown;
}

// ---------- Custom node components (Handles included; loop = two right-side handles) ----------

function WfHandles({ data }: { data: WfNodeData }): ReactNode {
  return (
    <>
      <Handle type="target" position={Position.Left} id="wf-in" />
      {data.loop ? (
        <>
          {/* Bounded self-loop: dedicated right-side source/target handles */}
          <Handle type="source" position={Position.Right} id="wf-loop-src" style={{ top: 14 }} />
          <Handle type="target" position={Position.Right} id="wf-loop-tgt" style={{ top: 32 }} />
        </>
      ) : null}
      <Handle type="source" position={Position.Right} id="wf-out" style={{ top: '50%' }} />
    </>
  );
}

function WfStageNode(props: { data: WfNodeData }): ReactNode {
  const data = props.data;
  return (
    <div className={'wf-node wf-stage' + (data.highlight === 'active' ? ' active' : '')}>
      <WfHandles data={data} />
      <div className="wf-kicker">stage</div>
      <div className="wf-title">{data.title}</div>
      {data.entry ? <div className="wf-entry">{data.entry}</div> : null}
      {data.sla ? <div className="wf-sla">SLA {data.sla}</div> : null}
    </div>
  );
}

function WfPhaseNode(props: { data: WfNodeData }): ReactNode {
  const data = props.data;
  return (
    <div className={'wf-node wf-phase' + (data.highlight === 'active' ? ' active' : '')}>
      <WfHandles data={data} />
      <div className="wf-kicker">{data.group} · phase</div>
      <div className="wf-title">{data.title}</div>
    </div>
  );
}

function WfTerminalNode(props: { data: WfNodeData }): ReactNode {
  const data = props.data;
  return (
    <div
      className={
        'wf-node wf-terminal' + (data.variant === 'failure' ? ' failure' : ' success') + (data.highlight === 'active' ? ' active' : '')
      }
    >
      <WfHandles data={data} />
      <div className="wf-kicker">end</div>
      <div className="wf-title">{data.title}</div>
    </div>
  );
}

const NODE_TYPES = { stage: WfStageNode, phase: WfPhaseNode, terminal: WfTerminalNode };

// ---------- Canvas (React Flow provider boundary) ----------

export function WorkflowView({ pid }: { pid: string }) {
  return (
    <div id="workflowview">
      <ReactFlowProvider>
        <WorkflowCanvas pid={pid} />
      </ReactFlowProvider>
    </div>
  );
}

function WorkflowCanvas({ pid }: { pid: string }) {
  const flow = useReactFlow();
  const revision = useProjection((s) => s.revision);
  const cards = useProjection((s) => s.cards[pid] || {});

  const [envelope, setEnvelope] = useState<api.WorkflowDefinitionEnvelope | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [layout, setLayout] = useState<Record<string, { x: number; y: number }>>({});
  const [saveState, setSaveState] = useState<{ kind: 'saving' | 'saved' | 'error'; message?: string } | null>(null);
  const [active, setActive] = useState<{ stage: string | null; status: string | null }>({ stage: null, status: null });
  const [latestRun, setLatestRun] = useState<{ runId: string; status: string; stage: string; title: string } | null>(null);
  const [failureReason, setFailureReason] = useState<string | null>(null);
  const [fetchedCards, setFetchedCards] = useState<api.CardSummary[] | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [editorError, setEditorError] = useState<string | null>(null);

  // Load the definition template (served even while the executor is disabled).
  useEffect(() => {
    let alive = true;
    api.getWorkflowDefinition()
      .then((env) => {
        if (!alive) return;
        setEnvelope(env);
        setLayout(env.layout);
        setLoadError(null);
      })
      .catch((e) => { if (alive) setLoadError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, []);

  // Workflow card summaries: the projection's cards first, then the lightweight
  // card list (which carries the linked-run workflow summary) — the latest run
  // drives the status banner and stage highlighting.
  useEffect(() => {
    let alive = true;
    api.listCards(pid)
      .then((list) => { if (alive) setFetchedCards(list); })
      .catch(() => { if (alive) setFetchedCards([]); });
    return () => { alive = false; };
  }, [pid, revision]);

  useEffect(() => {
    type Run = { runId: string; status: string; stage: string; title: string; created: number };
    const runs: Run[] = [];
    for (const c of Object.values(cards)) {
      if (c.workflow) {
        runs.push({ runId: c.workflow.run_id, status: c.workflow.status, stage: c.workflow.stage, title: c.title, created: c.created_at ?? 0 });
      }
    }
    for (const c of fetchedCards ?? []) {
      if (c.workflow && !runs.some((r) => r.runId === c.workflow?.run_id)) {
        runs.push({ runId: c.workflow.run_id, status: c.workflow.status, stage: c.workflow.stage, title: c.title, created: c.created_at ?? 0 });
      }
    }
    runs.sort((a, b) => b.created - a.created);
    const latest = runs[0] ?? null;
    setLatestRun(latest ? { runId: latest.runId, status: latest.status, stage: latest.stage, title: latest.title } : null);
    setActive({ stage: latest?.stage ?? null, status: latest?.status ?? null });
  }, [cards, fetchedCards]);

  // Failed run → failure reason: prefer the kernel_failed history data message
  // from the run snapshot, fall back to the run's top-level error.
  useEffect(() => {
    setFailureReason(null);
    if (!latestRun || !/fail/i.test(latestRun.status)) return;
    let alive = true;
    api.getWorkflow(latestRun.runId)
      .then((detail) => {
        if (!alive) return;
        setFailureReason(failureReasonOf(detail.workflow ?? {}) ?? `run failed (${detail.status ?? latestRun.status})`);
      })
      .catch(() => { if (alive) setFailureReason(`run failed (${latestRun.status})`); });
    return () => { alive = false; };
  }, [latestRun]);

  // Base graph from the template (+ saved layout); highlight overlay from the run state.
  const graph = useMemo(
    () => (envelope
      ? (buildWorkflowGraph(envelope.definition, { layout }) as { nodes: WfNode[]; edges: WfEdge[] })
      : { nodes: [] as WfNode[], edges: [] as WfEdge[] }),
    [envelope, layout],
  );
  const [nodes, setNodes] = useState<WfNode[]>([]);
  const [edges, setEdges] = useState<WfEdge[]>([]);
  useEffect(() => {
    setNodes(graph.nodes);
    setEdges(graph.edges);
  }, [graph]);
  const view = useMemo(
    () => highlightWorkflowGraph(nodes, edges, active.stage, active.status) as { nodes: WfNode[]; edges: WfEdge[] },
    [nodes, edges, active],
  );

  // Edge visuals derive from kind + highlight (CSS variables only; no hard-coded colors)
  const edgeList = useMemo(
    () => view.edges.map((e) => {
      const highlight = e.data?.highlight === 'active';
      const failure = e.kind === 'failure';
      const loop = e.kind === 'loop';
      const stroke = highlight ? 'var(--blue)' : failure ? 'var(--red)' : loop ? 'var(--yellow)' : undefined;
      return {
        ...e,
        animated: highlight,
        markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15, color: 'context-stroke' },
        style: {
          ...(stroke ? { stroke } : {}),
          ...(highlight ? { strokeWidth: 2 } : {}),
          ...(failure ? { strokeDasharray: '5 3' } : {}),
        },
        labelStyle: { fill: 'var(--text2)', fontSize: 'var(--fs-xs)', fontFamily: 'var(--mono)' },
        labelBgStyle: { fill: 'var(--surface)' },
        labelBgPadding: [4, 2] as [number, number],
        labelBgBorderRadius: 4,
      };
    }),
    [view],
  );

  // Fit once after the first graph lands AND React Flow has measured every
  // node (the declarative fitView prop runs before async definition nodes
  // exist, so wait for nodesInitialized before computing bounds).
  const nodesInitialized = useNodesInitialized();
  const didFit = useRef(false);
  const lastDefSig = useRef<string | null>(null);
  useEffect(() => {
    if (!envelope) return;
    const sig = JSON.stringify(envelope.definition);
    if (lastDefSig.current !== sig) {
      lastDefSig.current = sig;
      didFit.current = false;
    }
  }, [envelope]);
  useEffect(() => {
    if (!nodesInitialized || didFit.current || nodes.length === 0) return;
    didFit.current = true;
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: '5%', maxZoom: 1, duration: 200 });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [nodesInitialized, nodes, flow]);

  // Layout persistence: drag-stop → PUT definition+layout → 'Layout saved' / error
  const persistLayout = useCallback(async (nextLayout: Record<string, { x: number; y: number }>) => {
    if (!envelope) return;
    setSaveState({ kind: 'saving' });
    try {
      const env = await api.saveWorkflowDefinition({ definition: envelope.definition, layout: nextLayout });
      setEnvelope(env);
      setLayout(env.layout);
      setSaveState({ kind: 'saved' });
      window.setTimeout(() => setSaveState((s) => (s?.kind === 'saved' ? null : s)), 2200);
    } catch (e) {
      setSaveState({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }, [envelope]);

  const onNodeDragStop = useCallback((_event: unknown, node: { id: string; position: { x: number; y: number } }) => {
    setLayout((cur) => {
      const next = { ...cur, [node.id]: { x: node.position.x, y: node.position.y } };
      void persistLayout(next);
      return next;
    });
  }, [persistLayout]);

  const fitView = useCallback(() => {
    void flow.fitView({ padding: '5%', duration: 250 });
  }, [flow]);

  const resetLayout = useCallback(() => {
    setLayout({});
    void persistLayout({});
  }, [persistLayout]);

  // ---------- Definition editor side panel ----------
  const openEditor = useCallback(() => {
    setDraft(JSON.stringify(envelope?.definition ?? {}, null, 2));
    setEditorError(null);
    setEditorOpen(true);
  }, [envelope]);

  const saveEditor = useCallback(async () => {
    if (!envelope) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch (e) {
      setEditorError(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    try {
      const env = await api.saveWorkflowDefinition({ definition: parsed as api.WorkflowDefinitionShape, layout });
      setEnvelope(env);
      setLayout(env.layout);
      setEditorOpen(false);
      setEditorError(null);
    } catch (e) {
      setEditorError(e instanceof Error ? e.message : String(e));
    }
  }, [envelope, draft, layout]);

  const resetDefinition = useCallback(async () => {
    try {
      const env = await api.resetWorkflowDefinition();
      setEnvelope(env);
      setLayout({});
      setEditorOpen(false);
      setEditorError(null);
    } catch (e) {
      setEditorError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const failed = latestRun ? /fail/i.test(latestRun.status) : false;
  const completed = latestRun ? /complet/i.test(latestRun.status) : false;

  return (
    <>
      <div className="wf-main">
        <div className="wf-header">
          <div className="wf-heading">
            <b>Workflow</b>
            {envelope ? (
              <span className="wf-meta">
                {envelope.id} · v{envelope.definition.version}
                {' · '}
                {envelope.is_default ? 'pinned template' : 'custom template'}
                {' · edits affect new runs only'}
              </span>
            ) : (
              <span className="wf-meta">{loadError ?? 'Loading template…'}</span>
            )}
          </div>
          {latestRun ? (
            <div className={'wf-banner' + (failed ? ' bad' : completed ? ' ok' : '')}>
              <b>{latestRun.title || 'Workflow run'}</b>
              <span className="wf-banner-status">{latestRun.status}</span>
              <span className="wf-banner-stage">@ {latestRun.stage || '—'}</span>
              {failureReason ? <span className="wf-banner-reason" title={failureReason}>{failureReason}</span> : null}
            </div>
          ) : (
            <div className="wf-banner idle">No workflow run yet</div>
          )}
          <div className="wf-actions">
            <span className={'wf-saved' + (saveState?.kind === 'error' ? ' error' : '')}>
              {saveState?.kind === 'saving' ? 'Saving layout…'
                : saveState?.kind === 'saved' ? 'Layout saved'
                : saveState?.kind === 'error' ? (saveState.message ?? 'Layout save failed')
                : ''}
            </span>
            <Button mini variant="quiet" onClick={fitView}>Fit</Button>
            <Button mini variant="quiet" onClick={resetLayout}>Reset layout</Button>
            <Button mini onClick={openEditor}>Edit definition</Button>
          </div>
        </div>
        <div className="wf-canvas">
          <ReactFlow
            className="wf-flow"
            nodes={nodes as never}
            edges={edgeList as never}
            nodeTypes={NODE_TYPES}
            onNodeDragStop={onNodeDragStop}
            minZoom={0.2}
            fitView
            fitViewOptions={{ padding: '5%', maxZoom: 1 }}
          >
            <Background variant={BackgroundVariant.Dots} gap={24} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable />
          </ReactFlow>
        </div>
      </div>
      {editorOpen ? (
        <aside className="wf-editor">
          <div className="wf-editor-head">
            <b>Edit definition</b>
            <Button mini variant="quiet" aria-label="Close editor" onClick={() => setEditorOpen(false)}>×</Button>
          </div>
          <div className="wf-hint">
            JSON template of the workflow. Saved edits apply to NEW runs only — existing runs keep the definition they started with.
          </div>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
          />
          {editorError ? <div className="wf-editor-error">{editorError}</div> : null}
          <div className="wf-editor-actions">
            <Button mini variant="primary" onClick={() => void saveEditor()}>Save</Button>
            <Button mini variant="quiet" onClick={() => setEditorOpen(false)}>Cancel</Button>
            <Button mini variant="quiet" onClick={() => void resetDefinition()}>Reset to default</Button>
          </div>
        </aside>
      ) : null}
    </>
  );
}
