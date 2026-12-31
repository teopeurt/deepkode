// P2-4 goal intent classification + goal route tests.
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/goal-intent.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import {
  buildGoalIntentPrompt,
  validateGoalIntent,
  classifyGoal,
  GOAL_INTENTS,
  MAX_QUESTION_LENGTH,
  MAX_GOAL_TEXT_LENGTH,
} from '../rc3/goal-intent.js';
import { apply as applyApi } from '../rc3/deepkode-api.js';

// ---------- pure prompt + validator ----------

test('GOAL_INTENTS lists the four allowed intents', () => {
  assert.deepEqual([...GOAL_INTENTS], ['investigate', 'implement', 'question', 'unclear']);
});

test('buildGoalIntentPrompt embeds the goal and the strict response contract', () => {
  const prompt = buildGoalIntentPrompt('Find where sessions are persisted');
  assert.match(prompt, /Find where sessions are persisted/);
  assert.match(prompt, /investigate/);
  assert.match(prompt, /implement/);
  assert.match(prompt, /question/);
  assert.match(prompt, /unclear/);
  assert.match(prompt, /JSON/i);
  assert.match(prompt, /500/);
});

test('buildGoalIntentPrompt rejects empty or non-string goals', () => {
  assert.throws(() => buildGoalIntentPrompt('   '), /goal/i);
  assert.throws(() => buildGoalIntentPrompt(null), /goal/i);
  assert.throws(() => buildGoalIntentPrompt('x'.repeat(MAX_GOAL_TEXT_LENGTH + 1)), /4000|at most/i);
});

test('validateGoalIntent accepts the four strict shapes and trims a question', () => {
  assert.deepEqual(validateGoalIntent({ intent: 'investigate' }), { intent: 'investigate' });
  assert.deepEqual(validateGoalIntent({ intent: 'implement' }), { intent: 'implement' });
  assert.deepEqual(
    validateGoalIntent({ intent: 'question', question: '  Which module?  ' }),
    { intent: 'question', question: 'Which module?' },
  );
  assert.deepEqual(
    validateGoalIntent({ intent: 'unclear', question: 'What should I investigate?' }),
    { intent: 'unclear', question: 'What should I investigate?' },
  );
  assert.deepEqual(
    validateGoalIntent({ intent: 'investigate', question: 'Optional context?' }),
    { intent: 'investigate', question: 'Optional context?' },
  );
});

test('validateGoalIntent rejects malformed values with typed GOAL_INTENT_FAILED', () => {
  const invalid = [
    null,
    [],
    'investigate',
    {},
    { intent: 'other' },
    { intent: 'INVESTIGATE' },
    { intent: 'question' },
    { intent: 'unclear' },
    { intent: 'question', question: '' },
    { intent: 'question', question: '   ' },
    { intent: 'question', question: 7 },
    { intent: 'question', question: 'x'.repeat(MAX_QUESTION_LENGTH + 1) },
    { intent: 'investigate', extra: true },
    { intent: 'implement', question: '' },
    { intent: 'question', question: 'ok', extra: 1 },
  ];
  for (const value of invalid) {
    assert.throws(
      () => validateGoalIntent(value),
      (error) => error.code === 'GOAL_INTENT_FAILED' && error.retryable === false,
      `expected ${JSON.stringify(value)} to be rejected`,
    );
  }
  // The boundary itself is accepted.
  assert.deepEqual(
    validateGoalIntent({ intent: 'unclear', question: 'q'.repeat(MAX_QUESTION_LENGTH) }),
    { intent: 'unclear', question: 'q'.repeat(MAX_QUESTION_LENGTH) },
  );
});

// ---------- classifyGoal via injected runWorkflowAgent ----------

test('classifyGoal makes one text-only intent call and returns the validated verdict', async () => {
  const calls = [];
  const tasksSvc = {
    async runWorkflowAgent(request) {
      calls.push(request);
      return {
        sid: 's-intent',
        text: '{"intent":"question","question":"Which service should I inspect?"}',
        json: { intent: 'question', question: 'Which service should I inspect?' },
        changes: [],
      };
    },
  };
  const result = await classifyGoal({
    tasksSvc,
    projectId: 'p-1',
    text: '  Where does the bug happen?  ',
  });
  assert.deepEqual(result, { intent: 'question', question: 'Which service should I inspect?' });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.projectId, 'p-1');
  assert.equal(call.purpose, 'intent');
  assert.equal(call.textOnly, true);
  assert.equal(call.maxTurns, 1);
  assert.equal(call.confirmLocal, true);
  assert.match(call.prompt, /Where does the bug happen\?/);
});

test('classifyGoal turns invalid model output into GOAL_INTENT_FAILED (non-retryable)', async () => {
  for (const json of [
    undefined,
    { intent: 'explode' },
    { intent: 'question' },
    { intent: 'question', question: '' },
    { intent: 'implement', extra: 'x' },
  ]) {
    const tasksSvc = {
      async runWorkflowAgent() {
        return { sid: 's-intent', text: 'not json', json, changes: [] };
      },
    };
    await assert.rejects(
      () => classifyGoal({ tasksSvc, projectId: 'p-1', text: 'Do the thing' }),
      (error) => {
        assert.equal(error.code, 'GOAL_INTENT_FAILED');
        assert.equal(error.retryable, false);
        return true;
      },
    );
  }
});

test('classifyGoal wraps runner errors as GOAL_INTENT_FAILED and requires runWorkflowAgent', async () => {
  const failing = {
    async runWorkflowAgent() {
      throw Object.assign(new Error('provider down'), { code: 'PROVIDER_DOWN' });
    },
  };
  await assert.rejects(
    () => classifyGoal({ tasksSvc: failing, projectId: 'p-1', text: 'Do the thing' }),
    (error) => {
      assert.equal(error.code, 'GOAL_INTENT_FAILED');
      assert.equal(error.retryable, false);
      assert.match(error.message, /provider down/);
      return true;
    },
  );
  await assert.rejects(
    () => classifyGoal({ tasksSvc: {}, projectId: 'p-1', text: 'Do the thing' }),
    (error) => error.code === 'GOAL_INTENT_FAILED' && error.retryable === false,
  );
});

// ---------- route handler tests ----------

function makeBoard() {
  return {
    ensureCardCalls: [],
    projection: {
      projects: {
        'p-1': { id: 'p-1', name: 'P1', path: '/tmp/p1', cards: {}, chats: {} },
      },
    },
  };
}

function makeTasks(script = {}) {
  const calls = [];
  return {
    calls,
    async runWorkflowAgent(request) {
      calls.push(request);
      if (script.error) throw script.error;
      return {
        sid: 's-intent',
        text: JSON.stringify(script.json),
        json: script.json,
        changes: [],
      };
    },
  };
}

function makeFlowkit({ available = true, result, error, implResult, implError, coordResult, coordError } = {}) {
  const calls = [];
  const implementationCalls = [];
  const coordinationCalls = [];
  return {
    calls,
    implementationCalls,
    coordinationCalls,
    available: () => available,
    async startInvestigation(args) {
      calls.push(args);
      if (error) throw error;
      return result ?? { card_id: 'c-goal', run_id: 'wf-goal' };
    },
    async startImplementation(args) {
      implementationCalls.push(args);
      if (implError) throw implError;
      return implResult ?? { card_id: 'c-change', run_id: 'wf-change' };
    },
    async startCoordination(args) {
      coordinationCalls.push(args);
      if (coordError) throw coordError;
      return coordResult ?? { card_id: 'c-coord', run_id: 'wf-coord' };
    },
  };
}

function bootApi({ board = makeBoard(), tasks, flowkit } = {}) {
  const routes = [];
  const storage = {};
  const services = {
    webServer: { register: (route) => routes.push(route) },
    deepkodeBoard: board,
    deepkodeStorage: { storage },
    deepkodeTasks: tasks,
    deepkodeFlowkit: flowkit,
  };
  applyApi({ webServer: services.webServer, get: (name) => services[name] }, {});
  return { routes, board };
}

function fakeReq(method, url, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  setImmediate(() => {
    req.emit('data', body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  return {
    statusCode: null,
    bodyText: '',
    writeHead(code) { this.statusCode = code; },
    end(text) { this.bodyText += text ?? ''; },
  };
}

async function callRoute(routes, method, url, body) {
  const route = routes.find((r) => (r.kind === 'prefix'
    ? url === r.path || url.startsWith(r.path + '/')
    : url === r.path));
  assert.ok(route, `no route registered for ${method} ${url}`);
  const res = fakeRes();
  await route.handler(fakeReq(method, url, body), res);
  return { status: res.statusCode, body: res.bodyText ? JSON.parse(res.bodyText) : null };
}

const GOAL_URL = '/api/projects/p-1/goals';

test('POST goals investigate returns 202 and starts the investigation exactly', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit({ result: { card_id: 'c-goal', run_id: 'wf-goal' } });
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, { text: '  Find where auth is checked  ' });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { intent: 'investigate', card_id: 'c-goal', run_id: 'wf-goal' });
  assert.equal(flowkit.calls.length, 1);
  assert.deepEqual(flowkit.calls[0], {
    project: {
      id: 'p-1', name: 'P1', path: '/tmp/p1', cards: {}, chats: {},
    },
    goal: 'Find where auth is checked',
    confirmLocal: false,
  });
  assert.equal(tasks.calls.length, 1);
});

test('POST goals forwards confirm_local true to startInvestigation', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit();
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, {
    text: 'Diagnose the crash',
    confirm_local: true,
  });
  assert.equal(res.status, 202);
  assert.equal(flowkit.calls.length, 1);
  assert.equal(flowkit.calls[0].confirmLocal, true);
  assert.equal(flowkit.calls[0].goal, 'Diagnose the crash');
});

test('POST goals implement returns 200 and never starts a run', async () => {
  const tasks = makeTasks({ json: { intent: 'implement' } });
  const flowkit = makeFlowkit();
  const { routes, board } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, { text: 'Add retry to the client' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { intent: 'implement' });
  assert.equal(flowkit.calls.length, 0);
  assert.equal(board.ensureCardCalls.length, 0);
});

test('POST goals question and unclear return 200 with the question and no run', async () => {
  for (const [intent, question] of [
    ['question', 'Which project do you mean?'],
    ['unclear', 'What should I investigate?'],
  ]) {
    const tasks = makeTasks({ json: { intent, question } });
    const flowkit = makeFlowkit();
    const { routes } = bootApi({ tasks, flowkit });
    const res = await callRoute(routes, 'POST', GOAL_URL, { text: 'Hmm, that thing' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { intent, question });
    assert.equal(flowkit.calls.length, 0);
  }
});

test('POST goals rejects unknown fields, malformed bodies and bounds with 400', async () => {
  const badBodies = [
    ['/api/projects/p-1/goals', '{not json'],
    [{ text: 'Find x', bogus: true }],
    [{ text: '' }],
    [{ text: '   ' }],
    [{ text: 42 }],
    [{ text: 'x'.repeat(4001) }],
    [{ text: 'Find x', confirm_local: 'yes' }],
    [[]],
    [null],
  ];
  for (const [body] of badBodies) {
    const tasks = makeTasks({ json: { intent: 'investigate' } });
    const flowkit = makeFlowkit();
    const { routes } = bootApi({ tasks, flowkit });
    const res = await callRoute(routes, 'POST', GOAL_URL, body);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(tasks.calls.length, 0);
    assert.equal(flowkit.calls.length, 0);
  }
});

test('POST goals unknown project returns 404 without calling the classifier', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit();
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', '/api/projects/missing/goals', { text: 'Find x' });
  assert.equal(res.status, 404);
  assert.equal(tasks.calls.length, 0);
  assert.equal(flowkit.calls.length, 0);
});

test('POST goals unavailable executor returns typed 503 before classification', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit({ available: false });
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, { text: 'Find x' });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'FLOWKIT_UNAVAILABLE');
  assert.equal(tasks.calls.length, 0);
  assert.equal(flowkit.calls.length, 0);
});

test('POST goals classifier invalid output returns typed 503 GOAL_INTENT_FAILED and starts nothing', async () => {
  const tasks = makeTasks({ json: { intent: 'question' } });
  const flowkit = makeFlowkit();
  const { routes, board } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, { text: 'Find x' });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'GOAL_INTENT_FAILED');
  assert.equal(flowkit.calls.length, 0);
  assert.equal(board.ensureCardCalls.length, 0);
});

test('POST goals classifier runner failure returns typed 503 GOAL_INTENT_FAILED', async () => {
  const tasks = makeTasks({ error: new Error('model route missing') });
  const flowkit = makeFlowkit();
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, { text: 'Find x' });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'GOAL_INTENT_FAILED');
  assert.equal(flowkit.calls.length, 0);
});

test('POST goals local confirmation failure from startInvestigation maps to 409', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit({
    error: Object.assign(new Error('Confirm local'), { code: 'LOCAL_CONFIRMATION_REQUIRED' }),
  });
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, { text: 'Find x' });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'LOCAL_CONFIRMATION_REQUIRED');
});

test('POST goals executor failure maps to typed 503 FLOWKIT_UNAVAILABLE', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit({ error: new Error('socket exploded') });
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', GOAL_URL, { text: 'Find x' });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'FLOWKIT_UNAVAILABLE');
});

// ---------- POST /api/projects/:pid/changes (Phase 3 P3-3) ----------

const CHANGE_URL = '/api/projects/p-1/changes';

test('POST changes implement returns 202 and starts the implementation run', async () => {
  const tasks = makeTasks({ json: { intent: 'implement' } });
  const flowkit = makeFlowkit({ implResult: { card_id: 'c-change', run_id: 'wf-change' } });
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', CHANGE_URL, { text: '  Add a retry helper  ' });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { intent: 'implement', card_id: 'c-change', run_id: 'wf-change' });
  assert.equal(flowkit.calls.length, 0);
  assert.deepEqual(flowkit.implementationCalls, [{
    project: { id: 'p-1', name: 'P1', path: '/tmp/p1', cards: {}, chats: {} },
    goal: 'Add a retry helper',
    confirmLocal: false,
  }]);
  assert.equal(tasks.calls.length, 1);
});

test('POST changes forwards confirm_local true to startImplementation', async () => {
  const tasks = makeTasks({ json: { intent: 'implement' } });
  const flowkit = makeFlowkit();
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', CHANGE_URL, { text: 'Fix the parser', confirm_local: true });
  assert.equal(res.status, 202);
  assert.equal(flowkit.implementationCalls.length, 1);
  assert.equal(flowkit.implementationCalls[0].confirmLocal, true);
  assert.equal(flowkit.implementationCalls[0].goal, 'Fix the parser');
});

test('POST changes investigate returns typed 409 GOAL_NOT_IMPLEMENTABLE and starts nothing', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit();
  const { routes, board } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', CHANGE_URL, { text: 'Find where auth is checked' });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'GOAL_NOT_IMPLEMENTABLE');
  assert.equal(flowkit.implementationCalls.length, 0);
  assert.equal(flowkit.calls.length, 0);
  assert.equal(board.ensureCardCalls.length, 0);
});

test('POST changes question and unclear return 200 with the question and start nothing', async () => {
  for (const [intent, question] of [
    ['question', 'Which file should change?'],
    ['unclear', 'What change do you want?'],
  ]) {
    const tasks = makeTasks({ json: { intent, question } });
    const flowkit = makeFlowkit();
    const { routes } = bootApi({ tasks, flowkit });
    const res = await callRoute(routes, 'POST', CHANGE_URL, { text: 'Hmm something' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { intent, question });
    assert.equal(flowkit.implementationCalls.length, 0);
  }
});

test('POST changes validates bodies and bounds with 400', async () => {
  const badBodies = [
    ['/api/projects/p-1/changes', '{not json'],
    [{ text: 'Change x', bogus: true }],
    [{ text: '' }],
    [{ text: '   ' }],
    [{ text: 42 }],
    [{ text: 'x'.repeat(4001) }],
    [{ text: 'Change x', confirm_local: 'yes' }],
    [[]],
    [null],
  ];
  for (const body of badBodies) {
    const tasks = makeTasks({ json: { intent: 'implement' } });
    const flowkit = makeFlowkit();
    const { routes } = bootApi({ tasks, flowkit });
    const res = await callRoute(routes, 'POST', CHANGE_URL, body);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(tasks.calls.length, 0);
    assert.equal(flowkit.implementationCalls.length, 0);
  }
});

test('POST changes unknown project, unavailable executor and classifier failure are typed', async () => {
  const tasks = makeTasks({ json: { intent: 'implement' } });
  const flowkit = makeFlowkit();
  const { routes } = bootApi({ tasks, flowkit });
  const notFound = await callRoute(routes, 'POST', '/api/projects/missing/changes', { text: 'Change x' });
  assert.equal(notFound.status, 404);
  assert.equal(tasks.calls.length, 0);

  const unavailable = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'implement' } }),
    flowkit: makeFlowkit({ available: false }),
  }).routes, 'POST', CHANGE_URL, { text: 'Change x' });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.code, 'FLOWKIT_UNAVAILABLE');

  const invalid = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'question' } }),
    flowkit: makeFlowkit(),
  }).routes, 'POST', CHANGE_URL, { text: 'Change x' });
  assert.equal(invalid.status, 503);
  assert.equal(invalid.body.code, 'GOAL_INTENT_FAILED');

  const runnerFail = await callRoute(bootApi({
    tasks: makeTasks({ error: new Error('model down') }),
    flowkit: makeFlowkit(),
  }).routes, 'POST', CHANGE_URL, { text: 'Change x' });
  assert.equal(runnerFail.status, 503);
  assert.equal(runnerFail.body.code, 'GOAL_INTENT_FAILED');
});

test('POST changes maps startImplementation errors to typed 409 and 503', async () => {
  const localConfirm = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'implement' } }),
    flowkit: makeFlowkit({
      implError: Object.assign(new Error('Confirm local'), { code: 'LOCAL_CONFIRMATION_REQUIRED' }),
    }),
  }).routes, 'POST', CHANGE_URL, { text: 'Change x' });
  assert.equal(localConfirm.status, 409);
  assert.equal(localConfirm.body.code, 'LOCAL_CONFIRMATION_REQUIRED');

  const executor = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'implement' } }),
    flowkit: makeFlowkit({ implError: new Error('socket exploded') }),
  }).routes, 'POST', CHANGE_URL, { text: 'Change x' });
  assert.equal(executor.status, 503);
  assert.equal(executor.body.code, 'FLOWKIT_UNAVAILABLE');
});

// ---------- POST /api/projects/:pid/coordinate (Phase 4 coordination) ----------

const COORDINATE_URL = '/api/projects/p-1/coordinate';

test('POST coordinate returns 202 and starts the coordination run without classification', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit({ coordResult: { card_id: 'c-coord', run_id: 'wf-coord' } });
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', COORDINATE_URL, { text: '  Research the invoice total  ' });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { intent: 'coordinate', card_id: 'c-coord', run_id: 'wf-coord' });
  assert.deepEqual(flowkit.coordinationCalls, [{
    project: { id: 'p-1', name: 'P1', path: '/tmp/p1', cards: {}, chats: {} },
    goal: 'Research the invoice total',
    confirmLocal: false,
  }]);
  assert.equal(tasks.calls.length, 0, 'coordinate route never calls the goal classifier');
});

test('POST coordinate forwards confirm_local true', async () => {
  const tasks = makeTasks({ json: { intent: 'investigate' } });
  const flowkit = makeFlowkit();
  const { routes } = bootApi({ tasks, flowkit });
  const res = await callRoute(routes, 'POST', COORDINATE_URL, { text: 'Diagnose the crash', confirm_local: true });
  assert.equal(res.status, 202);
  assert.equal(flowkit.coordinationCalls.length, 1);
  assert.equal(flowkit.coordinationCalls[0].confirmLocal, true);
  assert.equal(flowkit.coordinationCalls[0].goal, 'Diagnose the crash');
});

test('POST coordinate validates bodies and bounds with 400', async () => {
  const badBodies = [
    ['/api/projects/p-1/coordinate', '{not json'],
    [{ text: 'Coordinate x', bogus: true }],
    [{ text: '' }],
    [{ text: '   ' }],
    [{ text: 42 }],
    [{ text: 'x'.repeat(4001) }],
    [{ text: 'Coordinate x', confirm_local: 'yes' }],
    [[]],
    [null],
  ];
  for (const [body] of badBodies) {
    const tasks = makeTasks({ json: { intent: 'investigate' } });
    const flowkit = makeFlowkit();
    const { routes } = bootApi({ tasks, flowkit });
    const res = await callRoute(routes, 'POST', COORDINATE_URL, body);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(flowkit.coordinationCalls.length, 0);
    assert.equal(tasks.calls.length, 0);
  }
});

test('POST coordinate maps unknown project, unavailable executor and start failures to typed statuses', async () => {
  const unknown = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'investigate' } }),
    flowkit: makeFlowkit(),
  }).routes, 'POST', '/api/projects/missing/coordinate', { text: 'Coordinate x' });
  assert.equal(unknown.status, 404);

  const unavailable = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'investigate' } }),
    flowkit: makeFlowkit({ available: false }),
  }).routes, 'POST', COORDINATE_URL, { text: 'Coordinate x' });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.code, 'FLOWKIT_UNAVAILABLE');

  const missingEntry = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'investigate' } }),
    flowkit: {
      available: () => true,
    },
  }).routes, 'POST', COORDINATE_URL, { text: 'Coordinate x' });
  assert.equal(missingEntry.status, 503);
  assert.equal(missingEntry.body.code, 'FLOWKIT_UNAVAILABLE');

  const localConfirm = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'investigate' } }),
    flowkit: makeFlowkit({
      coordError: Object.assign(new Error('Confirm local'), { code: 'LOCAL_CONFIRMATION_REQUIRED' }),
    }),
  }).routes, 'POST', COORDINATE_URL, { text: 'Coordinate x' });
  assert.equal(localConfirm.status, 409);
  assert.equal(localConfirm.body.code, 'LOCAL_CONFIRMATION_REQUIRED');

  const executor = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'investigate' } }),
    flowkit: makeFlowkit({ coordError: new Error('socket exploded') }),
  }).routes, 'POST', COORDINATE_URL, { text: 'Coordinate x' });
  assert.equal(executor.status, 503);
  assert.equal(executor.body.code, 'FLOWKIT_UNAVAILABLE');

  const badResult = await callRoute(bootApi({
    tasks: makeTasks({ json: { intent: 'investigate' } }),
    flowkit: makeFlowkit({ coordResult: { card_id: '', run_id: 'wf-coord' } }),
  }).routes, 'POST', COORDINATE_URL, { text: 'Coordinate x' });
  assert.equal(badResult.status, 503);
  assert.equal(badResult.body.code, 'FLOWKIT_UNAVAILABLE');
});
