// Deepkode New card: FlowKit requirement split fields (workflowRequirement.mjs).
// Run: cd deepkode-flowkit/web && mise exec -- node --test src/__tests__/workflow-requirement.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKFLOW_REQUIREMENT_FIELDS,
  composeWorkflowDescription,
  missingWorkflowRequirement,
  parseWorkflowRequirement,
  parseRetryRequirement,
} from '../components/modals/workflowRequirement.mjs';

test('retry prefills the saved notes separately from acceptance criteria', () => {
  const fields = { what: 'Scan', expected: 'List entries', criteria: 'Show the list', constraints: '' };
  assert.deepEqual(parseRetryRequirement(`${composeWorkflowDescription(fields)}\n\nNotes: Keep it read-only.`), {
    ...fields, notes: 'Keep it read-only.',
  });
  assert.deepEqual(parseRetryRequirement('Notes: old extra context'), {
    what: '', expected: '', criteria: '', constraints: '', notes: 'old extra context',
  });
});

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

test('parseWorkflowRequirement round-trips composed markdown sections', () => {
  const fields = {
    what: 'Add scan directory',
    expected: 'prints files and counts',
    criteria: 'exit 0; README updated',
    constraints: 'no new deps',
  };
  assert.deepEqual(parseWorkflowRequirement(composeWorkflowDescription(fields)), fields);
});

test('parseWorkflowRequirement maps heading aliases and partial sections', () => {
  const parsed = parseWorkflowRequirement(
    'Intro context\n\n## What should change (required)\nChange X\n\n## Expected behavior\nBehaves Y\n\n## Constraints or out of scope\nKeep Z',
  );
  assert.equal(parsed.what, 'Intro context\n\nChange X');
  assert.equal(parsed.expected, 'Behaves Y');
  assert.equal(parsed.criteria, '');
  assert.equal(parsed.constraints, 'Keep Z');
});

test('parseWorkflowRequirement falls back to the whole description in what', () => {
  assert.deepEqual(
    parseWorkflowRequirement('  Fix the login redirect and cover it with tests  '),
    { what: 'Fix the login redirect and cover it with tests', expected: '', criteria: '', constraints: '' },
  );
  assert.deepEqual(
    parseWorkflowRequirement(''),
    { what: '', expected: '', criteria: '', constraints: '' },
  );
  assert.deepEqual(
    parseWorkflowRequirement(null),
    { what: '', expected: '', criteria: '', constraints: '' },
  );
});
