// Responsibility: FlowCanvas —— host-agnostic React Flow canvas for ANY FlowKit
// definition (web/src/flowkit-canvas/). Presentational only: no fetch, no
// store, no API, no Deepkode strings. Host semantics enter through the
// `extension` prop (classifyStage/expandStage/annotateEdge — built by
// graph.mjs) and the normalized `overlay` prop (applyRunOverlay in overlay.mjs).
// Persistence is delegated: dragging nodes saves the sanitized layout via
// onSaveLayout (note: onSaveLayout({}) means "save the CURRENT definition with
// an EMPTY layout" — a host reset-layout request); "Edit definition" validates
// locally (schema.mjs) then calls onSaveDefinition; onResetDefinition resets
// the host's template. Fit / fit-on-load port the proven WorkflowView approach
// (useNodesInitialized deferral + fitViewOptions padding 5%, maxZoom 1).
// Styling: flowkit-canvas.css `.fk-*` classes + CSS variables only.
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
import './flowkit-canvas.css';
// @ts-expect-error pure .mjs modules ship no type declarations (allowJs is off by design)
import { buildFlowGraph, LOOP_SOURCE_HANDLE, LOOP_TARGET_HANDLE } from './graph.mjs';
// @ts-expect-error pure .mjs module ships no type declarations (allowJs is off by design)
import { applyRunOverlay } from './overlay.mjs';
// @ts-expect-error pure .mjs module ships no type declarations (allowJs is off by design)
import { sanitizeLayout } from './schema.mjs';
import { EditDefinitionPanel } from './EditDefinitionPanel';
import type { EditDefinitionPanelProps, FlowGlobalAction } from './EditDefinitionPanel';
import { Button } from '../components/Button';

// ---------- Graph shapes (mirror of the pure builder's contract) ----------

export interface FlowNodeData {
  title: string;
  stageId?: string;
  group?: string;
  entry?: string;
  entrySteps?: { kind: string; ref: string }[];
  subtitle?: string;
  badges?: string[];
  pendingRole?: string;
  steady?: boolean;
  sla?: string;
  loop?: boolean;
  variant?: string;
  entryNode?: boolean;
  exitNode?: boolean;
  highlight?: string | null;
  [k: string]: unknown;
}

export interface FlowGraphNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: FlowNodeData;
  [k: string]: unknown;
}

export interface FlowGraphEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
  kind?: string;
  data?: { highlight?: string | null; [k: string]: unknown };
  [k: string]: unknown;
}

export interface FlowBanner {
  tone: 'idle' | 'ok' | 'bad' | 'running';
  title?: string;
  status?: string;
  stage?: string;
  reason?: string | null;
}

export interface FlowLabels {
  fit?: string;
  resetLayout?: string;
  editDefinition?: string;
  save?: string;
  cancel?: string;
  resetDefault?: string;
  hint?: string;
  layoutSaving?: string;
  layoutSaved?: string;
  layoutSaveFailed?: string;
  editorTitle?: string;
  noRun?: string;
}

const DEFAULT_HINT =
  'JSON template of the workflow. Saved edits apply to NEW runs only — existing runs keep the definition they started with.';

export interface FlowCanvasProps {
  definition: unknown;
  layout?: Record<string, { x: number; y: number }> | null;
  extension?: unknown;
  overlay?: unknown | null;
  editable?: boolean;
  title?: string;
  meta?: string | null;
  banner?: FlowBanner | null;
  labels?: FlowLabels;
  onSaveLayout?: (layout: Record<string, { x: number; y: number }>) => Promise<void> | void;
  onSaveDefinition?: (definition: unknown) => Promise<void> | void;
  onResetDefinition?: () => Promise<void> | void;
  onValidationError?: (message: string) => void;
  /** Host-provided editor (e.g. a richer template editor); defaults to the generic JSON panel. */
  renderEditor?: (props: EditDefinitionPanelProps) => ReactNode;
}

// ---------- Custom node components (Handles included; loop = two right-side handles) ----------

function FkHandles({ data }: { data: FlowNodeData }): ReactNode {
  return (
    <>
      <Handle type="target" position={Position.Left} id="fk-in" />
      {data.loop ? (
        <>
          {/* Bounded self-loop: dedicated right-side source/target handles */}
          <Handle type="source" position={Position.Right} id={LOOP_SOURCE_HANDLE} style={{ top: 14 }} />
          <Handle type="target" position={Position.Right} id={LOOP_TARGET_HANDLE} style={{ top: 32 }} />
        </>
      ) : null}
      <Handle type="source" position={Position.Right} id="fk-out" style={{ top: '50%' }} />
    </>
  );
}

function FkStageNode(props: { data: FlowNodeData }): ReactNode {
  const data = props.data;
  return (
    <div className={'fk-node fk-stage' + (data.highlight === 'active' ? ' active' : '')}>
      <FkHandles data={data} />
      <div className="fk-kicker">stage</div>
      <div className="fk-title">{data.title}</div>
      {data.entry ? <div className="fk-entry">{data.entry}</div> : null}
      {data.sla ? <div className="fk-sla">SLA {data.sla}</div> : null}
    </div>
  );
}

function FkPhaseNode(props: { data: FlowNodeData }): ReactNode {
  const data = props.data;
  return (
    <div
      className={
        'fk-node fk-phase' + (data.variant === 'failure' ? ' failure' : '') + (data.highlight === 'active' ? ' active' : '')
      }
    >
      <FkHandles data={data} />
      <div className="fk-kicker">{data.group ?? data.stageId ?? ''} · phase</div>
      <div className="fk-title">{data.title}</div>
      {data.subtitle ? <div className="fk-entry">{data.subtitle}</div> : null}
    </div>
  );
}

function FkTerminalNode(props: { data: FlowNodeData }): ReactNode {
  const data = props.data;
  return (
    <div
      className={
        'fk-node fk-terminal'
        + (data.variant === 'failure' ? ' failure' : data.variant === 'success' ? ' success' : '')
        + (data.highlight === 'active' ? ' active' : '')
      }
    >
      <FkHandles data={data} />
      <div className="fk-kicker">end</div>
      <div className="fk-title">{data.title}</div>
    </div>
  );
}

const NODE_TYPES = { stage: FkStageNode, phase: FkPhaseNode, extension: FkPhaseNode, terminal: FkTerminalNode };

// ---------- Canvas (React Flow provider boundary) ----------

export function FlowCanvas(props: FlowCanvasProps): ReactNode {
  return (
    <div className="fk-root">
      <ReactFlowProvider>
        <FlowCanvasInner {...props} />
      </ReactFlowProvider>
    </div>
  );
}

function FlowCanvasInner({
  definition,
  layout,
  extension,
  overlay,
  editable = true,
  title = 'Workflow',
  meta,
  banner,
  labels,
  onSaveLayout,
  onSaveDefinition,
  onResetDefinition,
  onValidationError,
  renderEditor,
}: FlowCanvasProps): ReactNode {
  const flow = useReactFlow();
  const L: Required<FlowLabels> = {
    fit: 'Fit',
    resetLayout: 'Reset layout',
    editDefinition: 'Edit definition',
    save: 'Save',
    cancel: 'Cancel',
    resetDefault: 'Reset to default',
    hint: DEFAULT_HINT,
    layoutSaving: 'Saving layout…',
    layoutSaved: 'Layout saved',
    layoutSaveFailed: 'Layout save failed',
    editorTitle: 'Edit definition',
    noRun: 'No workflow run yet',
    ...labels,
  };

  // Local layout (saved positions); re-syncs when the host's layout prop changes
  // (e.g. after a save round-trip or a host-side reset).
  const [localLayout, setLocalLayout] = useState<Record<string, { x: number; y: number }>>(
    () => sanitizeLayout(layout ?? {}) as Record<string, { x: number; y: number }>,
  );
  useEffect(() => {
    setLocalLayout(sanitizeLayout(layout ?? {}) as Record<string, { x: number; y: number }>);
  }, [layout]);

  // Base graph from the definition (+ layout + extension); highlight overlay
  // from the normalized run state.
  const graph = useMemo(
    () =>
      buildFlowGraph(definition, { layout: localLayout, extension }) as {
        nodes: FlowGraphNode[];
        edges: FlowGraphEdge[];
        globalActions: FlowGlobalAction[];
        warnings: unknown[];
      },
    [definition, localLayout, extension],
  );
  const [nodes, setNodes] = useState<FlowGraphNode[]>(graph.nodes);
  const [edges, setEdges] = useState<FlowGraphEdge[]>(graph.edges);
  useEffect(() => {
    setNodes(graph.nodes);
    setEdges(graph.edges);
  }, [graph]);

  const view = useMemo(
    () => applyRunOverlay(nodes, edges, overlay) as { nodes: FlowGraphNode[]; edges: FlowGraphEdge[] },
    [nodes, edges, overlay],
  );

  // Edge visuals derive from kind + highlight (CSS variables only; no hard-coded colors)
  const edgeList = useMemo(
    () =>
      view.edges.map((e) => {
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
    if (definition === null || definition === undefined) return;
    const sig = JSON.stringify(definition);
    if (lastDefSig.current !== sig) {
      lastDefSig.current = sig;
      didFit.current = false;
    }
  }, [definition]);
  useEffect(() => {
    if (!nodesInitialized || didFit.current || nodes.length === 0) return;
    didFit.current = true;
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: '5%', maxZoom: 1, duration: 200 });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [nodesInitialized, nodes, flow]);

  // Layout persistence: drag-stop → onSaveLayout(sanitized layout) → 'Layout saved' / error
  const [saveState, setSaveState] = useState<{ kind: 'saving' | 'saved' | 'error'; message?: string } | null>(null);
  const savedTimer = useRef<number | null>(null);
  const persistLayout = useCallback(
    async (nextLayout: Record<string, { x: number; y: number }>) => {
      if (!onSaveLayout) return;
      setSaveState({ kind: 'saving' });
      try {
        await onSaveLayout(nextLayout);
        setSaveState({ kind: 'saved' });
        if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
        savedTimer.current = window.setTimeout(() => setSaveState((s) => (s?.kind === 'saved' ? null : s)), 2200);
      } catch (e) {
        setSaveState({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    },
    [onSaveLayout],
  );

  const onNodeDragStop = useCallback(
    (_event: unknown, node: { id: string; position: { x: number; y: number } }) => {
      setLocalLayout((cur) => {
        const next = { ...cur, [node.id]: { x: node.position.x, y: node.position.y } };
        if (editable) void persistLayout(next);
        return next;
      });
    },
    [editable, persistLayout],
  );

  const fitView = useCallback(() => {
    void flow.fitView({ padding: '5%', duration: 250 });
  }, [flow]);

  // Reset layout: clear the local layout and ask the host to save an EMPTY
  // layout against the current definition (onSaveLayout({}) — the host adapter
  // decides the exact persistence call, e.g. a PUT definition+layout).
  const resetLayout = useCallback(() => {
    setLocalLayout({});
    if (editable) void persistLayout({});
  }, [editable, persistLayout]);

  const [editorOpen, setEditorOpen] = useState(false);

  const bannerTone = banner?.tone === 'bad' ? ' bad' : banner?.tone === 'ok' ? ' ok' : banner?.tone === 'idle' ? ' idle' : '';

  return (
    <>
      <div className="fk-main">
        <div className="fk-header">
          <div className="fk-heading">
            <b>{title}</b>
            {meta != null ? <span className="fk-meta">{meta}</span> : null}
          </div>
          {banner ? (
            <div className={'fk-banner' + bannerTone}>
              {banner.title ? <b>{banner.title}</b> : null}
              {banner.status ? <span className="fk-banner-status">{banner.status}</span> : null}
              {banner.stage ? <span className="fk-banner-stage">@ {banner.stage}</span> : null}
              {banner.reason ? <span className="fk-banner-reason" title={banner.reason}>{banner.reason}</span> : null}
            </div>
          ) : (
            <div className="fk-banner idle">{L.noRun}</div>
          )}
          <div className="fk-actions">
            <span className={'fk-saved' + (saveState?.kind === 'error' ? ' error' : '')}>
              {saveState?.kind === 'saving' ? L.layoutSaving
                : saveState?.kind === 'saved' ? L.layoutSaved
                : saveState?.kind === 'error' ? (saveState.message ?? L.layoutSaveFailed)
                : ''}
            </span>
            <Button mini variant="quiet" onClick={fitView}>{L.fit}</Button>
            {editable ? <Button mini variant="quiet" onClick={resetLayout}>{L.resetLayout}</Button> : null}
            {editable && definition != null ? <Button mini onClick={() => setEditorOpen(true)}>{L.editDefinition}</Button> : null}
          </div>
        </div>
        <div className="fk-canvas">
          <ReactFlow
            className="fk-flow"
            nodes={nodes as never}
            edges={edgeList as never}
            nodeTypes={NODE_TYPES}
            nodesDraggable={editable}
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
      {editorOpen ? (() => {
        const editorProps: EditDefinitionPanelProps = {
          definition,
          labels: {
            editorTitle: L.editorTitle,
            hint: L.hint,
            save: L.save,
            cancel: L.cancel,
            resetDefault: L.resetDefault,
          },
          globalActions: graph.globalActions,
          onClose: () => setEditorOpen(false),
          onSave: async (def) => {
            await onSaveDefinition?.(def);
          },
          onReset: onResetDefinition
            ? async () => {
                await onResetDefinition();
              }
            : undefined,
          onValidationError,
        };
        return renderEditor ? renderEditor(editorProps) : <EditDefinitionPanel {...editorProps} />;
      })() : null}
    </>
  );
}
