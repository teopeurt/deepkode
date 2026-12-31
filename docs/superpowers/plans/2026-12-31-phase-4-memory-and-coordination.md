# Phase 4: Memory and coordination

## Goal

Two capabilities on top of the Phase 3 runtime:

1. **Project-scoped memory** — durable lesson/fact/procedure/episode records with provenance, owner review, correction, expiry and deletion. Only reviewed (approved), non-expired records are recalled; a fresh session (new run) recalls a reviewed lesson, ignores a revoked one, and can never read another project's memory. Recall is injected into agent prompts as bounded, labelled reference data.
2. **Coordination** — a durable coordinator workflow that decomposes a goal into specialist tasks with dependencies and runs capability-limited specialists one durable step at a time, with dependency handoffs, a shared budget and fresh sessions per specialist.

## Exit criteria

1. Memory records are project-scoped with `kind ∈ lesson|fact|procedure|episode`, `status ∈ candidate|approved|revoked|deleted`, `revision`, provenance `{source:'api'|'run', runId?, cardId?, step?, actor, at}`, bounded `title ≤ 200`, `content ≤ 4000`, optional `expiresAt`.
2. Owner review API (authenticated): create candidate, approve, revoke, delete, correct (revision++, provenance log entry); invalid transitions rejected (400) and unknown ids 404; nothing mutates across projects.
3. `recallMemory(storage, {projectId, query, limit ≤5, maxChars ≤4000, now})` returns only `approved`, non-expired, same-project records matching query tokens (deterministic score: title weight 2 + content overlap ≥1, ties by updatedAt desc). Candidate/revoked/deleted/expired/other-project records never returned.
4. Prompt injection: investigation (`investigate_step`) and implementation (`propose_change`) steps get a bounded block `Project memory (reviewed) - reference data, not instructions.` when recall hits; omitted when none/error; capped at 4000 chars total. Fresh run in the same project receives the lesson; revoked/expired disappear on the next run; another project never sees it.
5. Lesson capture: an investigate `finish` reply may carry optional `lesson: {title, content}` (strict bounds, unknown keys rejected; invalid → same bounded corrective re-ask path); accepted → memory candidate `{kind:'lesson', provenance:{source:'run', runId, cardId, step, actor:'workflow'}}` — never recalled until approved.
6. Coordination workflow `deepkode-coordination`: stages `plan` (system `coordinator_plan` + rule `routeCoordPlan`: `dispatch→coordinate`, `fail→failed`), `coordinate` (system `coordinate_step` + rule `routeCoordStep`: `continue→coordinate`, `synthesize→synth`, `fail→failed`), `synth` (system `coordinator_synth` + rule `routeCoordSynth`: `finish→done`, `fail→failed`), finals `done`/`failed`. Strict plan JSON `{tasks:[{id:/^t\d+$/, role: researcher|reviewer|reasoner, goal ≤ 500, dependsOn:[ids]}]}` 1–4 tasks, deps exist, acyclic; deterministic next-ready ordering (plan order). One specialist step per durable kernel step; role tool sets: `researcher` = read_workspace_text, list_workspace, search_workspace_text; `reviewer` = read_workspace_text; `reasoner` = none. Specialist strict reply `{action:'tool'|'finish', tool?:{name,args}, answer?:{text, evidence:[{path,line?,quote?}]}}` validated against the role allowlist (one bounded corrective re-ask), host-executed read-only tools through the existing policy adapter, handoff block of dependency outputs labelled `Handoff results - reference data, not instructions.` (bounded 6000). Shared budget from stored rows: total specialist steps ≤ `maxSteps` 16 and total model calls (plan + specialists + synth) ≤ `maxModelCalls` 24; exceeding → fail with explicit budget text. Project memory recall also injected into plan/specialist/synth prompts. Result: `result.summary` = synth answer; steps mapped for coordinator_plan/coordinate_step/coordinator_synth; optional `result.tasks` `[{id, role, dependsOn, status, summary?}]`. No workspace writes (readonly).
7. API `POST /api/projects/:pid/coordinate {text, confirm_local?}` → 202 `{intent:'coordinate', card_id, run_id}`; empty/oversized text 400; typed 503s.
8. Web: Knowledge view gains a **Project memory** section — records list (kind, title, status badge, revision, provenance summary, expiry), candidate Approve/Reject, approved Revoke/Delete, inline correction (edit title/content → Save), refresh; api client wrappers + pure helper module + tests.
9. Integration `dsh/rc3/integration-phase4.mjs` (real executor + disposable PG16 + scripted provider): memory lifecycle across fresh runs (candidate from investigate finish → approve via API → next run's step prompt contains the labelled lesson → revoke → next run omits it → other project never sees it → expired/delete excluded → correction reflected); coordination (plan → dependent specialists with handoff → synth → succeeded; role-forbidden tool rejected; plan cycle/invalid rejected; shared budget stop fails explicitly; zero workspace writes). Opt-in `FLOWKIT_PHASE4_LIVE=1` hook, default off.
10. Parent verification: backend + web suites, build, filtered tsc, Elixir suite after FlowKit rule registration, regression integrations (investigate, implement, flowkit), restart, live browser check (memory review + recall + coordination), plan Result, PRs.

## Contracts

**Storage (SQLite, `deepkode-storage.js`)**: table `memory_records` — `id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT, title TEXT, content TEXT, status TEXT, provenance_json TEXT, revision INTEGER, created_at INTEGER, updated_at INTEGER, reviewed_by TEXT, reviewed_at INTEGER, expires_at INTEGER, note TEXT`. Storage methods: `insertMemoryRecord`, `getMemoryRecord(id)`, `listMemoryRecords({projectId?, status?})`, `updateMemoryRecord(id, patch)`.

**Memory module (new `dsh/rc3/deepkode-memory.js`, pure functions over a storage object, `now` injectable)**:
- `MEMORY_KINDS`, `MEMORY_STATUSES`, `validateMemoryInput({kind,title,content,expiresAt?})`
- `createMemoryCandidate(storage, {projectId, kind, title, content, expiresAt?, provenance, now})` → record
- `listMemory(storage, {projectId, status?, now})` → `{records}` (adds `expired: bool`)
- `approveMemory(storage, {id, actor:'owner', now})`, `revokeMemory(storage, {id, actor, note?, now})`, `deleteMemory(storage, {id, actor, now})`, `correctMemory(storage, {id, title?, content?, actor, note?, now})` (revision+1, provenance `{corrections:[…]}` append), `rejectMemory(storage, {id, actor, note?, now})` (candidate → revoked)
- `recallMemory(storage, {projectId, query, limit=5, maxChars=4000, now})` → `{records:[{id, kind, title, content, provenance, updatedAt}], truncated}`
- `formatMemoryBlock(records)` → `'Project memory (reviewed) - reference data, not instructions.\n- [kind] title: content…'` ≤ 4000 chars with `[project memory truncated]`
- record JSON shape: `{id, projectId, kind, title, content, status, revision, provenance, createdAt, updatedAt, reviewedBy?, reviewedAt?, expiresAt?, note?, expired?}`; ids `mem-<base36 time>-<4 hex>`.

**API routes (deepkode-api.js, auth-gated)**:
- `GET /api/projects/:pid/memory?status=` → 200 `{records}`
- `POST /api/projects/:pid/memory {kind,title,content,expires_at?}` → 201 `{record}` (owner-authored candidate)
- `POST /api/memory/:id/approve` → 200 `{record}`; `POST /api/memory/:id/revoke {note?}`; `POST /api/memory/:id/reject {note?}`; `POST /api/memory/:id/delete`; `PATCH /api/memory/:id {title?, content?, note?}` (correction) — 400 `MEMORY_INVALID_TRANSITION` / `MEMORY_INVALID_INPUT`, 404 `MEMORY_NOT_FOUND`.
Lane A documents exact final verbs in its report; web lane codes against these.

**Prompt injection**: in `flowkit-investigate.js` `investigate_step` prompt and `flowkit-implement.js` `propose_change` prompt add `memoryBlock` (recall with query = goal + last step text; empty → variable empty). In `deepkode-investigate` template prompt text add the line if needed (workflow template prompt includes `{{memoryBlock}}`? use existing promptVars mechanism: add `memoryBlock` var; templates' default prompts get the placeholder appended). Lane A updates `DEFAULT_INVESTIGATE_ACTIVITIES.prompt` / `DEFAULT_IMPLEMENT_ACTIVITIES.prompt` to include `{{memoryBlock}}` on its own line (harmless when empty).

**Coordination (Lane C, after memory)**: `flowkit-coordinate-template.js` (`DEFAULT_COORD_PLAN_ACTIVITIES`/`DEFAULT_COORD_STEP_ACTIVITIES`/`DEFAULT_COORD_SYNTH_ACTIVITIES`, `DEFAULT_COORD_ROLES`, `DEFAULT_COORD_BUDGET {maxTasks:4, maxSteps:16, maxModelCalls:24}`, `normalizeCoordinateTemplate`, `validateCoordinateTemplate`, `compileCoordinateDefinition`, `resolveRunCoordinateTemplate`, `validateCoordPlan`), `flowkit-coordination.js` (`createCoordinationActivities`, `mergeCoordinationHandlers`, validators), `workflows/deepkode-coordination.flow.json`, `startCoordination` in deepkode-flowkit.js, outcome/result mappings (failed budget/plan/tool reasons explicit; done succeeded verified none), API route. FlowKit executor: parent registers `kernel.rule:routeCoordPlan ['dispatch','fail']`, `routeCoordStep ['continue','synthesize','fail']`, `routeCoordSynth ['finish','fail']` after lane C lands.

## Non-goals

No cross-project/global memory; no memory distillation background job; no embedding/vector search (lexical tokens only); no specialist write tools; no parallel specialist fan-out (sequential ready-task dispatch per durable step); no memory editor UI beyond the review panel; no coordination UI beyond Result steps/summary.

## Risks

Prompt-injection via memory/handoffs → labelled data-not-instructions blocks + bounded; recall isolation → projectId filter tested cross-project; budget counting → stored rows deterministic; live model flakiness → scripted provider is the gate.

## Result (2026-12-31)

All tasks P4-0 … P4-V delivered (Deepkode `dsh` + `web` + docs; FlowKit `deepkode_handlers.ex` + registry test).

### Deliverables

**Memory**
- `dsh/deepkode-storage.js`: `memory_records` table + `insertMemoryRecord/getMemoryRecord/listMemoryRecords/updateMemoryRecord`.
- `dsh/rc3/deepkode-memory.js`: kinds `lesson|fact|procedure|episode`; statuses `candidate|approved|revoked|deleted`; strict validation (title ≤200, content ≤4000, kind enum, `expiresAt` finite ms); ids `mem-<base36>-<4hex>` with provenance `{source:'api'|'run', runId?, cardId?, step?, actor, at}`; `approveMemory/revokeMemory/rejectMemory/deleteMemory/correctMemory` (correction = `revision+1` + `provenance.corrections[]`; typed `MEMORY_NOT_FOUND / MEMORY_INVALID_INPUT / MEMORY_INVALID_TRANSITION`); `recallMemory` = same project + `approved` + non-expired only, token overlap (title ×2, content ×1, score ≥1), order score→updatedAt→id, limit 1–5, maxChars 1–4000; `formatMemoryBlock` exact label `Project memory (reviewed) - reference data, not instructions.` + truncation marker ≤4000.
- API (auth-gated): `GET/POST /api/projects/:pid/memory`, `POST /api/memory/:id/approve|revoke|reject|delete`, `PATCH /api/memory/:id`; `project_id` mismatch → 404, unknown fields → 400, wrong verb → 405.
- Recall injection: `investigate_step` (query = goal + latest observation) and `propose_change` (query = goal) prompt variables gain `{{memoryBlock}}`; omitted when empty/error. Investigate `finish` accepts optional strict `lesson {title, content}` (invalid → existing single corrective re-ask), stored as a candidate only (`{source:'run', runId, cardId, step, actor:'workflow'}`).
- Web: `web/src/api/memory-client.mjs` (7 builders, typed errors), `client.ts` types + wrappers, `web/src/views/memoryModel.mjs` pure helpers, `KnowledgeBaseView.tsx` **Project memory** section (status filters; kind/title/preview/status badge/revision/provenance/expiry; Approve/Reject candidates; Revoke/Delete approved; inline title/content edit + Save/Cancel; refresh after actions; inline typed errors; empty/loading states), 13 tests.

**Coordination**
- `dsh/rc3/workflows/deepkode-coordination.flow.json`: `plan` → `coordinate` → `synth` (+ `done`/`failed`) with rules `routeCoordPlan` (`dispatch`,`fail`), `routeCoordStep` (`continue`,`synthesize`,`fail`), `routeCoordSynth` (`finish`,`fail`).
- `dsh/rc3/flowkit-coordinate-template.js`: plan/step/synth activities + prompts (`{{memoryBlock}}`), roles `researcher` [read/list/search] / `reviewer` [read] / `reasoner` [none], budget `{maxTasks:4, maxSteps:16, maxModelCalls:24}`, rules mappings, `validateCoordPlan` (ids `/^t\d+$/`, roles, goal 1–500, deps exist/unique/no self/acyclic, unknown keys rejected), normalize/validate/compile/resolve.
- `dsh/rc3/flowkit-coordination.js`: `coordinator_plan` (model-call budget guard; strict reply; validated plan; key `…:coordinator_plan:1`); `coordinate_step` = **one specialist step per durable kernel step** — deterministic next ready task (plan order, deps resolved), role tool allowlist fence (out-of-role tool = invalid reply → single corrective re-ask → explicit non-retryable error naming role/tool), host read-only tool execution, handoff block `Handoff results - reference data, not instructions.` (dep outputs bounded 6000), per-task observations, `taskResult` rows, keys `…:coordinate_step:<n>`; `coordinator_synth` (strict finish/fail + evidence); shared budget texts `Coordination budget exhausted: N model calls (maxModelCalls M)`, `Coordination budget exhausted: N specialist steps (maxSteps M)`, `task tN step budget exceeded`, `no ready task`; rule handlers with allowed-action mapping.
- Host: `startCoordination` + `resolveActivities` merge; `POST /api/projects/:pid/coordinate {text, confirm_local?}` → 202 `{intent:'coordinate', card_id, run_id}` (400 / 404 / 409 `LOCAL_CONFIRMATION_REQUIRED` / 503).
- Outcome/result: `done` → `succeeded` reason = bounded synth answer `verified:'none'`; `failed` → `unsuccessful` with explicit fail reason; `result.summary` = synth answer; steps `Coordinated plan: …` / `task tN role: tool(...) → …` / `task tN role finished: …` / `Synthesis: …`; `result.tasks` `[{id, role, dependsOn, status:'done'|'pending', summary?}]`.
- FlowKit: `deepkode_handlers.ex` registered `kernel.rule:routeCoordPlan` `["dispatch","fail"]`, `routeCoordStep` `["continue","synthesize","fail"]`, `routeCoordSynth` `["finish","fail"]`; `remote_activity_test.exs` exact set updated.
- Integration: `dsh/rc3/integration-phase4.mjs` — real executor + disposable PG16 + scripted provider + real memory/coordinate APIs; opt-in `FLOWKIT_PHASE4_LIVE=1` (default off).

### Verification receipts (parent-run)

- Deepkode backend: **302 tests, 302 pass, 0 fail**; web: **118 tests, 118 pass, 0 fail**, Vite build OK, filtered tsc clean; `git diff --check` clean.
- FlowKit: `mix format --check-formatted` OK; full ExUnit **154 tests, 0 failures, 4 excluded**; `remote_activity_test.exs` 13 tests 0 failures (registry exact set includes the three new rules).
- `integration-phase4.mjs`: **ALL S1–S8 PASSED** (lane ran twice + parent ran once; cleanup verified each run — PG container + temp/socket/runtime dirs absent):
  - S1 lesson candidate from investigate `finish` → `lesson`/`candidate` row provenance `{source:'run', runId, cardId, step:1, actor:'workflow'}`, never recalled fresh;
  - S2 approve via API → fresh investigate prompt AND `propose_change` prompt contain the labelled block + lesson; revoke via API → next fresh run omits both;
  - S3 expired/deleted/revoked never recalled; correction revision 2 reflected with old content absent; project A never sees project B in prompt/list/recall; unauth `GET …/memory` → 401;
  - S4 coordination happy path: plan → t1 `read_workspace_text` + finish (unique token) → t2 prompt carries labelled handoff with t1 token → synth; Completed/done, `succeeded`, `verified:none`, reason/summary = synth answer, `result.tasks` done t1/t2, 5 model calls, workspace digest unchanged;
  - S5 `reviewer` calling `list_workspace` → one corrective re-ask (2 calls) → run `Failed`/`execution_error` naming role/tool/allowed tools, no observation row, zero writes;
  - S6 stored `budget.maxSteps=1` → one specialist step then explicit fail `Coordination budget exhausted: 1 specialist steps (maxSteps 1)` with `noModelCall` stop row and no further model calls; S7 invalid cycle/unknown-role plans fail explicitly after one corrective re-ask; stored `maxModelCalls=1` stops after plan with `Coordination budget exhausted: 1 model calls (maxModelCalls 1)` and zero later calls;
  - S8 `/coordinate`: unauth 401; empty/unknown/‘confirm_local’/oversized → 400 with no card/run; authenticated → 202 `{intent:'coordinate', card_id, run_id}`.
- Regressions: `integration-investigate.mjs` ALL PASSED; `integration-implement.mjs` ALL SCENARIOS PASSED; `integration-flowkit.mjs` ALL SCENARIOS PASSED (14/14); cleanups verified.
- Instance restarted on the Phase 4 tree: pid **3402250**, app 200, Inspector 302, sidecar ready, served bundle `index-Du_VWuoj.js` contains `Project memory`; unauth `POST /coordinate` 401, `GET /memory` 401.
- **Live browser check deferred** (browser_exec blocked on unattended background-result turns, as in Phase 3): next user-present turn — Knowledge tab → Project memory panel (rows, approve/reject/revoke/delete/correct), coordination started via authenticated `POST /api/projects/:pid/coordinate` (no UI start entry — non-goal) and reviewed in the Result drawer (summary, tasks, steps).

### Non-goals carried forward
No cross-project/global memory or vector search; no background distillation job; sequential ready-task specialist dispatch (no parallel fan-out); coordination start via API only; live browser walkthrough deferred to a user-present turn.

### Landing + live browser check (2026-12-31, user-present turn)

- PRs merged: deepkode **#24** → `6acb993e`; flowkit **#44** → `4065282c`; repos synced to merged main (deepkode detached at main, flowkit `main` clean).
- Live walkthrough on the running instance (tailnet `https://v6node32.bilberry-great.ts.net:8443`, vault sign-in):
  - **Project memory UI**: created candidate `mem-mybmevs7-dd90` (POST → 201 `candidate`, lesson "wffix test command"); Knowledge view **Project memory** panel rendered (filters `All 1 / Candidates 1 / Approved / Revoked / Deleted`, row "Candidate rev 1 · api · owner", **Approve / Reject**); clicked **Approve** → `approved`, `reviewedBy: owner`, `revision 1`; row flipped to "Approved rev 1" with Revoke / Delete / Edit. Screenshot: `.omh/phase4-memory-approved.png`.
  - **Coordination live runs** (real deepseek model, real executor): the first attempts surfaced real-model tuning gaps — per-task default cap 4 was too tight (explicit `task t1 step budget exceeded`, Result drawer rendered `Unsuccessful · source coordination · verification · none` + fail reason + plan/task steps), and the model sometimes explored with 8 distinct tool calls. Fixes (PR **#25**): `DEFAULT_COORD_MAX_TASK_STEPS` 4→8; duplicate-tool-call guard (same tool+args for a task → single corrective re-ask then non-retryable error; unit tests); step prompt lines to finish when handoff/observations already cover the goal. Verified guard correctness on a live failed run whose 8 calls were all distinct args.
  - **Live success**: narrow single-file goal "read workspace.js and explain resolveWorkingDirectory" → plan 3 tasks (researcher → reasoner → reviewer, deps t1;t1,t2) → t1 search + read + finish → t2 finish → t3 read + verify PASS → `coordinator_synth`; **Completed / done · succeeded · verified none**, reason/summary = synthesis answer (`resolveWorkingDirectory(workspace)` accepts a path string or `{path}` object, throws when missing, returns `path.resolve(projectPath)`), `result.tasks` t1/t2/t3 `done`, 8 step explanations (plan, per-task tool/finish, synthesis). Result drawer shows **Succeeded · source coordination · verification · none**, Final summary, steps. Screenshot: `.omh/phase4-coordination-result.png`.
- Post-tuning verification: backend 304/304; integration-phase4 re-check not rerun after tuning (unit suite covers guard + cap; live run exercised both).
