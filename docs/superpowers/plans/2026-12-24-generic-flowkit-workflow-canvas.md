# Generic FlowKit workflow canvas — implementation plan

**Spec:** `docs/superpowers/specs/2026-12-24-generic-flowkit-workflow-canvas.md`
**Approved:** 2026-12-24 (user: "approved")
**Status:** In progress

## Task 1 — Generic pure modules (`web/src/flowkit-canvas/`)

- Add `schema.mjs`: structural FlowKit definition validation (any id/refs; entry/action/sla shape; returns valid/throws with code) and layout sanitizer.
- Add `graph.mjs`: `buildFlowGraph(definition, { layout, extension })` with generic stage/terminal nodes, action edges, structural self-loops, SLA label annotation, extension `classifyStage`/`expandStage`/`annotateEdge`, generic layered layout + saved layout override, stable ids for unexpanded stages.
- Add `overlay.mjs`: `applyRunOverlay(nodes, edges, overlay)` with normalized status/active stage/node/failure; no Deepkode status regexes or `kernel_failed` scanning.
- Add generic tests under `web/src/__tests__/flowkit-canvas-graph.test.mjs` covering arbitrary defs, custom extension expansion, self-loops, saved/invalid layout, cycles/unreachable, overlay; no Deepkode names required.

## Task 2 — Generic React Flow component

- Add `web/src/flowkit-canvas/FlowCanvas.tsx` + `EditDefinitionPanel.tsx` + `flowkit-canvas.css` (`.fk-*`, RF `--xy-*` variable overrides only; no Deepkode imports/API/store).
- Props: `definition`, `layout`, `extension`, `overlay`, `editable`, `saving/saveError`, `title`, `meta`, `banner` (tone/title/status/stage/reason), `labels`, `onSaveLayout`, `onSaveDefinition`, `onResetDefinition`, `onValidationError`.
- Preserve current UX: header + Failure/Idle banner, Fit, Reset layout, Edit definition side panel, JSON save/reset, drag layout save, fit-on-load, custom stage/terminal/phase nodes, loop handles, responsive layout.
- Move `.wf-*` styling into `flowkit-canvas.css` and rename to `.fk-*`; remove moved rules from `base.css`.

## Task 3 — Deepkode adapter

- Add `web/src/views/deepkodeFlowExtension.mjs`: terminal classification (failed/cancelled failure, other final success), `orchestrate.ref === 'engineering'` → plan/branches/synthesize phases with existing IDs, edge labels (`bounded loop`, `SLA`), overlay mapping from card/run status/stage, `failureReasonOf` moved here.
- Refactor `web/src/views/WorkflowView.tsx` to thin API/store adapter passing definition/layout/extension/overlay/banner/callbacks to `FlowCanvas`; retain API/client calls and labels.
- Update `web/src/__tests__/workflow-graph.test.mjs` to test Deepkode extension + generic modules parity; remove old `web/src/views/workflowGraph.mjs` imports (compat facade optional, then remove).

## Task 4 — Backend validation split

- Split `dsh/rc3/flowkit-definition.js`:
  - `validateFlowDefinitionStructure(def)` generic shape/structure checks (any id, any refs, same basic target/sla/entry/action rules), error code `FLOWKIT_DEFINITION_INVALID`.
  - `validateWorkflowDefinition(def)` Deepkode wrapper: structure + existing known refs + template id `deepkode-engineering`; keep `WORKFLOW_DEFINITION_INVALID` messages/codes.
- Add tests in `dsh/test/flowkit-definition-edit.test.mjs` for generic accepting arbitrary id/refs and rejecting structural issues, Deepkode behavior unchanged.

## Task 5 — Verification and closeout

- Run generic pure tests, Deepkode parity tests, existing `flowkit-definition-edit`/workflow suites, `web` tests, `tsc --noEmit`, Vite build, `git diff --check`.
- Rebuild/restart live app via `scripts/run-flowkit-app.sh` and smoke the Workflow tab at 1440x900; verify nodes/edges/failure banner/edit panel/layout persistence; report exact results.
- Leave spec/plan and implementation summary in repo; no commit unless requested.

## Acceptance

- Generic modules import zero Deepkode API/store/views and handle arbitrary FlowKit definitions.
- Deepkode default produces same 7 semantic nodes and behavior through `deepkodeFlowExtension.mjs`.
- Existing backend API/validation semantics and workflow runs remain unchanged.
- All listed gates pass.
