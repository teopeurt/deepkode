// Scripted FlowKit activity handlers (plan Task 4).
//
// `createScriptedActivities({ scenario })` returns the handler map served by
// the activity callback bridge for deterministic tests:
//
//   kernel.system_step  (ref: triage | assess_code)
//   kernel.plan
//   kernel.branch_task
//   kernel.synthesize
//   kernel.rule         (routeTriage | routeAssess | allTasksCompleted)
//
// Handler shapes follow spec §4 facts/actions; each handler returns the
// bridge envelope `{ ok: true, output }` / `{ ok: false, error, retryable }`.
// Task 6 later extends this module with `createFlowkitActivities` for real
// DSH-backed handlers.

const ALLOWED_TASK_AGENTS = new Set(['coder', 'tester'])
const MAX_PLAN_TASKS = 8

function taskList(raw) {
  if (Array.isArray(raw)) return raw
  if (raw !== null && typeof raw === 'object') return Object.values(raw)
  return []
}

export function createScriptedActivities({ scenario = {} } = {}) {
  const assessQueue = Array.isArray(scenario?.assess) ? [...scenario.assess] : []

  return {
    'kernel.system_step': async ({ input }) => {
      const ref = input?.ref
      if (ref === 'triage') {
        return {
          ok: true,
          output: { triage: { route: scenario?.triage ?? 'proceed', summary: 'scripted triage' } },
        }
      }
      if (ref === 'assess_code') {
        const verdict = assessQueue.shift() ?? 'proceed'
        const round = Number(input?.entry_epoch ?? 0) + 1
        return { ok: true, output: { assess: { verdict, round, findings: 'scripted' } } }
      }
      return { ok: false, error: `unsupported system step ref: ${String(ref)}`, retryable: false }
    },

    'kernel.plan': async () => {
      const tasks = (scenario?.tasks ?? []).map((task, index) => ({
        id: task?.id ?? `t${index + 1}`,
        agent: task?.agent ?? 'coder',
        input: task?.input ?? {},
      }))
      if (tasks.length === 0) {
        return { ok: false, error: 'invalid plan: no tasks', retryable: false }
      }
      if (tasks.length > MAX_PLAN_TASKS) {
        return { ok: false, error: `invalid plan: more than ${MAX_PLAN_TASKS} tasks`, retryable: false }
      }
      const seen = new Set()
      for (const task of tasks) {
        if (typeof task.id !== 'string' || task.id.length === 0) {
          return { ok: false, error: 'invalid plan: task id must be a nonempty string', retryable: false }
        }
        if (!ALLOWED_TASK_AGENTS.has(task.agent)) {
          return { ok: false, error: `invalid plan: agent ${String(task.agent)} is not allowed`, retryable: false }
        }
        if (seen.has(task.id)) {
          return { ok: false, error: `invalid plan: duplicate task id ${task.id}`, retryable: false }
        }
        seen.add(task.id)
      }
      return { ok: true, output: { tasks } }
    },

    'kernel.branch_task': async ({ input }) => {
      const taskId = input?.taskId
      return { ok: true, output: { taskId, summary: `completed ${taskId}`, evidence: [] } }
    },

    'kernel.synthesize': async ({ context }) => {
      const results = taskList(context?.tasks)
      return {
        ok: true,
        output: {
          output: {
            summary: scenario?.synthesis ?? 'synthesis complete',
            results: results.length,
          },
        },
      }
    },

    'kernel.rule': async ({ context, input }) => {
      const facts = context?.facts ?? input?.facts ?? {}
      const tasks = taskList(context?.tasks ?? input?.tasks)
      const rule = input?.rule ?? context?.rule

      let action = null
      if (rule === 'routeTriage') {
        action = facts?.triage?.route ?? null
      } else if (rule === 'routeAssess') {
        action = facts?.assess?.verdict ?? null
      } else if (rule === 'allTasksCompleted') {
        // An empty task set is not a completed plan: fail closed.
        action = tasks.length > 0 && tasks.every((task) => task?.status === 'completed')
          ? 'complete'
          : 'fail'
      }
      return { ok: true, output: { action } }
    },
  }
}
