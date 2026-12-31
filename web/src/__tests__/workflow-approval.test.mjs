// RED/GREEN tests for the implement-run approval model, proposal/verification
// rendering data and approval reply builder (Phase 3 P3-5).
// Run: cd web && mise exec -- node --test src/__tests__/workflow-approval.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeWorkflowDetail,
  workflowApprovalModel,
  workflowReplyPrompt,
} from '../views/workflowDetail.mjs';
import { approveProposalRequest, buildWorkflowReplyRequest } from '../views/workflowDetail.mjs';

const PROPOSAL_DIGEST = 'ab'.repeat(32);
const SCOPE_DIGEST = 'cd'.repeat(32);

const fixtureResponse = {
  run_id: 'run-impl-1',
  card_id: 'card-impl-1',
  project_id: 'proj-1',
  status: 'Needs input',
  stage: 'awaiting_approval',
  detail: {
    brief: { title: 'Add approval docs', description: 'Document the approval flow.' },
    transitions: [
      { sequence: 1, from: 'propose', to: 'awaiting_approval', action: 'propose' },
    ],
    activities: [
      { label: 'Propose change', task_id: 'task-propose', session_id: 'task-propose', status: 'completed' },
    ],
    artifacts: [],
    truncated: false,
    outcome: {
      state: 'needs_input',
      reason: 'Approval required for the proposed change.',
      source: 'implement',
      verified: 'none',
    },
    result: {
      summary: 'Proposed change is ready for owner approval.',
      steps: [
        { stage: 'propose', activity: 'propose_change', sessionId: 'task-propose', text: 'Drafted the change proposal.' },
      ],
      evidence: [],
      truncated: false,
      proposal: {
        status: 'awaiting_approval',
        summary: '## Update README\n\nAdds a short section about approval.',
        digest: PROPOSAL_DIGEST,
        scopeDigest: SCOPE_DIGEST,
        files: [
          { path: 'README.md', kind: 'write' },
          { path: 'docs/approval.md', kind: 'create' },
          { path: 'docs/old-notes.md', kind: 'delete' },
        ],
        totalBytes: 2048,
        verifyCommand: 'node --test',
        approvalExpiresAt: '2030-01-01T00:00:00.000Z',
      },
      verification: {
        passed: false,
        exitCode: 1,
        repairCount: 2,
        tail: 'not ok 1 - sample test failed\n',
      },
    },
    revision: '5',
    waitId: 'wait-approval-1',
    waitActions: ['approve', 'reject'],
  },
};

test('approval fixture normalizes proposal and verification with an active approval model', () => {
  const detail = normalizeWorkflowDetail(fixtureResponse.detail, fixtureResponse);
  assert.equal(detail.stage, 'awaiting_approval');
  assert.equal(detail.result.proposal.digest, PROPOSAL_DIGEST);
  assert.deepEqual(detail.result.proposal.files.map((file) => file.kind), ['write', 'create', 'delete']);
  assert.equal(detail.result.proposal.totalBytes, 2048);
  assert.equal(detail.result.proposal.verifyCommand, 'node --test');
  assert.deepEqual(detail.result.verification, {
    passed: false,
    exitCode: 1,
    repairCount: 2,
    tail: 'not ok 1 - sample test failed\n',
  });

  const model = workflowApprovalModel(detail);
  assert.equal(model.active, true);
  assert.equal(model.canApprove, true);
  assert.deepEqual(model.actions, ['approve', 'reject']);
  assert.equal(model.proposal.status, 'awaiting_approval');
  assert.equal(model.proposal.scopeDigest, SCOPE_DIGEST);
  assert.equal(model.verification.passed, false);
});

test('approval model stays inactive once the run leaves awaiting_approval', () => {
  const succeeded = normalizeWorkflowDetail(
    {
      ...fixtureResponse.detail,
      outcome: { ...fixtureResponse.detail.outcome, state: 'succeeded', verified: 'recorded' },
    },
    { ...fixtureResponse, stage: 'done' },
  );
  const model = workflowApprovalModel(succeeded);
  assert.equal(model.active, false);
  assert.equal(model.canApprove, false);
  assert.equal(model.proposal.digest, PROPOSAL_DIGEST);
  assert.equal(model.verification.passed, false);
});

test('approval request uses proposal_digest only on approve and never on reject', () => {
  const approve = buildWorkflowReplyRequest({
    action: 'approve',
    operationId: 'op-1',
    expectedRevision: '5',
    waitId: 'wait-approval-1',
    proposalDigest: PROPOSAL_DIGEST,
    note: 'Ship it',
  });
  assert.deepEqual(approve, {
    action: 'approve',
    operationId: 'op-1',
    expectedRevision: '5',
    waitId: 'wait-approval-1',
    note: 'Ship it',
    proposal_digest: PROPOSAL_DIGEST,
    confirm_local: true,
  });

  const reject = buildWorkflowReplyRequest({
    action: 'reject',
    operationId: 'op-2',
    expectedRevision: '5',
    waitId: 'wait-approval-1',
    proposalDigest: PROPOSAL_DIGEST,
    note: 'Not now',
  });
  assert.deepEqual(reject, {
    action: 'reject',
    operationId: 'op-2',
    expectedRevision: '5',
    waitId: 'wait-approval-1',
    note: 'Not now',
    confirm_local: true,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(reject, 'proposal_digest'), false);

  const helperBody = approveProposalRequest({
    operationId: 'op-3',
    expectedRevision: '5',
    waitId: 'wait-approval-1',
    proposalDigest: PROPOSAL_DIGEST,
  });
  assert.equal(helperBody.action, 'approve');
  assert.equal(helperBody.proposal_digest, PROPOSAL_DIGEST);
});

test('approval reply prompt surfaces the proposal summary while the run awaits approval', () => {
  const detail = normalizeWorkflowDetail(fixtureResponse.detail, fixtureResponse);
  assert.equal(
    workflowReplyPrompt(detail),
    '## Update README\n\nAdds a short section about approval.',
  );
});

test('updateWorkflowRequest carries proposal_digest through unchanged only when present', async () => {
  const { updateWorkflowRequest } = await import('../api/workflow-client.mjs');
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ ok: true }),
      json: async () => ({ ok: true }),
    };
  };

  const approve = approveProposalRequest({
    operationId: 'op-1',
    expectedRevision: '5',
    waitId: 'wait-approval-1',
    proposalDigest: PROPOSAL_DIGEST,
  });
  await updateWorkflowRequest('run-impl-1', approve, { fetchImpl });
  assert.deepEqual(JSON.parse(calls[0].init.body), approve);

  const reply = buildWorkflowReplyRequest({
    action: 'clarify',
    operationId: 'op-2',
    expectedRevision: '5',
    waitId: 'wait-approval-1',
  });
  await updateWorkflowRequest('run-impl-1', reply, { fetchImpl });
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(calls[1].init.body), 'proposal_digest'), false);
});
