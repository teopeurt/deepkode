// Responsibility: Deepkode host adapter for the generic FlowKit canvas
// (web/src/flowkit-canvas/FlowCanvas.tsx). All Deepkode specifics live here or
// in deepkodeFlowExtension.mjs — the canvas itself is host-agnostic.
// Data flow: GET /api/workflow-definition → FlowCanvas (definition + layout +
// deepkodeFlowExtension); dragging nodes persists layout (PUT definition+layout);
// "Edit definition" saves/resets the JSON template (edits affect NEW runs only
// — every run pins the definition JSON it started with). The latest workflow
// card (useProjection + /api/projects/:pid/cards summaries) drives the status
// banner and the normalized run overlay; a Failed run surfaces its failure
// reason (kernel_failed history message / run error, via failureReasonOf).
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import * as api from '../api/client';
import { useProjection } from '../store/projection';
// @ts-expect-error host extension module ships no type declarations (allowJs is off by design)
import { deepkodeFlowExtension, failureReasonOf, overlayFromRun } from './deepkodeFlowExtension.mjs';
import { FlowCanvas } from '../flowkit-canvas/FlowCanvas';
import type { FlowBanner, FlowCanvasProps } from '../flowkit-canvas/FlowCanvas';
import { WorkflowTemplateEditor } from './WorkflowTemplateEditor';

export function WorkflowView({ pid }: { pid: string }): ReactNode {
  const revision = useProjection((s) => s.revision);
  const cards = useProjection((s) => s.cards[pid] || {});

  const [envelope, setEnvelope] = useState<api.WorkflowDefinitionEnvelope | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [layout, setLayout] = useState<Record<string, api.WorkflowNodePos>>({});
  const [latestRun, setLatestRun] = useState<{ runId: string; status: string; stage: string; title: string } | null>(null);
  const [failureReason, setFailureReason] = useState<string | null>(null);
  const [fetchedCards, setFetchedCards] = useState<api.CardSummary[] | null>(null);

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

  // Layout persistence: PUT definition+layout (the definition stays as-is).
  const onSaveLayout = useCallback(async (nextLayout: Record<string, api.WorkflowNodePos>) => {
    if (!envelope) return;
    const env = await api.saveWorkflowDefinition({ definition: envelope.definition, layout: nextLayout });
    setEnvelope(env);
    setLayout(env.layout);
  }, [envelope]);

  // Definition persistence: PUT definition with the CURRENT layout.
  const onSaveDefinition = useCallback(async (definition: unknown) => {
    if (!envelope) return;
    const env = await api.saveWorkflowDefinition({
      definition: definition as api.WorkflowDefinitionShape,
      layout,
    });
    setEnvelope(env);
    setLayout(env.layout);
  }, [envelope, layout]);

  // Reset template: DELETE → back to the pinned default (layout cleared).
  const onResetDefinition = useCallback(async () => {
    const env = await api.resetWorkflowDefinition();
    setEnvelope(env);
    setLayout(env.layout);
  }, []);

  const meta = envelope
    ? `${envelope.id} · v${envelope.definition.version} · ${envelope.is_default ? 'pinned template' : 'custom template'} · edits affect new runs only`
    : (loadError ?? 'Loading template…');

  const failed = latestRun ? /fail/i.test(latestRun.status) : false;
  const completed = latestRun ? /complet/i.test(latestRun.status) : false;
  const banner: FlowBanner | null = latestRun
    ? {
        tone: failed ? 'bad' : completed ? 'ok' : 'running',
        title: latestRun.title || 'Workflow run',
        status: latestRun.status,
        stage: latestRun.stage || '—',
        reason: failureReason,
      }
    : null;

  // Normalized run overlay for the canvas (status + active stage), via the
  // Deepkode extension; no run → null overlay → nothing highlighted.
  const overlay = useMemo(
    () => (envelope
      ? overlayFromRun(latestRun ? { status: latestRun.status, stage: latestRun.stage } : null, envelope.definition)
      : null),
    [envelope, latestRun],
  );

  const canvasProps: FlowCanvasProps = {
    definition: envelope?.definition ?? null,
    layout,
    extension: deepkodeFlowExtension,
    overlay,
    editable: true,
    title: 'Workflow',
    meta,
    banner,
    onSaveLayout,
    onSaveDefinition,
    onResetDefinition,
    renderEditor: (editorProps) => <WorkflowTemplateEditor {...editorProps} />,
  };
  return <FlowCanvas {...canvasProps} />;
}
