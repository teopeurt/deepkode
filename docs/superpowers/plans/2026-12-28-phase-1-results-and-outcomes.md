# Phase 1 — Results and outcomes (implementation plan)

Status: implemented and verified 2026-12-29 (all six tasks including P1-5) · Base: Deepkode `738dec6` + Phase 1 uncommitted working tree; FlowKit `3787f7f` untouched (no executor change in this phase). Parent plan: [programme](2026-12-27-deepkode-agentic-architecture-v1.md) row 1.

## Exit criteria

1. `GET /api/workflows/:runId` carries `outcome` (`state`, `reason`, `source`) that separates engine completion from goal success, and `result` with the explanations the agents already store; `status` and `stage` stay unchanged for existing consumers.
2. The card drawer has a **Result** view, selected by default whenever a run is waiting or finished. It shows the outcome with its reason, the stored step-by-step explanations, the final summary and evidence with the existing recorded / reported / none distinction.
3. Two defects found in the assessment are fixed at their real boundaries: the template model override never reaches model routing as a usable route, and route mappings accept actions that are illegal at the rule's stage.
4. Verified live on persisted cards, including the original "scan the directory" rejection, at 1440×900 and 390×844, with backend and web suites and the Vite build green.

## Tasks — tests first in each

- [ ] **P1-1 Outcome model.** New pure `dsh/rc3/flowkit-outcome.mjs`: `goalOutcome({ status, stage, run, activityRows })` → `{ state, reason, source }` with states `in_progress | needs_input | succeeded | unsuccessful | cancelled | execution_error`. Mapping: `Cancelled` → cancelled; `Waiting` on a human wait → needs_input; `Running` → in_progress; `Completed/done` → succeeded; `Completed/failed` → unsuccessful with the reason taken from the last stored triage, assessment or synthesis output, or the transition-limit stop; `Failed`/`Terminated` → execution_error with the kernel or stall reason. Tests `dsh/test/flowkit-outcome.test.mjs`, table-driven over the persisted historical shapes.
- [ ] **P1-2 Result assembly.** New pure `dsh/rc3/flowkit-result.mjs`: `workflowResult({ run, activityRows })` → `{ summary, steps, evidence, verification, truncated }` built from the stored rows for triage, assessment, planning, branch tasks and synthesis; bounded to 32 steps and 4,000 characters each with an explicit truncated flag. Agent text is labelled as the agent's statement with its activity and session, never as a verified fact. Wire both into the detail object at `dsh/rc3/deepkode-flowkit.js:1220–1232`, reusing the rows already loaded at `:1067`. Extend `dsh/test/flowkit-workflow-detail.test.mjs` (existing eight tests unchanged) with rejection, blocked assessment, branch failure, budget stop, waiting, cancelled, kernel failure and success-without-artifacts cases.
- [ ] **P1-3 Result view.** Add `result` to the tab list at `web/src/views/TaskDetailDrawer.tsx:28–34` and a `tab === 'result'` pane in `web/src/views/WorkflowDetailPanels.tsx`; carry outcome and result through `normalizeWorkflowDetail` in `web/src/views/workflowDetail.mjs` with `outcomeLabel`/`outcomeTone`, tested in `web/src/__tests__/workflow-detail.test.mjs`. Default tab is Result when the outcome is not `in_progress`, otherwise Brief as today. Render text escaped as plain text (no raw HTML or Markdown injection). Historic rows without stored explanations show "No stored explanation for this run". No horizontal overflow at 390 px.
- [ ] **P1-4 Correctness.** (a) Model override: `dsh/rc3/flowkit-template.js:333` accepts `model` only as `{ provider, model }` with two non-empty strings; `normalizeWorkflowTemplate` drops the legacy empty string; `dsh/rc3/flowkit-activities.js:269–271` passes the object through to the route check at `dsh/rc3/deepkode-tasks.js:449`. Tested against that real shape. (b) Route legality: `checkRouteMapping` at `dsh/rc3/flowkit-template.js:344–353` validates each target action at the rule's own stage through `resolveWorkflowAction`, so an action that exists elsewhere or on a final stage is rejected. Tests in `flowkit-definition-edit.test.mjs` and `flowkit-template.test.mjs`.
- [ ] **P1-5 Reply control (recommended).** In the Result pane, when the outcome is `needs_input` and a `waitId` is present, render the declared human actions as explicit buttons that post `POST /api/workflows/:runId/update` with `{ action, operationId, expectedRevision, waitId, confirm_local: true }`, show typed errors inline and refresh the detail. Pure request builder with tests. This puts the Phase 0.1 capability in the product; strike this task to defer it to Phase 3.
- [ ] **P1-6 Verification.** `mise exec -- node --test dsh/test/*.test.mjs`; web suites; Vite build; typecheck filtered to touched files. Restart the launcher from this branch, then check in the browser the `wffix` cards (hello, inventory, retry) and the scan card `c-my37lhe4-9e51`: outcome text, Result content, retry still offered on `Completed/failed`, zero console errors, layouts at 1440×900 and 390×844.

## Result — verified 2026-12-29 (uncommitted)

- Backend `dsh/test/*.test.mjs` 155 passed; web `src/__tests__` 79 passed; Vite build OK; `git diff --check` clean; typecheck for touched files clean (one pre-existing unused variable in `store/ui.ts` predates this work).
- Live instance restarted onto this branch (detached with `setsid` after a session interruption reaped the earlier background start). Verified in Chromium:
  - Scan card `c-my37lhe4-9e51`: fresh load opens **Result**; badge `Unsuccessful`, `source triage`, `verification · none`; reason shows the stored triage rejection (the text that was previously invisible); one triage step with session `task-31bfc470-4cc`; evidence and artifacts show explicit empty states; Retry still offered; agent-statements disclaimer shown.
  - Hello card `c-my35x4zi-366f`: `Succeeded · source synthesize · verification none`, six steps; the synthesis text itself notes no evidence `hello.txt` was created.
  - Inventory card `c-my4f544z-0c79`: `Succeeded · verification recorded`, eight steps.
  - Ordinary task card `task-05508d8c-b4c`: five tabs only (no Result), composer intact; a forced `&tab=result` hash falls back to its ordinary pane.
  - Phone 390×844 (true layout viewport): drawer 28→378 inside 390 after the open animation; Result pane client = scroll width (no pane overflow); all six tab labels fit their 57px cells after the fix below. The 672px document overflow is the board behind the drawer (pre-existing baseline).
  - Desktop 1440×900: no overflow; all sections legible, Artifacts below the fold reachable via the drawer scroll.
- Fixes made during verification: `visibleTabs` so Result exists only for workflow cards (buttons and keyboard navigation both follow it); mobile tab-strip fit (11px labels, drawer-scoped padding) in the 480px media query; rebuilt and re-tested.
- Disclosed deviation: P1-4(a) accepts a string override resolved within the project's configured provider (and an explicit `{provider, model}` object) instead of the plan's object-only wording, which would have broken the existing template editor's model field.
- Not exercised live: the reply control buttons (P1-5) — covered by unit tests (`workflow-reply.test.mjs`) and the endpoint by the 14-scenario integration; the live database currently has no waiting run, and authoring a human-wait template on the live project was out of scope.

## Non-goals

No executor or protocol changes. No output types beyond the stored text. No Board redesign; the card pill keeps the run status. Approval bound to a proposed operation remains Phase 3; template revision history remains Phase 2.

## Risks

Stored summaries are model output and are presented as statements with provenance, not facts. Restarting the launcher moves the running development instance onto this branch.

## Approval requested

Execute P1-1 to P1-6 on approval. Reply "approved" for everything, or "approved without P1-5" to defer the reply control.
