// Goal outcome model tests (Phase 1 P1-1): table-driven over the persisted
// historical shapes — triage reject, assess block, branch failure, budget stop,
// waiting owner, cancelled, kernel failure, success without artifacts, running.
// Run: cd deepkode-flowkit && mise exec -- node --test dsh/test/flowkit-outcome.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { goalOutcome, MAX_OUTCOME_REASON, TRANSITION_LIMIT_TEXT } from '../rc3/flowkit-outcome.mjs';

const transitionEvents = (pairs) => pairs.map(([sequence, fromStage, nextStage, action]) => ({
  t: 'transition',
  sequence,
  transition: { fromStage, nextStage, action },
}));

const row = (operationKey, state, at = 1) => ({
  operation_key: operationKey,
  state_json: typeof state === 'string' ? state : JSON.stringify(state),
  updated_at: at,
});

const triageRow = (summary, extra = {}) => row('wf-1:kernel.system_step:triage', {
  output: { triage: { route: 'proceed', summary } },
  session_id: 'task-triage',
  ...extra,
});

const assessRow = (verdict, findings, extra = {}) => row('wf-1:kernel.system_step:assess_code', {
  output: { assess: { verdict, round: 2, findings } },
  session_id: 'task-assess',
  ...extra,
});

const branchRow = (taskId, summary, extra = {}) => row(`wf-1:kernel.branch_task:${taskId}`, {
  output: { taskId, summary, evidence: [] },
  session_id: `task-${taskId}`,
  ...extra,
});

const synthesizeRow = (summary, extra = {}) => row('wf-1:kernel.synthesize:main', {
  output: { output: { summary, evidence: [] } },
  session_id: 'task-synth',
  ...extra,
});

const triageReject = {
  status: 'Completed',
  stage: 'failed',
  run: {
    status: 'Completed',
    stage: 'failed',
    projections: { kernelState: { events: transitionEvents([[1, 'triage', 'failed', 'reject']]) } },
  },
  activityRows: [triageRow('The request asks to scan a local directory; it is not an implementable change.')],
};

const assessBlock = {
  status: 'Completed',
  stage: 'failed',
  run: {
    status: 'Completed',
    stage: 'failed',
    projections: {
      kernelState: {
        events: transitionEvents([
          [1, 'triage', 'assess', 'proceed'],
          [2, 'assess', 'assess', 'revise'],
          [3, 'assess', 'failed', 'block'],
        ]),
      },
    },
  },
  activityRows: [
    triageRow('Proceed with the card.'),
    assessRow('block', ['Scope is undefined.', 'No acceptance criteria are stated.']),
  ],
};

const branchFailure = {
  status: 'Completed',
  stage: 'failed',
  run: {
    status: 'Completed',
    stage: 'failed',
    tasks: [{ id: 't1', status: 'completed' }, { id: 't2', status: 'failed' }],
    projections: {
      kernelState: {
        events: transitionEvents([
          [1, 'triage', 'assess', 'proceed'],
          [2, 'assess', 'execute', 'proceed'],
          [3, 'execute', 'failed', 'fail'],
        ]),
      },
    },
  },
  activityRows: [
    triageRow('Proceed.'),
    assessRow('proceed', []),
    branchRow('t1', 'Implemented the parser.'),
    branchRow('t2', 'Tests failed: parser rejects empty input.', {
      observed_changes: [{ path: 'src/partial.js', kind: 'created' }],
    }),
  ],
};

const budgetStopByError = {
  status: 'Completed',
  stage: 'failed',
  run: {
    status: 'Completed',
    stage: 'failed',
    error: 'Automatic transition limit exceeded.',
    projections: { kernelState: { events: transitionEvents([[1, 'assess', 'failed', 'fail']]) } },
  },
  activityRows: [assessRow('revise', ['Re-check the assumptions.'])],
};

const budgetStopByHistory = {
  status: 'Completed',
  stage: 'failed',
  run: {
    status: 'Completed',
    stage: 'failed',
    history: [{ kind: 'kernel_failed', data: { message: 'Automatic transition limit exceeded.' } }],
  },
  activityRows: [],
};

const waitingOwner = {
  status: 'Waiting',
  stage: 'awaiting_human',
  run: {
    status: 'Waiting',
    stage: 'awaiting_human',
    projections: { kernelState: { phase: 'human', state: { pendingRole: 'owner' } } },
  },
  activityRows: [],
};

const waitingTimer = {
  status: 'Waiting',
  stage: 'execute',
  run: {
    status: 'Waiting',
    stage: 'execute',
    projections: { kernelState: { phase: 'entry' } },
  },
  activityRows: [],
};

const cancelled = {
  status: 'Cancelled',
  stage: 'execute',
  run: { status: 'Cancelled', stage: 'execute' },
  activityRows: [branchRow('t1', 'Partial work.')],
};

const kernelFailure = {
  status: 'Failed',
  stage: 'execute',
  run: { status: 'Failed', stage: 'execute', error: 'provider quota exhausted' },
  activityRows: [],
};

const stallFailure = {
  status: 'Failed',
  stage: 'execute',
  run: { status: 'Failed', stage: 'execute', error: 'workflow stalled: no executable work within the retry window' },
  activityRows: [],
};

const failedBudgetRun = {
  status: 'Failed',
  stage: 'budget',
  run: {
    status: 'Failed',
    stage: 'budget',
    history: [{ kind: 'kernel_failed', data: { message: 'Automatic transition limit exceeded.' } }],
  },
  activityRows: [],
};

const terminated = {
  status: 'Terminated',
  stage: 'triage',
  run: { status: 'Terminated', stage: 'triage' },
  activityRows: [],
};

const successWithoutArtifacts = {
  status: 'Completed',
  stage: 'done',
  run: {
    status: 'Completed',
    stage: 'done',
    projections: {
      kernelState: {
        events: transitionEvents([
          [1, 'triage', 'assess', 'proceed'],
          [2, 'assess', 'execute', 'proceed'],
          [3, 'execute', 'done', 'complete'],
        ]),
      },
    },
  },
  activityRows: [
    triageRow('Proceed.'),
    assessRow('proceed', []),
    branchRow('t1', 'Implemented the change.'),
    synthesizeRow('Delivered the change and tests pass.'),
  ],
};

const successNoStoredSynthesis = {
  status: 'Completed',
  stage: 'done',
  run: {
    status: 'Completed',
    stage: 'done',
    projections: { kernelState: { events: transitionEvents([[1, 'execute', 'done', 'complete']]) } },
  },
  activityRows: [],
};

const reportedOnly = {
  status: 'Completed',
  stage: 'done',
  run: { status: 'Completed', stage: 'done' },
  activityRows: [
    branchRow('t1', 'wrote notes', { output: { taskId: 't1', summary: 'wrote notes', evidence: ['created notes.txt'] } }),
  ],
};

const malformedRows = {
  status: 'Completed',
  stage: 'done',
  run: { status: 'Completed', stage: 'done' },
  activityRows: [
    row('wf-1:kernel.branch_task:t1', '{broken-json'),
    row('wf-1:kernel.branch_task:t2', null),
    { operation_key: 'wf-1:kernel.branch_task:t3', state_json: '[]' },
  ],
};

const running = {
  status: 'Running',
  stage: 'assess',
  run: { status: 'Running', stage: 'assess' },
  activityRows: [triageRow('Proceed.')],
};

const noExplanationFailure = {
  status: 'Completed',
  stage: 'failed',
  run: { status: 'Completed', stage: 'failed' },
  activityRows: [],
};

const longSummary = 'x'.repeat(MAX_OUTCOME_REASON + 250);
const bounded = {
  status: 'Completed',
  stage: 'done',
  run: { status: 'Completed', stage: 'done' },
  activityRows: [synthesizeRow(longSummary)],
};

const cases = [
  {
    name: 'triage reject: Completed/failed takes the triage summary',
    input: triageReject,
    expected: {
      state: 'unsuccessful',
      reason: 'The request asks to scan a local directory; it is not an implementable change.',
      source: 'triage',
      verified: 'none',
    },
  },
  {
    name: 'assess block: verdict and findings explain the failure',
    input: assessBlock,
    expected: {
      state: 'unsuccessful',
      reason: 'Assessment verdict \'block\': Scope is undefined.; No acceptance criteria are stated.',
      source: 'assess',
      verified: 'none',
    },
  },
  {
    name: 'branch failure: failed branch task summary and recorded artifacts',
    input: branchFailure,
    expected: {
      state: 'unsuccessful',
      reason: 'Tests failed: parser rejects empty input.',
      source: 'branch',
      verified: 'recorded',
    },
  },
  {
    name: 'budget stop from run error',
    input: budgetStopByError,
    expected: {
      state: 'unsuccessful',
      reason: TRANSITION_LIMIT_TEXT,
      source: 'transition_limit',
      verified: 'none',
    },
  },
  {
    name: 'budget stop from history kernel_failed',
    input: budgetStopByHistory,
    expected: {
      state: 'unsuccessful',
      reason: TRANSITION_LIMIT_TEXT,
      source: 'transition_limit',
      verified: 'none',
    },
  },
  {
    name: 'waiting owner: human wait needs input',
    input: waitingOwner,
    expected: {
      state: 'needs_input',
      reason: 'Waiting for owner input.',
      source: 'human_wait',
      verified: 'none',
    },
  },
  {
    name: 'waiting without a human gate stays in progress',
    input: waitingTimer,
    expected: {
      state: 'in_progress',
      reason: 'Waiting at stage \'execute\'.',
      source: 'engine',
      verified: 'none',
    },
  },
  {
    name: 'cancelled run',
    input: cancelled,
    expected: {
      state: 'cancelled',
      reason: 'Workflow run was cancelled.',
      source: 'engine',
      verified: 'none',
    },
  },
  {
    name: 'kernel failure carries the persisted kernel error',
    input: kernelFailure,
    expected: {
      state: 'execution_error',
      reason: 'provider quota exhausted',
      source: 'kernel',
      verified: 'none',
    },
  },
  {
    name: 'stall failure carries the stall reason',
    input: stallFailure,
    expected: {
      state: 'execution_error',
      reason: 'workflow stalled: no executable work within the retry window',
      source: 'stall',
      verified: 'none',
    },
  },
  {
    name: 'Failed/budget keeps the transition limit reason as an execution error',
    input: failedBudgetRun,
    expected: {
      state: 'execution_error',
      reason: TRANSITION_LIMIT_TEXT,
      source: 'transition_limit',
      verified: 'none',
    },
  },
  {
    name: 'Terminated without an error text',
    input: terminated,
    expected: {
      state: 'execution_error',
      reason: 'Workflow run was terminated.',
      source: 'engine',
      verified: 'none',
    },
  },
  {
    name: 'success without artifacts: synthesis summary and none verified',
    input: successWithoutArtifacts,
    expected: {
      state: 'succeeded',
      reason: 'Delivered the change and tests pass.',
      source: 'synthesize',
      verified: 'none',
    },
  },
  {
    name: 'success without a stored synthesis falls back to Completed',
    input: successNoStoredSynthesis,
    expected: {
      state: 'succeeded',
      reason: 'Completed',
      source: 'engine',
      verified: 'none',
    },
  },
  {
    name: 'model-reported evidence surfaces as reported, not recorded',
    input: reportedOnly,
    expected: {
      state: 'succeeded',
      reason: 'Completed',
      source: 'engine',
      verified: 'reported',
    },
  },
  {
    name: 'malformed activity rows surface as unavailable and never throw',
    input: malformedRows,
    expected: {
      state: 'succeeded',
      reason: 'Completed',
      source: 'engine',
      verified: 'unavailable',
    },
  },
  {
    name: 'running run is in progress',
    input: running,
    expected: {
      state: 'in_progress',
      reason: 'In progress at stage \'assess\'.',
      source: 'engine',
      verified: 'none',
    },
  },
  {
    name: 'Completed/failed with no stored explanation has an explicit reason',
    input: noExplanationFailure,
    expected: {
      state: 'unsuccessful',
      reason: 'Workflow ended at stage \'failed\' without a stored explanation.',
      source: 'engine',
      verified: 'none',
    },
  },
];

test('goalOutcome table: persisted historical shapes map to goal outcomes', () => {
  for (const { name, input, expected } of cases) {
    const actual = goalOutcome(input);
    assert.deepEqual(actual, expected, name);
    assert.equal(typeof actual.state, 'string', name);
    assert.ok(actual.reason.length > 0, `${name}: reason must be non-empty`);
    assert.ok(['none', 'reported', 'recorded', 'unavailable'].includes(actual.verified), name);
  }
});

test('goalOutcome maps investigation runs: question, final answer, budget failure and last observation', () => {
  const investigationRow = (step, investigate) => row(
    `wf-inv:kernel.system_step:investigate_step:${step}`,
    { step, output: { investigate }, session_id: `task-${step}` },
  );
  const question = 'Which invoice total should be authoritative?';
  const answerText = 'The total is 120 in docs/notes.md';
  const budgetText = 'Investigation step budget of 2 steps reached; stopping with an explicit budget finish and no further tool calls.';
  const observationText = 'search_workspace_text({"query":"total"}): Tool error [LOCAL_FILE_REJECTED]: missing';

  const waiting = goalOutcome({
    status: 'Waiting',
    stage: 'awaiting_owner',
    run: {
      status: 'Waiting',
      stage: 'awaiting_owner',
      projections: { kernelState: { phase: 'human', state: { pendingRole: 'owner' } } },
    },
    activityRows: [
      investigationRow(1, { decision: 'tool', observation: observationText }),
      investigationRow(2, { decision: 'ask', question }),
    ],
  });
  assert.deepEqual(waiting, {
    state: 'needs_input',
    reason: question,
    source: 'investigate',
    verified: 'none',
  });

  const done = goalOutcome({
    status: 'Completed',
    stage: 'done',
    run: {
      status: 'Completed',
      stage: 'done',
      projections: { kernelState: { events: transitionEvents([[1, 'investigate', 'done', 'finish']]) } },
    },
    activityRows: [
      investigationRow(1, { decision: 'tool', observation: observationText }),
      investigationRow(2, {
        decision: 'finish',
        answer: { text: answerText, evidence: [{ path: 'docs/notes.md', line: 1, quote: 'invoice total is stored here: 120' }] },
      }),
    ],
  });
  assert.deepEqual(done, {
    state: 'succeeded',
    reason: answerText,
    source: 'investigate',
    verified: 'none',
  });

  const budget = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: {
      status: 'Completed',
      stage: 'failed',
      projections: { kernelState: { events: transitionEvents([[1, 'investigate', 'failed', 'fail']]) } },
    },
    activityRows: [
      investigationRow(1, { decision: 'tool', observation: observationText }),
      investigationRow(2, { decision: 'finish', answer: { text: budgetText, evidence: [] }, budgetExhausted: true }),
    ],
  });
  assert.deepEqual(budget, {
    state: 'unsuccessful',
    reason: budgetText,
    source: 'investigate',
    verified: 'none',
  });

  const otherwise = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: {
      status: 'Completed',
      stage: 'failed',
      projections: { kernelState: { events: transitionEvents([[1, 'investigate', 'failed', 'fail']]) } },
    },
    activityRows: [investigationRow(1, { decision: 'tool', observation: observationText })],
  });
  assert.deepEqual(otherwise, {
    state: 'unsuccessful',
    reason: observationText,
    source: 'investigate',
    verified: 'none',
  });
});

test('goalOutcome bounds long agent text and keeps a non-empty reason', () => {
  const outcome = goalOutcome(bounded);
  assert.equal(outcome.state, 'succeeded');
  assert.equal(outcome.source, 'synthesize');
  assert.equal(outcome.reason.length, MAX_OUTCOME_REASON);
});

test('goalOutcome mirrors detail diagnostics.artifacts_status when supplied', () => {
  for (const status of ['none', 'reported', 'recorded', 'unavailable']) {
    const outcome = goalOutcome({ ...successWithoutArtifacts, artifactsStatus: status });
    assert.equal(outcome.verified, status);
  }
  const invalid = goalOutcome({ ...successWithoutArtifacts, artifactsStatus: 'bogus' });
  assert.equal(invalid.verified, 'none');
});

test('goalOutcome maps implement runs: approval wait, verified success, reject, refused apply and failed tests', () => {
  const proposal = {
    summary: 'Add greeting module',
    files: [{ path: 'src/greet.js', kind: 'create', content: 'hi\n' }],
    digest: 'a'.repeat(64),
    scopeDigest: 'b'.repeat(64),
    totalBytes: 3,
  };
  const proposeRow = (extra = {}) => row(
    'wf-imp:kernel.system_step:propose_change:2',
    { step: 2, output: { propose: { decision: 'propose', proposal } }, session_id: 'task-1' },
    1,
  );
  const verifyRow = (verify, extra = {}) => row(
    'wf-imp:kernel.system_step:verify_change:1',
    { step: 1, output: { verify: { passed: true, exitCode: 0, tail: '', repairCount: 0, sandboxDigest: 'abc', ...verify } }, session_id: 'task-v' },
    3,
  );
  const applyRow = (apply) => row(
    'wf-imp:kernel.system_step:apply_change:1',
    { step: 1, output: { apply }, session_id: null },
    2,
  );

  const awaiting = goalOutcome({
    status: 'Waiting',
    stage: 'awaiting_approval',
    run: {
      status: 'Waiting',
      stage: 'awaiting_approval',
      projections: { kernelState: { phase: 'human', state: { pendingRole: 'owner' } } },
    },
    activityRows: [proposeRow()],
  });
  assert.deepEqual(awaiting, {
    state: 'needs_input',
    reason: 'Approval required for the proposed change.',
    source: 'implement',
    verified: 'none',
  });

  const asked = goalOutcome({
    status: 'Waiting',
    stage: 'awaiting_owner',
    run: {
      status: 'Waiting',
      stage: 'awaiting_owner',
      projections: { kernelState: { phase: 'human', state: { pendingRole: 'owner' } } },
    },
    activityRows: [
      row('wf-imp:kernel.system_step:propose_change:1', {
        step: 1,
        output: { propose: { decision: 'ask', question: 'Which module should change?' } },
        session_id: 'task-1',
      }),
    ],
  });
  assert.deepEqual(asked, {
    state: 'needs_input',
    reason: 'Which module should change?',
    source: 'implement',
    verified: 'none',
  });

  const verified = goalOutcome({
    status: 'Completed',
    stage: 'done',
    run: { status: 'Completed', stage: 'done' },
    activityRows: [proposeRow(), applyRow({ status: 'applied', files: [] }), verifyRow({})],
  });
  assert.deepEqual(verified, {
    state: 'succeeded',
    reason: 'Change applied and tests passed.',
    source: 'implement',
    verified: 'recorded',
  });

  // Never succeeded without a passing verify row.
  const unverified = goalOutcome({
    status: 'Completed',
    stage: 'done',
    run: { status: 'Completed', stage: 'done' },
    activityRows: [proposeRow(), applyRow({ status: 'applied', files: [] })],
  });
  assert.equal(unverified.state, 'unsuccessful');
  assert.match(unverified.reason, /Verification is missing/i);
  assert.match(unverified.verified, /^(none|reported|recorded|unavailable)$/);
  const failingVerifyAtDone = goalOutcome({
    status: 'Completed',
    stage: 'done',
    run: { status: 'Completed', stage: 'done' },
    activityRows: [proposeRow(), verifyRow({ passed: false, exitCode: 1, tail: 'boom' })],
  });
  assert.equal(failingVerifyAtDone.state, 'unsuccessful');

  const rejected = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: {
      status: 'Completed',
      stage: 'failed',
      projections: { kernelState: { events: transitionEvents([[1, 'awaiting_approval', 'failed', 'reject']]) } },
    },
    activityRows: [proposeRow()],
  });
  assert.deepEqual(rejected, {
    state: 'unsuccessful',
    reason: 'Proposal rejected by the owner.',
    source: 'implement',
    verified: 'none',
  });

  const refused = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: {
      status: 'Completed',
      stage: 'failed',
      projections: { kernelState: { events: transitionEvents([[1, 'apply', 'failed', 'fail']]) } },
    },
    activityRows: [
      proposeRow(),
      applyRow({ status: 'refused', reason: 'APPROVAL_EXPIRED', files: [] }),
    ],
  });
  assert.equal(refused.state, 'unsuccessful');
  assert.equal(refused.source, 'implement');
  assert.match(refused.reason, /APPROVAL_EXPIRED/);
  assert.match(refused.reason, /expired/i);

  const failedTests = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: {
      status: 'Completed',
      stage: 'failed',
      projections: {
        kernelState: {
          events: transitionEvents([
            [1, 'verify', 'repair', 'repair'],
            [2, 'verify', 'failed', 'fail'],
          ]),
        },
      },
    },
    activityRows: [
      proposeRow(),
      verifyRow({ passed: false, exitCode: 1, tail: 'AssertionError: expected 2 got 1', repairCount: 2 }),
      row('wf-imp:kernel.system_step:repair_change:1', {
        step: 1,
        output: { repair: { decision: 'repaired', proposal: { ...proposal, summary: 'v2' } } },
        session_id: 'task-r1',
      }, 2),
      row('wf-imp:kernel.system_step:repair_change:2', {
        step: 2,
        output: { repair: { decision: 'repaired', proposal: { ...proposal, summary: 'v3' } } },
        session_id: 'task-r2',
      }, 4),
    ],
  });
  assert.equal(failedTests.state, 'unsuccessful');
  assert.equal(failedTests.source, 'verify');
  assert.match(failedTests.reason, /Tests failed after 2 repair attempt\(s\)/);
  assert.match(failedTests.reason, /AssertionError: expected 2 got 1/);
});

test('goalOutcome maps coordination runs: synthesis success, explicit fail reasons and budget stops', () => {
  const planRow = (decision, extra = {}) => row('wf-coord:kernel.system_step:coordinator_plan:1', {
    output: { plan: { decision, plan: samplePlan(), ...extra } },
    session_id: 'task-plan',
  });
  const stepRow = (index, coordinate) => row(`wf-coord:kernel.system_step:coordinate_step:${index}`, {
    output: { coordinate },
    session_id: `task-step-${index}`,
  });
  const synthRow = (decision, extra = {}) => row('wf-coord:kernel.system_step:coordinator_synth:1', {
    output: { coordinator: { decision, ...extra } },
    session_id: 'task-synth',
  });
  const samplePlan = () => ({
    tasks: [
      { id: 't1', role: 'researcher', goal: 'read notes', dependsOn: [] },
      { id: 't2', role: 'reviewer', goal: 'review notes', dependsOn: ['t1'] },
    ],
  });
  const answerText = 'The invoice total is 120 in notes.txt';
  const done = goalOutcome({
    status: 'Completed',
    stage: 'done',
    run: {
      status: 'Completed',
      stage: 'done',
      projections: { kernelState: { events: transitionEvents([[1, 'synth', 'done', 'finish']]) } },
    },
    activityRows: [
      planRow('dispatch'),
      stepRow(1, { decision: 'continue', taskId: 't1', role: 'researcher', observation: 'read ok' }),
      stepRow(2, { decision: 'synthesize', taskId: 't2', role: 'reviewer', taskResult: { taskId: 't2', answer: { text: 'reviewed' } } }),
      synthRow('finish', { answer: { text: answerText, evidence: [{ path: 'notes.txt' }] } }),
    ],
  });
  assert.deepEqual(done, {
    state: 'succeeded',
    reason: answerText,
    source: 'coordination',
    verified: 'none',
  });

  const planFail = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: { status: 'Completed', stage: 'failed' },
    activityRows: [planRow('fail', { reason: 'Coordinator failed to produce a plan.' })],
  });
  assert.deepEqual(planFail, {
    state: 'unsuccessful',
    reason: 'Coordinator failed to produce a plan.',
    source: 'coordination',
    verified: 'none',
  });

  const budgetText = 'Coordination budget exhausted: 16 specialist steps (maxSteps 16)';
  const budgetFail = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: { status: 'Completed', stage: 'failed' },
    activityRows: [
      planRow('dispatch'),
      stepRow(1, { decision: 'fail', reason: budgetText, budgetExhausted: true }),
    ],
  });
  assert.deepEqual(budgetFail, {
    state: 'unsuccessful',
    reason: budgetText,
    source: 'coordination',
    verified: 'none',
  });

  const synthFail = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: { status: 'Completed', stage: 'failed' },
    activityRows: [
      planRow('dispatch'),
      synthRow('fail', { reason: 'results conflict' }),
    ],
  });
  assert.deepEqual(synthFail, {
    state: 'unsuccessful',
    reason: 'results conflict',
    source: 'coordination',
    verified: 'none',
  });

  const generic = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    templateId: 'deepkode-coordination',
    run: { status: 'Completed', stage: 'failed' },
    activityRows: [],
  });
  assert.deepEqual(generic, {
    state: 'unsuccessful',
    reason: "Workflow ended at stage 'failed' without a stored explanation.",
    source: 'coordination',
    verified: 'none',
  });
});

test('goalOutcome reuses precomputed transitions and tolerates malformed inputs', () => {
  const outcome = goalOutcome({
    status: 'Completed',
    stage: 'failed',
    run: { status: 'Completed', stage: 'failed' },
    activityRows: [triageRow('Rejected by triage.')],
    transitions: [{ sequence: 1, from: 'triage', to: 'failed', action: 'reject' }],
  });
  assert.equal(outcome.state, 'unsuccessful');
  assert.equal(outcome.reason, 'Rejected by triage.');
  assert.equal(outcome.source, 'triage');

  for (const input of [
    {},
    { status: 'Running', stage: '', run: null, activityRows: null },
    { status: 'Completed', stage: 'done', run: 'not-an-object', activityRows: [null, 'bad', 4] },
  ]) {
    const result = goalOutcome(input);
    assert.ok(result.reason.length > 0);
    assert.ok(['in_progress', 'succeeded', 'unsuccessful', 'cancelled', 'needs_input', 'execution_error'].includes(result.state));
  }
});
