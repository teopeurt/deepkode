// Deepkode New card: FlowKit requirement split fields (workflowRequirement.mjs).
// Run: cd deepkode-flowkit/web && mise exec -- node --test src/__tests__/workflow-requirement.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKFLOW_REQUIREMENT_FIELDS,
  composeWorkflowDescription,
  missingWorkflowRequirement,
} from '../components/modals/workflowRequirement.mjs';

test('workflow requirement has three required fields', () => {
  assert.deepEqual(WORKFLOW_REQUIREMENT_FIELDS.map((f) => f.key), ['what', 'expected', 'criteria']);
  assert.deepEqual(
    WORKFLOW_REQUIREMENT_FIELDS.map((f) => f.label),
    ['What should change', 'Expected behaviour', 'Acceptance criteria'],
  );
});

test('missingWorkflowRequirement lists every empty required field', () => {
  assert.deepEqual(missingWorkflowRequirement({}), ['What should change', 'Expected behaviour', 'Acceptance criteria']);
  assert.deepEqual(missingWorkflowRequirement({ what: '  ', expected: 'ok', criteria: '' }), ['What should change', 'Acceptance criteria']);
  assert.deepEqual(
    missingWorkflowRequirement({ what: 'a', expected: 'b', criteria: 'c' }),
    [],
  );
});

test('composeWorkflowDescription emits markdown sections in order and drops empties', () => {
  const text = composeWorkflowDescription({
    what: ' Add scan directory ',
    expected: 'prints files',
    criteria: '',
    constraints: '  no new deps ',
  });
  assert.equal(
    text,
    '## What should change\nAdd scan directory\n\n## Expected behaviour\nprints files\n\n## Constraints / out of scope\nno new deps',
  );
  assert.equal(composeWorkflowDescription({ what: 'x', expected: 'y', criteria: 'z' }),
    '## What should change\nx\n\n## Expected behaviour\ny\n\n## Acceptance criteria\nz');
});
