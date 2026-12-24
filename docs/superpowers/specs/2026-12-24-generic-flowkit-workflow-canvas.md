# Generic FlowKit workflow canvas — design spec

**Status:** Draft for review. No implementation is authorized by this document.
**Date:** 2026-12-24
**Scope:** Refactor Deepkode's React Flow workflow view/editor into a FlowKit-generic model and canvas, with Deepkode behavior preserved through a thin adapter.

## 1. Goal

Replace the Deepkode-specific workflow graph implementation with a reusable FlowKit workflow canvas that:

- renders **any** FlowKit `FlowDefinition` (stages, entry steps, actions, self-loops, SLAs, terminals, tracks/roles metadata) without assuming stage names such as `triage`, `assess`, `execute`, `done`, or `failed`;
- keeps host-specific workflow semantics (Deepkode's orchestration phases, terminal success/failure classification, run status mapping, failure-reason extraction, card linkage) outside the generic module through a small extension contract;
- lets a host supply its own persistence/API callbacks, so the canvas component does not fetch or mutate anything by itself;
- preserves the current Deepkode UX (Workflow tab, editable definition template, drag-saved layout, Fit, Reset layout, failure banner, latest-run highlight) and existing saved layouts;
- removes the card/Board/Kanban view from normal navigation remains unchanged from `00e502a`.

Non-goal of this refactor: changing FlowKit's durable engine, activity handlers, RRPC, or execution semantics.

## 2. Current coupling (verified)

### Frontend

- `web/src/views/workflowGraph.mjs`
  - Hardcodes `PHASES = ['plan', 'branches', 'synthesize']` and expands **any** stage whose entry contains `kind: 'orchestrate'` into those three phases.
  - Maps stage exit to `${stageId}:synthesize` for orchestrate stages and `${stageId}:plan` for entry; this is Deepkode-specific.
  - Uses stage-ID regexes (`/fail|cancel|error/`) to classify terminal variants and failure edges.
  - Uses labels such as `bounded loop`, `SLA`, and assumes Deepkode's action naming.
  - Has Deepkode-specific `failureReasonOf()` scanning `kernel_failed` history entries.
  - `highlightWorkflowGraph()` directly interprets Deepkode run status/stage strings.
- `web/src/views/WorkflowView.tsx`
  - Fetches Deepkode `/api/workflow-definition` and `/api/workflows/:runId`, reads `useProjection` cards, and hardcodes Deepkode copy and status handling.
  - Contains the React Flow node components and editor UI, so React Flow can't be reused without the Deepkode API/store.
- `web/src/styles/base.css` contains `.wf-*` / React Flow overrides, tied to `#workflowview`.

### Backend

- `dsh/rc3/flowkit-definition.js`
  - Loads `dsh/rc3/workflows/deepkode-engineering.flow.json`.
  - Validates only Deepkode's handler registry (`system: triage|assess_code`, `rule: routeTriage|routeAssess|allTasksCompleted`, `orchestrate: engineering`).
  - `validateWorkflowDefinition` mixes generic shape checks with Deepkode reference validation.
- `dsh/rc3/deepkode-flowkit.js` and `deepkode-api.js`
  - `getDefinition/saveDefinition/resetDefinition` are keyed to Deepkode's single template.
  - Save currently rejects definitions whose `id` differs from `deepkode-engineering`.
- `web/src/views/WorkflowView.tsx` already imports `@xyflow/react` and runs on React 18/Vite; the generic module can stay in the web app without a new toolchain.

## 3. Generic FlowKit model

### 3.1 FlowDefinition shape the canvas understands

The canvas should accept the flow-level parts of the FlowKit definition contract (see `flowkit/packages/core/src/types.ts` and the Elixir kernel schema), preserving fields it does not render yet:

```ts
interface FlowDefinition {
  id: string
  version: number
  roles?: string[]
  tracks?: Record<string, { initial: string; values: string[] }>
  initialStage: string
  initialStatus?: string
  actions?: Record<string, ActionDef>          // global actions (any non-final stage)
  stages: Record<string, StageDef>
}

interface StageDef {
  pendingRole?: string | null
  final?: boolean
  steady?: boolean
  entry?: StepDef[]
  entryNotify?: NotificationBinding
  disabledGlobalActions?: string[]
  sla?: { after: string; escalate: { notify?: string; action?: string } }
  actions?: Record<string, ActionDef>
}

interface StepDef {
  kind: 'system' | 'ai' | 'rule' | 'orchestrate'
  ref: string
  gate?: 'human' | 'auto'
  decide?: string
}

interface ActionDef {
  to: string
  kind?: 'human' | 'system' | 'signal'
  status?: string
  pendingRole?: string | null
  tracks?: Record<string, string>
  guards?: string[]
  policy?: string
  notify?: NotificationBinding
}
```

The generic module must not require any particular stage IDs, refs, or workflow `id`.

### 3.2 Default generic graph rules

Default rendering (no host extension):

1. **One node per stage.** Node id is the stage id (preserves current stable IDs for non-expanded stages). Final stages become `terminal` nodes.
2. **Entry metadata** is shown on the node: entry step kinds/refs (e.g. `system + rule`, `orchestrate`), `pendingRole`, `steady`, SLA window. Unknown/new step kinds are shown as-is; no ref allow-list in the UI.
3. **Action edges** come from `stage.actions`: `source = stage node` (or extension-defined exit node), `target = target stage node` (or extension-defined entry node). Edge label is the action name, with optional metadata (action kind, guards, policy, tracks, pendingRole) kept on `edge.data`/tooltip.
4. **Self-loop** is detected structurally (`action.to === sourceStage`), rendered with dedicated loop handles and label `<action> · loop` (not `bounded loop`).
5. **SLA** annotates the stage's referenced action edge label with `· SLA <after>` when `sla.escalate.action` matches a defined action; it never invents an edge.
6. **Terminal classification** is extension-provided. Generic default is neutral terminal (`final: true`). No regex on stage ids. `classifyStage()` returns `success | failure | neutral`.
7. **Global actions** are not stage edges; they are listed in the canvas metadata/side panel as “global actions” (available from any non-final stage) in v1.
8. **Fields not rendered** (entryNotify, notifications, track transitions, disabled global actions, etc.) remain in the definition JSON and are never stripped by UI edits.
9. **No hardcoded orchestration phases.** A generic `orchestrate` stage is a normal stage node unless a host extension expands it.

### 3.3 Generic graph model and pure modules

All non-React logic lives in framework-agnostic ES modules (testable with `node --test`, matching current repo convention):

```text
web/src/flowkit-canvas/
  schema.mjs          # structural validation + normalization/defaulting
  graph.mjs           # buildFlowGraph(definition, {layout, extension}) + layout
  overlay.mjs         # normalize run status + highlight nodes/edges
  FlowCanvas.tsx      # ReactFlowProvider + canvas + generic node components
  EditDefinitionPanel.tsx
  flowkit-canvas.css  # .fk-* styles + React Flow --xy-* var overrides
  types.d.ts / JSDoc  # optional types for consumers
```

```ts
buildFlowGraph(definition, { layout, extension }) -> {
  nodes: FlowNode[];
  edges: FlowEdge[];
  warnings?: GraphWarning[];
}

interface FlowNode {
  id: string;
  kind: 'stage' | 'terminal' | 'phase' | 'extension';
  title: string;
  subtitle?: string;
  badges?: string[];
  stageId: string;
  entryNode?: boolean;
  exitNode?: boolean;
  variant?: 'success' | 'failure' | 'neutral';
  position: { x: number; y: number };
  data: Record<string, unknown>;
}

interface FlowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  label?: string;
  kind: 'flow' | 'loop' | 'failure' | 'phase' | 'extension';
  data: Record<string, unknown>;
}
```

#### Layout

- Saved layout (`nodeId -> {x, y}`) always wins; invalid positions are dropped.
- Default layout uses deterministic layered columns (longest-path relaxation from `initialStage`, loops ignored, orientation left-to-right) for **whatever nodes the graph model produced**.
- Terminal nodes are placed in the last column; multiple terminals stack vertically.
- Extension-provided phase nodes take part in the same layout; an extension may supply relative ordering/position hints.
- No `COL_W`/`ROW_H` node-name logic; spacing constants live in `graph.mjs` and can be overridden by props if needed.
- Existing Deepkode saved layouts must still match: raw stage nodes remain keyed by stage id; Deepkode phase nodes remain `${stageId}:${phase}`.

### 3.4 Host extension contract

Host-specific semantics enter only through `extension`:

```ts
interface FlowCanvasExtension {
  id: string;

  // Visual classification for a stage (default: final -> neutral terminal).
  classifyStage?(stageId, stage, definition): {
    variant?: 'success' | 'failure' | 'neutral';
    label?: string;
  } | undefined;

  // Optional expansion of one stage into subflow nodes (e.g. Deepkode orchestrate phases).
  expandStage?(stageId, stage, definition): StageExpansion | null;

  // Optional edge annotation/label augmentation (e.g. SLA text, host terminology).
  annotateEdge?(edge, ctx: { fromStageId; actionName; action; definition }): Partial<FlowEdge> | undefined;

  // Host run -> normalized canvas overlay.
  overlayFromRun?(run, definition): FlowRunOverlay | null;
}

interface StageExpansion {
  entryNodeId: string;          // must be one of nodes[].id
  exitNodeId: string;           // must be one of nodes[].id
  nodes: Array<{
    id: string;                 // deterministic; must be unique and not collide
    title: string;
    subtitle?: string;
    badges?: string[];
    kind?: 'phase' | 'extension';
    data?: Record<string, unknown>;
  }>;
  edges: Array<{ id: string; source: string; target: string; label?: string; kind?: 'phase' | 'extension' }>;
}

interface FlowRunOverlay {
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | string;
  activeStageIds?: string[];
  activeNodeIds?: string[];
  failureReason?: string | null;
}
```

Rules:

- `expandStage` runs only if the extension explicitly opts in; generic stages never expand.
- If a stage expands, all incoming action edges target `entryNodeId`, all outgoing action edges originate from `exitNodeId`, and phase chain edges are supplied by the extension. This removes `stageEntryNode`/`stageExitNode` and `PHASES` from generic code.
- Deepkode's extension maps `orchestrate.ref === 'engineering'` to `plan → branches → synthesize` and adds `kind: 'phase'` nodes; any other orchestrate ref stays an unexpanded stage with a warning badge (host can extend later).
- `classifyStage` lets Deepkode mark `failed`/`cancelled` terminal as failure and `done` as success without generic regexes.
- `annotateEdge` lets Deepkode keep its current `· bounded loop` / `· SLA` labels while generic defaults say `loop` / `SLA`.
- `overlayFromRun` contains status mapping and failure extraction; `failureReasonOf` moves into the Deepkode extension module.

### 3.5 Generic run overlay / highlighting

Replace Deepkode status regexes with normalized overlay fields:

- Generic `applyRunOverlay(nodes, edges, overlay, extension)` marks:
  - `activeNodeIds` directly when supplied;
  - nodes whose `stageId` is in `activeStageIds`;
  - terminal outcome nodes by `variant` when status is `succeeded`, `failed`, or `cancelled`;
  - edges touching active nodes (highlight) and target terminal failure edges if explicitly marked.
- No scanning of status strings beyond normalized overlay; no `kernel_failed` in generic code.
- Deepkode adapter maps run snapshots/status/stage to `FlowRunOverlay`, including `activeStageIds = [stage]` and failure reason from `failureReasonOf()` (moved to adapter).

## 4. Generic React Flow component API

`FlowCanvas` is presentational and host-agnostic:

```ts
interface FlowCanvasProps {
  definition: FlowDefinition;
  layout?: Record<string, { x: number; y: number }>;
  extension?: FlowCanvasExtension;
  overlay?: FlowRunOverlay | null;
  editable?: boolean;
  saving?: boolean;
  saveError?: string | null;
  labels?: Partial<{
    title: string;
    fit: string;
    resetLayout: string;
    editDefinition: string;
    save: string;
    cancel: string;
    resetDefault: string;
    layoutSaved: string;
    layoutSaveFailed: string;
    noRun: string;
  }>;
  onSaveLayout?: (layout: Record<string, { x: number; y: number }>) => Promise<void> | void;
  onSaveDefinition?: (definition: FlowDefinition) => Promise<void> | void;
  onResetDefinition?: () => Promise<void> | void;
  onValidationError?: (message: string) => void;
}
```

Behavior:

- No `fetch`, no `useProjection`, no Deepkode imports inside generic modules.
- Dragging nodes updates local state and calls `onSaveLayout(layout)` only when `editable`.
- “Edit definition” opens the JSON side panel; **Save** validates locally (`schema.mjs`), then calls `onSaveDefinition(definition)`; host/server validation errors remain authoritative. **Reset default** calls `onResetDefinition`.
- Fit / Reset layout and fit-on-initial-layout port from current `WorkflowView` (including `useNodesInitialized` deferral); React Flow styles use `.fk-*` classes and CSS variables only.
- Existing node visuals are preserved through generic node kinds (`stage`, `terminal`, `phase`, `extension`) with host extension data; no Deepkode strings in generic components.

## 5. Deepkode adapter

`web/src/views/WorkflowView.tsx` becomes a thin host adapter:

- Loads `/api/workflow-definition` and latest workflow run via existing API client, plus `useProjection` cards; keeps the Workflow tab/route and removes no existing capabilities.
- Supplies `deepkodeFlowExtension` from a host module, e.g. `web/src/views/deepkodeFlowExtension.mjs`:
  - `classifyStage`: `failed`/`cancelled`/failure-like terminal → `failure`; other terminal → `success`; non-final → neutral.
  - `expandStage`: `orchestrate.ref === 'engineering'` → phases `plan`, `branches`, `synthesize` with IDs `${stageId}:plan`, etc.; phase chain edges.
  - `annotateEdge`: preserve `bounded loop` and `SLA` wording/behavior.
  - `overlayFromRun`: map Deepkode card/run status + stage to `FlowRunOverlay`; `failureReasonOf` scans `kernel_failed` history.
- Maps API responses/callbacks to `FlowCanvas` props; keeps “pinned template · edits affect new runs only” copy.
- Current `Web/src/views/WorkflowView.tsx` UI tests are replaced/added with pure generic graph tests + Deepkode extension parity tests (no browser required).

Backend split (minimal, pragmatic):

- `dsh/rc3/flowkit-definition.js` exports:
  - `validateFlowDefinitionStructure(def)` — generic FlowKit shape checks (plain object, id/version/initialStage/stages, entry/action/sla shape and target existence), no handler allow-list, any definition id.
  - `validateWorkflowDefinition(def)` — Deepkode compatibility: structural checks + current Deepkode handler ref allow-list and `deepkode-engineering` template rule (unchanged behavior/errors).
  - default definition loading/exports unchanged (`FLOWKIT_DEFINITION_JSON`, `FLOWKIT_DEFINITION`).
- `GET/PUT/DELETE /api/workflow-definition`, storage, and Deepkode handler registry stay Deepkode-owned; generic canvas accepts any FlowDefinition supplied by any host.
- No change to FlowKit durable state, pin semantics, activity handler refs, or storage schema in this refactor.

## 6. Files and migration

New generic module:

- `web/src/flowkit-canvas/schema.mjs`
- `web/src/flowkit-canvas/graph.mjs`
- `web/src/flowkit-canvas/overlay.mjs`
- `web/src/flowkit-canvas/FlowCanvas.tsx`
- `web/src/flowkit-canvas/EditDefinitionPanel.tsx`
- `web/src/flowkit-canvas/flowkit-canvas.css`
- `web/src/flowkit-canvas/types.d.ts` (if useful)

Host adapter:

- `web/src/views/WorkflowView.tsx` — API/store wiring + Deepkode labels only.
- `web/src/views/deepkodeFlowExtension.mjs` (new) — phases, terminal classification, SLA/loop labels, failure reason, overlay mapping.
- `dsh/rc3/flowkit-definition.js` — split generic validator from Deepkode validator; keep current Deepkode tests green.
- `web/src/styles/base.css` — remove `.wf-*` rules moved to `flowkit-canvas.css`; host CSS variables remain.

Retire:

- `web/src/views/workflowGraph.mjs` — replaced by generic `graph.mjs` + `deepkodeFlowExtension.mjs`; temporarily re-export if import compatibility is needed.
- Old `GraphView.tsx` / `KanbanView.tsx` remain unused; no new coupling.

Backward compatibility:

- Saved layout node IDs unchanged for Deepkode default: stage IDs (`triage`, `assess`, `execute`, `done`, `failed`) and extension phase IDs (`execute:plan`, `execute:branches`, `execute:synthesize`).
- Existing API paths, response envelope, validation error codes (`WORKFLOW_DEFINITION_INVALID`), tab labels, and default Workflow route remain unchanged.
- New generic module has zero imports from `api/client`, `store`, or `views`.

## 7. Test plan

### Generic pure tests (`web/src/__tests__/flowkit-canvas-*.test.mjs`)

- arbitrary definition with non-Deepkode stage IDs and final IDs renders one node per stage, action edges, loop from structural target, SLA annotation, terminal neutral by default;
- extension `classifyStage` marks arbitrary terminal success/failure without ID regexes;
- extension `expandStage` replaces an orchestrate stage with custom phase nodes/edges and routes incoming/outgoing actions through `entryNodeId`/`exitNodeId`; unexpanded orchestrate stage stays one node;
- saved layout wins, invalid layout dropped, deterministic layered layout handles cycles/unreachable/multiple terminals;
- overlay highlighting from normalized `FlowRunOverlay`; failure reason only via extension override;
- structural validator accepts any definition id/refs and rejects missing target/initialStage/malformed entry/actions/sla (generic suite separate from Deepkode allow-list suite).

### Deepkode parity tests

- default `deepkode-engineering` definition + Deepkode extension produces the same semantic graph as current `workflowGraph.mjs` (7 nodes: triage, assess, execute:plan, execute:branches, execute:synthesize, done, failed; corresponding edges, loop/SLA labels, terminal variants);
- highlight behavior for running triage/assess/execute/succeeded/failed/cancelled matches current tests;
- failure reason extraction from `kernel_failed` history and `run.error` unchanged;
- existing backend `flowkit-definition-edit`, workflow API/workflow run tests stay green; Deepkode template save still rejects unknown handler refs and wrong template id.

### Gates

- `mise exec -- node --test web/src/__tests__/flowkit-canvas-*.test.mjs web/src/__tests__/workflow-client.test.mjs`
- `mise exec -- node --test dsh/test/flowkit-definition-edit.test.mjs dsh/test/flowkit-workflow.test.mjs ...` (existing FlowKit/Deepkode suites)
- `mise exec -- pnpm --dir web exec tsc --noEmit`
- `cd web && mise exec -- node node_modules/vite/bin/vite.js build`
- `git diff --check`

## 8. Non-goals / retained limits

- No FlowKit engine/definition schema change, no new handler kinds, no durable execution changes.
- No visual edge-rewiring or node palette editor in this refactor; edit scope stays “JSON template + node layout” as today (generic component has structured hooks for a later inspector).
- No removal of Deepkode-specific validation/registry semantics; only separation from generic shape validation.
- No multi-template manager UI; FlowKit can render any definition handed to it, but Deepkode continues a single active template in this pass.
- No move to a separately published package yet; the internal module boundary must be clean enough to extract later and avoid Deepkode imports.

## 9. Proposed implementation order

1. **Generic model**: add `schema.mjs`/`graph.mjs`/`overlay.mjs` + tests; leave current UI wired to old implementation until parity tests pass.
2. **Generic canvas**: move React Flow node components/editor/toolbar to `FlowCanvas.tsx` + CSS; no API imports; preserve visuals.
3. **Deepkode adapter**: add `deepkodeFlowExtension.mjs`, shrink `WorkflowView.tsx` to API/store wiring, port status/failure mapping; verify parity tests.
4. **Backend validator split**: separate structural validator in `flowkit-definition.js`; keep Deepkode validation behavior and error codes; rerun backend suites.
5. **Cleanup**: remove old `.wf-*` CSS/`workflowGraph.mjs` (or compat re-export), rebuild, live smoke via script, update docs.

## 10. Decision requested

Approve the shape above, especially:

1. Keep the generic module in-tree at `web/src/flowkit-canvas/` now (package-ready, zero host imports) rather than creating a new FlowKit npm package in this pass.
2. Keep edit scope as JSON template + drag-saved layout; no visual edge authoring yet.
3. Keep Deepkode's backend `/api/workflow-definition` and handler-ref/template-id restrictions as host semantics, while the generic canvas + structural validator accept arbitrary FlowKit definitions.

After approval, implementation should proceed task-by-task with the parity and generic test gates above.
