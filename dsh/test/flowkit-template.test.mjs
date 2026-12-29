// Complete authored workflow template tests: default validation, prompt
// rendering, activity/rule execution from a pinned run snapshot, and per-run
// pinning across later template edits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Storage } from '../deepkode-storage.js';
import { createFlowkitService } from '../rc3/deepkode-flowkit.js';
import {
  FLOWKIT_DEFINITION,
  FLOWKIT_DEFINITION_JSON,
  compileWorkflowDefinition,
  validateWorkflowDefinition,
} from '../rc3/flowkit-definition.js';
import {
  DEFAULT_WORKFLOW_ACTIVITIES,
  DEFAULT_WORKFLOW_RULES,
  normalizeWorkflowTemplate,
  renderWorkflowPrompt,
} from '../rc3/flowkit-template.js';
import { createFlowkitActivities } from '../rc3/flowkit-activities.js';

const INVALID = (fn, message) => {
  try {
    fn();
  } catch (error) {
    assert.equal(error.code, 'WORKFLOW_DEFINITION_INVALID');
    if (message) assert.match(error.message, message);
    return true;
  }
  assert.fail('expected WORKFLOW_DEFINITION_INVALID');
};

function templateWith(mutator) {
  const def = JSON.parse(JSON.stringify(FLOWKIT_DEFINITION));
  mutator(def);
  return def;
}

// ---------- definition/template shape ----------

test('portable wire definition strips host activities/rules and keeps default JSON identical', () => {
  assert.equal(compileWorkflowDefinition(FLOWKIT_DEFINITION).activities, undefined);
  assert.equal(compileWorkflowDefinition(FLOWKIT_DEFINITION).rules, undefined);
  assert.equal(JSON.stringify(compileWorkflowDefinition(FLOWKIT_DEFINITION)), JSON.stringify(JSON.parse(FLOWKIT_DEFINITION_JSON)));
  // Portable-only legacy templates inherit defaults when resolved for execution.
  const normalized = normalizeWorkflowTemplate(JSON.parse(FLOWKIT_DEFINITION_JSON));
  assert.equal(normalized.activities.triage.prompt, DEFAULT_WORKFLOW_ACTIVITIES.triage.prompt);
  assert.equal(normalized.rules.routeTriage.source, DEFAULT_WORKFLOW_RULES.routeTriage.source);
});

test('validateWorkflowDefinition accepts the complete default and rejects malformed host config', () => {
  assert.equal(validateWorkflowDefinition(JSON.parse(JSON.stringify(FLOWKIT_DEFINITION))).id, 'deepkode-engineering');
  assert.equal(validateWorkflowDefinition(JSON.parse(FLOWKIT_DEFINITION_JSON)).id, 'deepkode-engineering');

  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.extra = {}; })), /unknown activity/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.triage.prompt = ''; })), /non-empty prompt/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.triage.prompt = 'hi {{token}}'; })), /unknown prompt variable/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.triage.tools = 'shell'; })), /unknown field 'tools'/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.assess_code.maxRounds = 0; })), /maxRounds/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.engineering.plan.maxTasks = 33; })), /maxTasks/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.engineering.plan.agents = ['coder', 'coder']; })), /duplicate task type/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.engineering.plan.agents.push('reviewer'); })), /missing a prompt for task type 'reviewer'/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.engineering.branchTask.prompts = null; })), /prompts must be a plain object/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.engineering.branchTask.prompt = 'legacy'; })), /unknown field 'prompt'/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.rules.routeTriage.type = 'code'; })), /type must be 'route'/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.rules.routeTriage.source = 'nope'; })), /dotted fact path/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.rules.routeTriage.mapping.proceed = 'limbo'; })), /unknown action 'limbo'/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.rules.allTasksCompleted.success = 'limbo'; })), /unknown action 'limbo'/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities = []; })), /activities must be a plain object/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.engineering.plan.agents = 'coder'; })), /plan.agents/);
});

test('validateWorkflowDefinition accepts string and {provider, model} overrides and rejects other model shapes', () => {
  const withModel = (model) => templateWith((d) => { d.activities.triage.model = model; });
  assert.equal(validateWorkflowDefinition(withModel('reviewer-model')).id, 'deepkode-engineering');
  assert.equal(validateWorkflowDefinition(withModel({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })).id, 'deepkode-engineering');
  assert.equal(validateWorkflowDefinition(withModel('x'.repeat(200))).id, 'deepkode-engineering');
  INVALID(() => validateWorkflowDefinition(withModel('x'.repeat(201))), /exceeds 200 characters/);
  INVALID(() => validateWorkflowDefinition(withModel(5)), /model must be a string or \{ provider, model \}/);
  INVALID(() => validateWorkflowDefinition(withModel(null)), /model must be a string or \{ provider, model \}/);
  INVALID(() => validateWorkflowDefinition(withModel([])), /model must be a string or \{ provider, model \}/);
  INVALID(() => validateWorkflowDefinition(withModel({ provider: 'deepseek-official' })), /model\.model/);
  INVALID(() => validateWorkflowDefinition(withModel({ provider: '', model: 'm' })), /model\.provider must be non-empty/);
  INVALID(() => validateWorkflowDefinition(withModel({ provider: 'p', model: '' })), /model\.model must be non-empty/);
  INVALID(() => validateWorkflowDefinition(withModel({ provider: 'p', model: 'm', extra: true })), /unknown field 'extra'/);
  INVALID(() => validateWorkflowDefinition(templateWith((d) => { d.activities.engineering.branchTask.model = 7; })), /branchTask\.model/);
});

test('normalizeWorkflowTemplate drops legacy empty model strings and preserves real overrides', () => {
  const normalized = normalizeWorkflowTemplate(templateWith((d) => {
    d.activities.triage.model = '';
    d.activities.assess_code.model = { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
    d.activities.engineering.plan.model = 'planner-model';
  }));
  assert.equal(Object.hasOwn(normalized.activities.triage, 'model'), false);
  assert.equal(Object.hasOwn(normalized.activities.engineering.branchTask, 'model'), false);
  assert.equal(Object.hasOwn(normalized.activities.engineering.synthesize, 'model'), false);
  assert.equal(Object.hasOwn(normalized.activities.engineering.plan, 'model'), true);
  assert.deepEqual(normalized.activities.assess_code.model, { provider: 'deepseek-official', model: 'deepseek-v4-flash' });
  assert.equal(normalized.activities.engineering.plan.model, 'planner-model');
  assert.equal(Object.hasOwn(normalizeWorkflowTemplate({}).activities.triage, 'model'), false);
});

test('route mapping must resolve at the stage where the rule is referenced', () => {
  assert.equal(validateWorkflowDefinition(templateWith((d) => {
    d.rules.routeTriage.mapping = { go: 'reject', stop: 'proceed' };
  })).id, 'deepkode-engineering');

  // 'revise' is an action on assess, not a legal action at triage.
  INVALID(() => validateWorkflowDefinition(templateWith((d) => {
    d.rules.routeTriage.mapping.proceed = 'revise';
  })), /not legal at stage 'triage'/);

  // 'reject' is an action on triage, not a legal action at assess.
  INVALID(() => validateWorkflowDefinition(templateWith((d) => {
    d.rules.routeAssess.mapping.block = 'reject';
  })), /not legal at stage 'assess'/);
});

test('route mapping referenced on a final stage is rejected; unreferenced rules keep the name check', () => {
  INVALID(() => validateWorkflowDefinition(templateWith((d) => {
    d.stages.finish = { final: true, entry: [{ kind: 'rule', ref: 'routeTriage' }] };
  })), /not legal at stage 'finish'/);

  const unreferenced = templateWith((d) => {
    d.stages.triage.entry = [{ kind: 'system', ref: 'triage' }];
    d.rules.routeTriage.mapping.proceed = 'revise';
  });
  assert.equal(validateWorkflowDefinition(unreferenced).id, 'deepkode-engineering');
  INVALID(() => validateWorkflowDefinition(templateWith((d) => {
    d.stages.triage.entry = [{ kind: 'system', ref: 'triage' }];
    d.rules.routeTriage.mapping.proceed = 'limbo';
  })), /unknown action 'limbo'/);
});

test('renderWorkflowPrompt substitutes declared variables and drops empty optional lines', () => {
  const template = [
    'Task: {{task.id}} ({{task.agent}})',
    'Prior: {{assess.priorLine}}',
    'Goal: {{task.goal}}',
    '{{toolPolicy}}',
  ].join('\n');
  assert.equal(
    renderWorkflowPrompt(template, { 'task.id': 't1', 'task.agent': 'coder', 'task.goal': 'fix', 'assess.priorLine': '', toolPolicy: 'No tools.' }),
    'Task: t1 (coder)\nGoal: fix\nNo tools.',
  );
  assert.equal(renderWorkflowPrompt('Unknown keeps {{unknown}}', {}), '');
});

// ---------- pinned runtime resolution ----------

function activityHarness({ template, reply, runId = 'run-1', modelSelection } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-template-run-'));
  const storage = new Storage(join(dir, 'test.db'));
  const project = { id: 'p-1', name: 'P1', path: '/ws/p1' };
  storage.createWorkflowRun({
    run_id: runId, namespace: 'deepkode', card_id: 'c-1', project_id: 'p-1',
    status: 'Running', stage: 'triage', run_json: '{}',
    context_json: JSON.stringify(template ? { workflowTemplate: template } : {}),
  });
  const calls = [];
  const tasks = {
    calls,
    async runWorkflowAgent(request) {
      calls.push(request);
      const next = typeof reply === 'function' ? await reply(request, calls.length) : reply;
      return {
        sid: `task-${calls.length}`,
        text: typeof next === 'string' ? next : JSON.stringify(next),
        json: typeof next === 'string' ? null : next,
        changes: [],
      };
    },
  };
  const activities = createFlowkitActivities({
    ctx: {}, storage, tasks, board: { projection: { projects: { 'p-1': project } } },
    getProject: () => project,
  });
  const context = (extra = {}) => ({
    namespace: 'deepkode', runId,
    subject: {
      projectId: 'p-1', cardId: 'c-1', workspace: '/ws/p1',
      title: 'Fix login bug', description: 'Customers cannot sign in', handlerRegistryVersion: 'deepkode-v1',
      ...(modelSelection ? { modelSelection } : {}),
    },
    ...extra,
  });
  return {
    calls, activities, context,
    cleanup: () => { storage.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('pinned template drives triage prompt, task type, model, and limits', async () => {
  const template = templateWith((d) => {
    d.activities.triage = {
      ...d.activities.triage,
      label: 'Custom triage',
      taskType: 'triage_custom',
      prompt: 'CUSTOM TRIAGE {{card.title}}\n{{card.description}}\n{{toolPolicy}}',
      model: 'reviewer-model',
      maxTurns: 2,
      timeoutMs: 5000,
    };
  });
  const h = activityHarness({
    template,
    reply: { route: 'proceed', summary: 'ok' },
    modelSelection: { provider: 'configured-provider', model: 'configured-model' },
  });
  try {
    const result = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'triage' } });
    assert.equal(result.ok, true);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].prompt, 'CUSTOM TRIAGE Fix login bug\nCustomers cannot sign in\nDo not call tools. Respond with a single JSON object and nothing else.');
    assert.deepEqual(h.calls[0].modelSelection, { provider: 'configured-provider', model: 'reviewer-model' });
    assert.equal(h.calls[0].maxTurns, 2);
    assert.equal(h.calls[0].timeoutMs, 5000);
    assert.equal(h.calls[0].textOnly, true);
    assert.equal(h.calls[0].purpose, 'triage');
  } finally {
    h.cleanup();
  }
});

test('pinned template assess rounds come from activities.assess_code.maxRounds and drive bounds', async () => {
  const template = templateWith((d) => {
    d.activities.assess_code.maxRounds = 1;
    d.activities.assess_code.prompt = 'ASSESS CUSTOM\nTriage: {{facts.triage.summary}}\nRound {{assess.round}}/{{assess.maxRounds}}\n{{toolPolicy}}';
  });
  const h = activityHarness({
    template,
    reply: { verdict: 'revise', findings: ['missing acceptance criteria'] },
  });
  try {
    const result = await h.activities['kernel.system_step']({
      context: h.context({ facts: { triage: { summary: 'feasible' } } }),
      input: { ref: 'assess_code', entry_epoch: 0 },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.output, { assess: { verdict: 'block', round: 1, findings: ['missing acceptance criteria'] } });
    assert.match(h.calls[0].prompt, /ASSESS CUSTOM/);
    assert.match(h.calls[0].prompt, /Triage: feasible/);
    assert.match(h.calls[0].prompt, /Round 1\/1/);
  } finally {
    h.cleanup();
  }
});

test('custom task type is planned and gets its own branch prompt; maxTasks and plan prompt variables apply', async () => {
  const template = templateWith((d) => {
    d.activities.engineering.plan.agents = ['coder', 'reviewer'];
    d.activities.engineering.plan.maxTasks = 3;
    d.activities.engineering.plan.prompt = 'PLAN CUSTOM max={{plan.maxTasks}} agents={{plan.agents}}\n{{toolPolicy}}';
    d.activities.engineering.branchTask.prompts = {
      coder: 'CODER CUSTOM {{task.id}} {{task.goal}}\n{{toolPolicy}}',
      reviewer: 'REVIEWER CUSTOM {{task.id}} {{task.goal}}\n{{toolPolicy}}',
    };
  });
  const h = activityHarness({
    template,
    reply: (request) => {
      if (request.purpose === 'plan') return { tasks: [{ id: 't1', agent: 'reviewer', input: { goal: 'review patch' } }] };
      return { summary: 'reviewed', evidence: ['tests pass'] };
    },
  });
  try {
    const planned = await h.activities['kernel.plan']({ context: h.context(), input: {} });
    assert.equal(planned.ok, true);
    assert.deepEqual(planned.output.tasks, [{ id: 't1', agent: 'reviewer', input: { goal: 'review patch' } }]);
    assert.match(h.calls[0].prompt, /PLAN CUSTOM max=3 agents="coder" or "reviewer"/);
    const branch = await h.activities['kernel.branch_task']({
      context: h.context(),
      input: { taskId: 't1', agent: 'reviewer', input: { goal: 'review patch' } },
    });
    assert.equal(branch.ok, true);
    assert.equal(h.calls[1].prompt, 'REVIEWER CUSTOM t1 review patch\nYou may use the workspace tools to inspect and edit files inside the workspace; keep changes inside it.');
    assert.equal(h.calls[1].textOnly, false);
  } finally {
    h.cleanup();
  }
});

test('declarative rules from the pinned template drive route and completion actions', async () => {
  const template = templateWith((d) => {
    d.rules.routeTriage = { type: 'route', source: 'custom.route', mapping: { go: 'reject', stop: 'proceed' } };
    d.rules.allTasksCompleted = { type: 'all_tasks_completed', success: 'fail', failure: 'complete' };
  });
  const h = activityHarness({ template, reply: { route: 'proceed', summary: 'ok' } });
  try {
    const routed = await h.activities['kernel.rule']({
      context: h.context({ facts: { custom: { route: 'go' } } }),
      input: { rule: 'routeTriage' },
    });
    assert.deepEqual(routed.output, { action: 'reject' });
    const missing = await h.activities['kernel.rule']({
      context: h.context({ facts: { custom: { route: 'unmapped' } } }),
      input: { rule: 'routeTriage' },
    });
    assert.deepEqual(missing.output, { action: null });
    const completed = await h.activities['kernel.rule']({
      context: h.context({ tasks: [{ status: 'completed' }] }),
      input: { rule: 'allTasksCompleted' },
    });
    assert.deepEqual(completed.output, { action: 'fail' });
    const empty = await h.activities['kernel.rule']({
      context: h.context({ tasks: [] }),
      input: { rule: 'allTasksCompleted' },
    });
    assert.deepEqual(empty.output, { action: 'complete' });
  } finally {
    h.cleanup();
  }
});

test('a historical row without a pinned template uses defaults', async () => {
  const h = activityHarness({ template: null, reply: { route: 'proceed', summary: 'ok' } });
  try {
    const result = await h.activities['kernel.system_step']({ context: h.context(), input: { ref: 'triage' } });
    assert.equal(result.ok, true);
    assert.match(h.calls[0].prompt, /^You are one step of a Deepkode engineering workflow run\./);
    assert.match(h.calls[0].prompt, /TASK TYPE: triage/);
    assert.match(h.calls[0].prompt, /Do not call tools\./);
  } finally {
    h.cleanup();
  }
});

// ---------- service pinning ----------

function fakeClient(requests) {
  return {
    requests,
    async startKernel(request) { requests.push(request); return { run: { status: 'Running', stage: 'triage' } }; },
    async status() { return { run: { status: 'Completed', stage: 'done' } }; },
    async work() { return { run: { status: 'Completed', stage: 'done' }, worked: false }; },
    async tick() { return { run: { status: 'Completed', stage: 'done' } }; },
    async cancel() { return { run: { status: 'Cancelled' } }; },
    close() {},
  };
}

test('startWorkflow compiles portable JSON and pins the complete template per run across later edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flowkit-template-pin-'));
  const storage = new Storage(join(dir, 'test.db'));
  const project = { id: 'p-1', name: 'P1', path: join(tmpdir(), 'fk-project'), cards: {}, chats: {} };
  storage.upsertProject('p-1', 'P1', project.path, '{}');
  const board = {
    projection: { projects: { 'p-1': project } },
    ensureCard(pid, card) { board.projection.projects[pid].cards[card.id] = card; },
  };
  const requests = [];
  const service = createFlowkitService({
    board, storage, tasks: {},
    config: {
      socket: '/test-flowkit.sock', activityToken: 'callback-token',
      activitySocket: join(dir, 'activity.sock'), namespace: 'deepkode',
    },
    clientFactory: () => fakeClient(requests),
    activities: () => ({
      'kernel.system_step': async () => ({ ok: true, output: {} }),
      'kernel.plan': async () => ({ ok: true, output: { tasks: [] } }),
      'kernel.branch_task': async () => ({ ok: true, output: {} }),
      'kernel.synthesize': async () => ({ ok: true, output: {} }),
      'kernel.rule': async () => ({ ok: true, output: { action: null } }),
    }),
    createBridge: () => ({ async start() {}, async stop() {}, address() { return ''; } }),
    pollDelayMs: 1,
  });
  try {
    const firstTemplate = templateWith((d) => {
      d.version = 2;
      d.activities.triage.prompt = 'FIRST PROMPT {{card.title}}\n{{toolPolicy}}';
    });
    service.saveDefinition({ definition: firstTemplate, layout: {} });
    const { runId: first } = await service.startWorkflow({ project, title: 'T1', description: 'Req 1' });
    await service.driverSettled(first);
    const firstWire = JSON.parse(requests[0].definitionJson);
    assert.equal(firstWire.activities, undefined);
    assert.equal(firstWire.rules, undefined);
    assert.equal(firstWire.version, 2);
    assert.deepEqual(firstWire.stages, firstTemplate.stages);
    const firstPin = JSON.parse(storage.getWorkflowRun(first).context_json).workflowTemplate;
    assert.equal(firstPin.activities.triage.prompt, 'FIRST PROMPT {{card.title}}\n{{toolPolicy}}');

    const secondTemplate = templateWith((d) => {
      d.version = 3;
      d.activities.triage.prompt = 'SECOND PROMPT';
    });
    service.saveDefinition({ definition: secondTemplate, layout: {} });
    // The earlier run's pinned copy did not change when the active template changed.
    assert.equal(JSON.parse(storage.getWorkflowRun(first).context_json).workflowTemplate.activities.triage.prompt, 'FIRST PROMPT {{card.title}}\n{{toolPolicy}}');

    const { runId: second } = await service.startWorkflow({ project, title: 'T2', description: 'Req 2' });
    await service.driverSettled(second);
    const secondPin = JSON.parse(storage.getWorkflowRun(second).context_json).workflowTemplate;
    assert.equal(secondPin.activities.triage.prompt, 'SECOND PROMPT');
    assert.equal(JSON.parse(requests[1].definitionJson).activities, undefined);
  } finally {
    await service.stop();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
