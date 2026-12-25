-- Read-only FlowKit Inspector read model installed by scripts/run-flowkit-app.sh
-- against the Deepkode FlowKit database (flowkit_schema variable). Run as the
-- schema owner (postgres). Creates NO objects inside the FlowKit schema; the
-- reader role only gets SELECT on this schema's views, never on the consumer's
-- base tables.
BEGIN;

CREATE SCHEMA IF NOT EXISTS inspector_gate;

CREATE OR REPLACE VIEW inspector_gate.runs AS
SELECT namespace, run_id, status, revision, updated_at, snapshot
FROM :"flowkit_schema".runs;

CREATE OR REPLACE VIEW inspector_gate.tasks AS
SELECT namespace, run_id, occurrence_id, attempt, queue, handler, available_at, lease_expires_at
FROM :"flowkit_schema".tasks;

CREATE OR REPLACE VIEW inspector_gate.branch_plans AS
SELECT namespace, run_id, entry_epoch, step, phase, join_key, revision, created_at
FROM :"flowkit_schema".branch_plans;

CREATE OR REPLACE VIEW inspector_gate.branch_tasks AS
SELECT namespace, run_id, entry_epoch, step, phase, revision, branch_id, task_id, position, queue
FROM :"flowkit_schema".branch_tasks;

CREATE OR REPLACE VIEW inspector_gate.branch_joins AS
SELECT namespace, run_id, entry_epoch, step, phase, join_key, plan_revision, revision, created_at
FROM :"flowkit_schema".branch_joins;

CREATE OR REPLACE VIEW inspector_gate.operations AS
SELECT namespace, run_id FROM :"flowkit_schema".operations;

CREATE OR REPLACE VIEW inspector_gate.run_definitions AS
SELECT namespace, run_id,
  COALESCE(snapshot #>> '{pin,workflowId}', snapshot #>> '{pin,workflow_id}') AS workflow_id,
  COALESCE(snapshot #>> '{pin,definitionId}', snapshot #>> '{pin,definition_id}') AS definition_id,
  snapshot #>> '{pin,version}'         AS version,
  snapshot #>> '{pin,definition_hash}' AS definition_hash,
  snapshot ->> 'stage'                 AS stage,
  snapshot #>> '{projections,kernelState,entryEpoch}' AS entry_epoch,
  snapshot #> '{kernel_definition}'    AS kernel_definition,
  snapshot #> '{pin,snapshot}'         AS durable_snapshot,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('seq', e->'sequence', 'stage', e->'nextState'->>'stage') ORDER BY (e->>'sequence')::bigint)
    FROM jsonb_array_elements(COALESCE(snapshot #> '{projections,kernelState,events}', '[]'::jsonb)) e
    WHERE e->>'t' = 'transition'), '[]'::jsonb) AS stage_visits
FROM inspector_gate.runs;

CREATE OR REPLACE VIEW inspector_gate.run_overview AS
SELECT namespace, run_id, status, revision, updated_at,
  snapshot ->> 'stage' AS stage,
  snapshot -> 'wait' ->> 'event_type' AS wait_event_type,
  CASE WHEN snapshot -> 'wait' ->> 'deadline' ~ '^[0-9]{1,18}$' THEN (snapshot -> 'wait' ->> 'deadline')::bigint END AS wait_deadline,
  snapshot -> 'timer' ->> 'occurrence_id' AS timer_occurrence,
  CASE WHEN snapshot -> 'timer' ->> 'deadline' ~ '^[0-9]{1,18}$' THEN (snapshot -> 'timer' ->> 'deadline')::bigint END AS timer_deadline
FROM inspector_gate.runs;

CREATE OR REPLACE VIEW inspector_gate.run_trace AS
SELECT namespace, run_id,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('seq', h->>'sequence', 'at', h->>'at', 'kind', h->>'kind'))
    FROM jsonb_array_elements(COALESCE(snapshot->'history', '[]'::jsonb)) h
    WHERE h->>'sequence' ~ '^[0-9]{1,18}$'), '[]'::jsonb) AS history,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('seq', e->>'sequence', 'action', e->'transition'->>'action',
      'from', e->'transition'->>'fromStage', 'to', e->'transition'->>'nextStage', 'status', e->'transition'->>'status'))
    FROM jsonb_array_elements(COALESCE(snapshot #> '{projections,kernelState,events}', '[]'::jsonb)) e
    WHERE e->>'t' = 'transition'), '[]'::jsonb) AS kernel_events
FROM inspector_gate.runs;

CREATE OR REPLACE VIEW inspector_gate.run_diagnostics AS
SELECT r.namespace, r.run_id,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('occurrence_id', t.occurrence_id, 'attempt', t.attempt,
      'queue', t.queue, 'handler', t.handler, 'available_at', t.available_at,
      'lease_expires_at', t.lease_expires_at) ORDER BY t.occurrence_id, t.attempt)
    FROM inspector_gate.tasks t WHERE t.namespace = r.namespace AND t.run_id = r.run_id), '[]'::jsonb) AS tasks,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('entry_epoch', p.entry_epoch, 'step', p.step, 'phase', p.phase,
      'join_key', p.join_key, 'revision', p.revision, 'created_at', p.created_at) ORDER BY p.created_at, p.entry_epoch, p.step)
    FROM inspector_gate.branch_plans p WHERE p.namespace = r.namespace AND p.run_id = r.run_id), '[]'::jsonb) AS plans,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('entry_epoch', b.entry_epoch, 'step', b.step, 'phase', b.phase,
      'revision', b.revision, 'branch_id', b.branch_id, 'task_id', b.task_id, 'position', b.position, 'queue', b.queue)
      ORDER BY b.entry_epoch, b.step, b.revision, b.position)
    FROM inspector_gate.branch_tasks b WHERE b.namespace = r.namespace AND b.run_id = r.run_id), '[]'::jsonb) AS branches,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('entry_epoch', j.entry_epoch, 'step', j.step, 'phase', j.phase,
      'join_key', j.join_key, 'plan_revision', j.plan_revision, 'revision', j.revision, 'created_at', j.created_at)
      ORDER BY j.created_at, j.entry_epoch, j.step)
    FROM inspector_gate.branch_joins j WHERE j.namespace = r.namespace AND j.run_id = r.run_id), '[]'::jsonb) AS joins,
  (SELECT count(*) FROM inspector_gate.operations o WHERE o.namespace = r.namespace AND o.run_id = r.run_id) AS operations_count
FROM inspector_gate.runs r;

CREATE OR REPLACE VIEW inspector_gate.run_watch AS
SELECT r.namespace, r.run_id, r.revision, r.status,
  md5(COALESCE((SELECT string_agg(t.occurrence_id || ':' || t.attempt || ':' || COALESCE(t.available_at::text,'') || ':' || COALESCE(t.lease_expires_at::text,''), '|' ORDER BY t.occurrence_id, t.attempt)
    FROM inspector_gate.tasks t WHERE t.namespace = r.namespace AND t.run_id = r.run_id), '')) AS lease_signature
FROM inspector_gate.runs r;

-- Least privilege: no PUBLIC access anywhere in the read-model schema.
REVOKE ALL ON SCHEMA inspector_gate FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA inspector_gate FROM PUBLIC;

\getenv reader_pwd INSPECTOR_READER_PASSWORD
SELECT format('CREATE ROLE inspector_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', :'reader_pwd')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inspector_reader') \gexec
ALTER ROLE inspector_reader PASSWORD :'reader_pwd';

GRANT USAGE ON SCHEMA inspector_gate TO inspector_reader;
GRANT SELECT (namespace, run_id, status, revision, updated_at) ON inspector_gate.runs TO inspector_reader;
GRANT SELECT ON inspector_gate.run_definitions TO inspector_reader;
GRANT SELECT ON inspector_gate.run_overview TO inspector_reader;
GRANT SELECT ON inspector_gate.run_trace TO inspector_reader;
GRANT SELECT ON inspector_gate.run_diagnostics TO inspector_reader;
GRANT SELECT ON inspector_gate.run_watch TO inspector_reader;

COMMIT;
