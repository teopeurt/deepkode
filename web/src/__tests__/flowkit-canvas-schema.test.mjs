// Generic structural-validation tests for web/src/flowkit-canvas/schema.mjs.
// Any definition id/refs/kinds must be accepted; only the portable FlowKit
// shape is enforced (mirrors the host-side generic validator's semantics, minus
// any ref/kind allow-list). Run: mise exec -- node --test <file>
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateFlowDefinitionStructure,
  sanitizeLayout,
  isPlainObject,
} from '../flowkit-canvas/schema.mjs';

const VALID = {
  id: 'some-host-flow',
  version: 3,
  roles: ['agent'],
  initialStage: 'ingest',
  initialStatus: 'pending',
  stages: {
    ingest: {
      steady: true,
      entry: [{ kind: 'system', ref: 'ingest_docs' }, { kind: 'rule', ref: 'routeIngest' }],
      actions: {
        pass: { to: 'work', kind: 'system' },
        drop: { to: 'halt' },
      },
    },
    work: {
      pendingRole: 'agent',
      entry: [{ kind: 'orchestrate', ref: 'someOrg', gate: 'auto', decide: 'someDecide' }],
      sla: { after: '30m', escalate: { action: 'pass' } },
      actions: { pass: { to: 'halt' } },
    },
    halt: { final: true },
  },
};

const withStages = (mutate) => {
  const def = JSON.parse(JSON.stringify(VALID));
  mutate(def);
  return def;
};

test('validateFlowDefinitionStructure accepts arbitrary ids, kinds and refs', () => {
  assert.equal(validateFlowDefinitionStructure(VALID), VALID);
  // totally non-Deepkode ids and unknown kinds/refs pass — no allow-lists
  const alien = withStages((d) => {
    d.id = 'zzz';
    d.initialStage = 'quantum';
    d.stages = {
      quantum: { entry: [{ kind: 'quantum-leap', ref: 'unheard-of' }], actions: { skip: { to: 'end' } } },
      end: { final: true },
    };
  });
  assert.equal(validateFlowDefinitionStructure(alien), alien);
});

test('rejects malformed top-level definition shape', () => {
  for (const bad of [null, undefined, [], 'x', 42]) {
    assert.throws(() => validateFlowDefinitionStructure(bad), (e) => e.code === 'FLOWKIT_DEFINITION_INVALID');
  }
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.id = ''; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /id/.test(e.message),
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.id = 7; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.version = 0; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.version = Number.NaN; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { delete d.initialStage; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.initialStage = 'nope'; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /initialStage/.test(e.message),
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages = {}; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages = []; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
});

test('rejects malformed stages: shape, non-final entry/actions requirement, entry steps', () => {
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work = 'nope'; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /stage 'work'/.test(e.message),
  );
  // non-final without entry
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { delete d.stages.work.entry; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /entry/.test(e.message),
  );
  // non-final without actions
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { delete d.stages.work.actions; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /actions/.test(e.message),
  );
  // final stage needs neither
  const finalOk = withStages((d) => { d.stages.end = { final: true }; });
  assert.equal(validateFlowDefinitionStructure(finalOk), finalOk);
  // entry must be a non-empty array of plain steps with non-empty kind+ref
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.entry = []; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.entry = [{ kind: 'ai' }]; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.entry = [{ ref: 'x' }]; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.entry = ['step']; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  // gate/decide type checks
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.entry[0].gate = 'maybe'; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.entry[0].decide = ''; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
});

test('rejects malformed actions and global actions', () => {
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.ingest.actions.pass = { to: 'ghost' }; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /unknown stage/.test(e.message),
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.ingest.actions.pass = null; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.ingest.actions.pass.kind = ''; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.actions = { boom: { to: 'ghost' } }; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.actions = []; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
});

test('rejects malformed sla and validates sla.escalate.action against stage actions', () => {
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.sla = '6h'; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.sla.after = ''; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.sla.escalate = { action: 'ghost' }; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID' && /escalate/.test(e.message),
  );
  assert.throws(
    () => validateFlowDefinitionStructure(withStages((d) => { d.stages.work.sla.escalate = 'fail'; })),
    (e) => e.code === 'FLOWKIT_DEFINITION_INVALID',
  );
});

test('sanitizeLayout keeps only finite x/y entries', () => {
  assert.deepEqual(sanitizeLayout({ a: { x: 1, y: -2 }, b: { x: Number.NaN, y: 0 }, c: { x: Infinity, y: 1 }, d: {}, e: 3 }), {
    a: { x: 1, y: -2 },
  });
  assert.deepEqual(sanitizeLayout(null), {});
  assert.deepEqual(sanitizeLayout('nope'), {});
  assert.deepEqual(sanitizeLayout({}), {});
});

test('isPlainObject helper', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject('x'), false);
  assert.equal(isPlainObject(() => {}), false);
});
