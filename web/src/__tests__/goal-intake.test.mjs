// P2-4 goal intake pure helpers + goal wire call tests.
// Run: cd web && mise exec -- node --test src/__tests__/goal-intake.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGoalRequest, interpretChangeResponse, interpretGoalResponse } from '../views/goalIntake.mjs';

function stubFetch(status, body) {
  const calls = [];
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 202 ? 'Accepted' : status === 200 ? 'OK' : 'Error',
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  return { fetchImpl, calls };
}

test('buildGoalRequest trims the goal and signals local confirmation only when true', () => {
  assert.deepEqual(buildGoalRequest('  Trace the session bug  ', true), {
    text: 'Trace the session bug',
    confirm_local: true,
  });
  assert.deepEqual(buildGoalRequest('Trace the session bug', false), {
    text: 'Trace the session bug',
  });
  assert.deepEqual(buildGoalRequest('Trace the session bug'), {
    text: 'Trace the session bug',
  });
});

test('buildGoalRequest rejects empty and oversized goals', () => {
  assert.throws(() => buildGoalRequest(''), /text/i);
  assert.throws(() => buildGoalRequest('   '), /text/i);
  assert.throws(() => buildGoalRequest(null), /text/i);
  assert.throws(() => buildGoalRequest('x'.repeat(4001)), /4000/);
});

test('interpretGoalResponse maps 202 investigate to started with card and run ids', () => {
  assert.deepEqual(
    interpretGoalResponse(202, { intent: 'investigate', card_id: 'c-1', run_id: 'wf-1' }),
    { mode: 'started', intent: 'investigate', cardId: 'c-1', runId: 'wf-1' },
  );
});

test('interpretGoalResponse maps 200 implement to open_modal', () => {
  assert.deepEqual(interpretGoalResponse(200, { intent: 'implement' }), {
    mode: 'open_modal',
    intent: 'implement',
  });
});

test('interpretGoalResponse maps question and unclear to question', () => {
  assert.deepEqual(
    interpretGoalResponse(200, { intent: 'question', question: 'Which module?' }),
    { mode: 'question', intent: 'question', question: 'Which module?' },
  );
  assert.deepEqual(
    interpretGoalResponse(200, { intent: 'unclear', question: 'Please clarify the goal' }),
    { mode: 'question', intent: 'unclear', question: 'Please clarify the goal' },
  );
});

test('interpretGoalResponse maps failures and malformed success bodies to error', () => {
  const conflict = interpretGoalResponse(409, {
    error: 'Confirm editing the original local directory',
    code: 'LOCAL_CONFIRMATION_REQUIRED',
  });
  assert.equal(conflict.mode, 'error');
  assert.equal(conflict.code, 'LOCAL_CONFIRMATION_REQUIRED');
  assert.match(conflict.error, /Confirm editing/);

  const unavailable = interpretGoalResponse(503, {
    error: 'FlowKit executor is unavailable',
    code: 'FLOWKIT_UNAVAILABLE',
  });
  assert.equal(unavailable.mode, 'error');
  assert.equal(unavailable.code, 'FLOWKIT_UNAVAILABLE');

  const missingIds = interpretGoalResponse(202, { intent: 'investigate' });
  assert.equal(missingIds.mode, 'error');

  const missingQuestion = interpretGoalResponse(200, { intent: 'question' });
  assert.equal(missingQuestion.mode, 'error');

  const unknown = interpretGoalResponse(200, { intent: 'dance' });
  assert.equal(unknown.mode, 'error');
});

test('submitGoalRequest posts /api/projects/:pid/goals with the goal contract', async () => {
  const { submitGoalRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl, calls } = stubFetch(202, { intent: 'investigate', card_id: 'c-1', run_id: 'wf-1' });
  const out = await submitGoalRequest(
    'p-1',
    { text: 'Find the auth check', confirm_local: true },
    { fetchImpl },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/projects/p-1/goals');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    text: 'Find the auth check',
    confirm_local: true,
  });
  assert.deepEqual(out, { intent: 'investigate', card_id: 'c-1', run_id: 'wf-1' });
});

test('submitGoalRequest omits confirm_local when absent and encodes pid', async () => {
  const { submitGoalRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl, calls } = stubFetch(200, { intent: 'implement' });
  const out = await submitGoalRequest('p a/b', { text: 'Add a feature' }, { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/projects/p%20a%2Fb/goals');
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: 'Add a feature' });
  assert.deepEqual(out, { intent: 'implement' });
});

test('submitGoalRequest error carries status, code and detail for inline handling', async () => {
  const { submitGoalRequest } = await import('../api/workflow-client.mjs');
  const { fetchImpl } = stubFetch(503, {
    error: 'Goal classification failed',
    code: 'GOAL_INTENT_FAILED',
  });
  await assert.rejects(
    () => submitGoalRequest('p-1', { text: 'Find x' }, { fetchImpl }),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'GOAL_INTENT_FAILED');
      assert.equal(error.detail, 'Goal classification failed');
      assert.match(error.message, /503/);
      return true;
    },
  );
});

test('interpretChangeResponse maps /changes responses to UI actions', () => {
  const started = interpretChangeResponse(202, { intent: 'implement', card_id: 'c-1', run_id: 'wf-1' });
  assert.equal(started.mode, 'started');
  assert.equal(started.cardId, 'c-1');
  assert.equal(started.runId, 'wf-1');

  const question = interpretChangeResponse(200, { intent: 'question', question: 'Which file?' });
  assert.equal(question.mode, 'question');
  assert.equal(question.question, 'Which file?');

  const notImplementable = interpretChangeResponse(409, { code: 'GOAL_NOT_IMPLEMENTABLE', error: 'not a change' });
  assert.equal(notImplementable.mode, 'error');
  assert.equal(notImplementable.code, 'GOAL_NOT_IMPLEMENTABLE');
  assert.match(notImplementable.error, /not an implementable change/);

  const failed = interpretChangeResponse(503, { code: 'FLOWKIT_UNAVAILABLE', error: 'FlowKit unavailable' });
  assert.equal(failed.mode, 'error');
  assert.equal(failed.code, 'FLOWKIT_UNAVAILABLE');
  assert.equal(failed.error, 'FlowKit unavailable');

  assert.equal(interpretChangeResponse(202, { intent: 'implement' }).mode, 'error');
});
