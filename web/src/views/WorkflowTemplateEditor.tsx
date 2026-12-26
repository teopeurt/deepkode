// Deepkode host editor for the complete workflow template: stages/actions
// summary, editable activities (prompts, task types, model/limits), declarative
// routing rules, plus the raw JSON view for stage/action topology edits.
// The server remains authoritative for validation and per-run pinning.
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { EditDefinitionPanelProps } from '../flowkit-canvas/EditDefinitionPanel';
import { Button } from '../components/Button';
import './workflowTemplateEditor.css';

type Obj = Record<string, unknown>;
type Mode = 'form' | 'json';

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const asObj = (v: unknown): Obj => (isObj(v) ? v : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const BASE_VARS = ['taskType', 'card.title', 'card.description', 'project.name', 'workspace', 'toolPolicy'];
const ASSESS_VARS = [...BASE_VARS, 'facts.triage.summary', 'assess.round', 'assess.maxRounds', 'assess.priorLine'];
const PLAN_VARS = [...BASE_VARS, 'facts.triage.summary', 'facts.assess.findingsJson', 'plan.agents', 'plan.maxTasks'];
const BRANCH_VARS = [...BASE_VARS, 'task.id', 'task.agent', 'task.goal'];
const SYNTH_VARS = [...BASE_VARS, 'task.results'];

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): ReactNode {
  return (
    <label className="fk-tpl-field">
      <span className="fk-tpl-label">{label}</span>
      {children}
      {hint ? <span className="fk-tpl-hint">{hint}</span> : null}
    </label>
  );
}

function PromptField({
  label, value, vars, onChange, rows = 10,
}: { label: string; value: string; vars: string[]; onChange: (v: string) => void; rows?: number }): ReactNode {
  return (
    <Field label={label} hint={`Variables: ${vars.map((v) => `{{${v}}}`).join(' ')}`}>
      <textarea
        className="fk-tpl-prompt"
        rows={rows}
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function CommonFields({
  spec, timePath, onChange, includePrompt, includeLabel = true,
}: {
  spec: Obj;
  timePath: string;
  onChange: (field: string, value: unknown) => void;
  includePrompt: boolean;
  includeLabel?: boolean;
}): ReactNode {
  return (
    <div className="fk-tpl-grid2">
      {includeLabel ? (
        <Field label="Label">
          <input value={str(spec.label)} onChange={(e) => onChange('label', e.target.value)} />
        </Field>
      ) : null}
      <Field label="Task type">
        <input value={str(spec.taskType)} onChange={(e) => onChange('taskType', e.target.value)} />
      </Field>
      <Field label="Model" hint="Leave blank to inherit the project/runtime model.">
        <input value={str(spec.model)} placeholder="inherit" onChange={(e) => onChange('model', e.target.value)} />
      </Field>
      <Field label="Max turns">
        <input
          type="number" min={1} max={20} value={num(spec.maxTurns, 1)}
          onChange={(e) => onChange('maxTurns', Number(e.target.value))}
        />
      </Field>
      <Field label="Timeout (seconds)" hint={`Field: ${timePath}`}>
        <input
          type="number" min={1} max={1800} value={Math.max(1, Math.round(num(spec.timeoutMs, 1500000) / 1000))}
          onChange={(e) => onChange('timeoutMs', Number(e.target.value) * 1000)}
        />
      </Field>
      {includePrompt ? null : (
        <span className="fk-tpl-hint fk-tpl-full">
          Prompts for this activity are configured per task type below. Tool access is fixed by the host.
        </span>
      )}
    </div>
  );
}

export function WorkflowTemplateEditor(props: EditDefinitionPanelProps): ReactNode {
  const { definition, labels, onClose, onSave, onReset, globalActions } = props;
  const [draft, setDraft] = useState<Obj>(() => clone(asObj(definition)));
  const [jsonText, setJsonText] = useState<string>(() => JSON.stringify(definition ?? {}, null, 2));
  const [mode, setMode] = useState<Mode>('form');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const activities = asObj(draft.activities);
  const rules = asObj(draft.rules);
  const triage = asObj(activities.triage);
  const assess = asObj(activities.assess_code);
  const engineering = asObj(activities.engineering);
  const plan = asObj(engineering.plan);
  const branchTask = asObj(engineering.branchTask);
  const synthesize = asObj(engineering.synthesize);

  const actionNames = useMemo(() => {
    const names = new Set<string>();
    for (const stage of Object.values(asObj(draft.stages))) {
      for (const name of Object.keys(asObj(asObj(stage).actions))) names.add(name);
    }
    for (const name of Object.keys(asObj(draft.actions))) names.add(name);
    return [...names].sort();
  }, [draft]);

  const stageRows = useMemo(() => Object.entries(asObj(draft.stages)).map(([id, raw]) => {
    const stage = asObj(raw);
    const entries = (Array.isArray(stage.entry) ? stage.entry : []).map((step) => {
      const s = asObj(step);
      return `${str(s.kind)}:${str(s.ref)}`;
    });
    const actions = Object.entries(asObj(stage.actions)).map(([name, rawAction]) => {
      const action = asObj(rawAction);
      return `${name} → ${str(action.to)}`;
    });
    return { id, entries, actions, final: stage.final === true };
  }), [draft]);

  const editDraft = (fn: (d: Obj) => void) => {
    setError(null);
    setDraft((prev) => {
      const next = clone(prev);
      fn(next);
      return next;
    });
  };

  const setActivity = (key: 'triage' | 'assess_code', field: string, value: unknown) => editDraft((d) => {
    const acts = asObj(d.activities);
    const spec = { ...asObj(acts[key]), [field]: value };
    acts[key] = spec;
    d.activities = acts;
  });

  const setEngineering = (
    section: 'plan' | 'branchTask' | 'synthesize' | null,
    field: string,
    value: unknown,
  ) => editDraft((d) => {
    const acts = asObj(d.activities);
    const eng = { ...asObj(acts.engineering) };
    if (section) {
      const spec = { ...asObj(eng[section]), [field]: value };
      eng[section] = spec;
    } else {
      eng[field] = value;
    }
    acts.engineering = eng;
    d.activities = acts;
  });

  const setBranchPrompts = (fn: (prompts: Obj, agents: string[]) => void) => editDraft((d) => {
    const acts = asObj(d.activities);
    const eng = { ...asObj(acts.engineering) };
    const planObj = { ...asObj(eng.plan) };
    const branchObj = { ...asObj(eng.branchTask) };
    const agents = Array.isArray(planObj.agents) ? planObj.agents.map(str) : [];
    const prompts = { ...asObj(branchObj.prompts) };
    fn(prompts, agents);
    branchObj.prompts = prompts;
    eng.branchTask = branchObj;
    acts.engineering = eng;
    d.activities = acts;
  });

  const setRule = (ruleKey: 'routeTriage' | 'routeAssess' | 'allTasksCompleted', fn: (rule: Obj) => void) => editDraft((d) => {
    const rs = asObj(d.rules);
    const rule = clone(asObj(rs[ruleKey]));
    fn(rule);
    rs[ruleKey] = rule;
    d.rules = rs;
  });

  const setMapping = (
    ruleKey: 'routeTriage' | 'routeAssess',
    fn: (mapping: Obj, current: Obj) => void,
  ) => setRule(ruleKey, (rule) => {
    const mapping = { ...asObj(rule.mapping) };
    fn(mapping, rule);
    rule.mapping = mapping;
  });

  const renameAgent = (index: number, nextName: string) => editDraft((d) => {
    const acts = asObj(d.activities);
    const eng = { ...asObj(acts.engineering) };
    const planObj = { ...asObj(eng.plan) };
    const branchObj = { ...asObj(eng.branchTask) };
    const agents = Array.isArray(planObj.agents) ? planObj.agents.map(str) : [];
    const oldName = agents[index] ?? '';
    if (oldName === nextName) return;
    agents[index] = nextName;
    planObj.agents = agents;
    const prompts = { ...asObj(branchObj.prompts) };
    prompts[nextName] = prompts[oldName] ?? '';
    if (oldName) delete prompts[oldName];
    branchObj.prompts = prompts;
    eng.plan = planObj;
    eng.branchTask = branchObj;
    acts.engineering = eng;
    d.activities = acts;
  });

  const addAgent = () => editDraft((d) => {
    const acts = asObj(d.activities);
    const eng = { ...asObj(acts.engineering) };
    const planObj = { ...asObj(eng.plan) };
    const branchObj = { ...asObj(eng.branchTask) };
    const agents = Array.isArray(planObj.agents) ? planObj.agents.map(str) : [];
    let n = agents.length + 1;
    let name = `task${n}`;
    while (agents.includes(name)) { n += 1; name = `task${n}`; }
    agents.push(name);
    planObj.agents = agents;
    const prompts = { ...asObj(branchObj.prompts) };
    prompts[name] = prompts.coder ?? prompts.tester ?? Object.values(prompts).map(str)[0] ?? '';
    branchObj.prompts = prompts;
    eng.plan = planObj;
    eng.branchTask = branchObj;
    acts.engineering = eng;
    d.activities = acts;
  });

  const removeAgent = (index: number) => editDraft((d) => {
    const acts = asObj(d.activities);
    const eng = { ...asObj(acts.engineering) };
    const planObj = { ...asObj(eng.plan) };
    const branchObj = { ...asObj(eng.branchTask) };
    const agents = Array.isArray(planObj.agents) ? planObj.agents.map(str) : [];
    const removed = agents.splice(index, 1)[0];
    planObj.agents = agents;
    const prompts = { ...asObj(branchObj.prompts) };
    if (removed) delete prompts[removed];
    branchObj.prompts = prompts;
    eng.plan = planObj;
    eng.branchTask = branchObj;
    acts.engineering = eng;
    d.activities = acts;
  });

  const renameMappingKey = (ruleKey: 'routeTriage' | 'routeAssess', oldKey: string, nextKey: string) => {
    if (oldKey === nextKey) return;
    setMapping(ruleKey, (mapping) => {
      const entries = Object.entries(mapping);
      const rebuilt: Obj = {};
      for (const [k, v] of entries) rebuilt[k === oldKey ? nextKey : k] = v;
      for (const k of Object.keys(mapping)) delete mapping[k];
      Object.assign(mapping, rebuilt);
    });
  };

  const switchMode = (next: Mode) => {
    if (next === mode) return;
    if (next === 'json') {
      setJsonText(JSON.stringify(draft, null, 2));
      setMode('json');
      setError(null);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(jsonText);
      if (!isObj(parsed)) throw new Error('Template must be a JSON object');
      setDraft(clone(parsed));
      setMode('form');
      setError(null);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(`Fix the JSON before switching tabs: ${message}`);
    }
  };

  const save = async () => {
    let parsed: unknown = draft;
    if (mode === 'json') {
      try {
        parsed = JSON.parse(jsonText);
      } catch (e) {
        setError(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(parsed);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    if (!onReset) return;
    setSaving(true);
    setError(null);
    try {
      await onReset();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const renderMapping = (ruleKey: 'routeTriage' | 'routeAssess', label: string) => {
    const rule = asObj(rules[ruleKey]);
    const mapping = asObj(rule.mapping);
    const entries = Object.entries(mapping);
    const options = [...new Set([...actionNames, ...entries.map(([, v]) => str(v)).filter(Boolean)])].sort();
    return (
      <section className="fk-tpl-card" key={ruleKey}>
        <div className="fk-tpl-card-head"><b>{label}</b><code>{ruleKey}</code></div>
        <div className="fk-tpl-grid2">
          <Field label="Fact path">
            <input value={str(rule.source)} onChange={(e) => setRule(ruleKey, (r) => { r.source = e.target.value; })} />
          </Field>
          <Field label="Rule type">
            <input value="route" disabled />
          </Field>
        </div>
        <div className="fk-tpl-mapping">
          <div className="fk-tpl-subhead">Output value → stage action</div>
          {entries.map(([key, value], index) => (
            <div className="fk-tpl-maprow" key={index}>
              <input
                aria-label={`${label} output value`}
                value={key}
                onChange={(e) => renameMappingKey(ruleKey, key, e.target.value)}
              />
              <span>→</span>
              <select
                aria-label={`${label} action for ${key}`}
                value={str(value)}
                onChange={(e) => setMapping(ruleKey, (m) => { m[key] = e.target.value; })}
              >
                {[...new Set([str(value), ...options])].filter(Boolean).map((action) => (
                  <option key={action} value={action}>{action}</option>
                ))}
              </select>
              <Button
                mini variant="quiet"
                disabled={entries.length <= 1}
                onClick={() => setMapping(ruleKey, (m) => { delete m[key]; })}
              >Remove</Button>
            </div>
          ))}
          <Button
            mini variant="quiet"
            onClick={() => setMapping(ruleKey, (m) => {
              let n = 1;
              while (Object.prototype.hasOwnProperty.call(m, `output${n}`)) n += 1;
              m[`output${n}`] = actionNames[0] ?? 'proceed';
            })}
          >Add mapping</Button>
        </div>
      </section>
    );
  };

  return (
    <aside className="fk-editor fk-template-editor">
      <div className="fk-editor-head">
        <b>{labels.editorTitle}</b>
        <Button mini variant="quiet" aria-label="Close editor" onClick={onClose}>×</Button>
      </div>
      <div className="fk-hint">
        Complete workflow template: stages/actions plus the activities (prompts,
        task types, model/limits) and routing rules. Saved edits apply to NEW runs only — existing runs keep their pinned template.
      </div>

      <div className="fk-tpl-tabs" role="tablist" aria-label="Template editor view">
        <button role="tab" aria-selected={mode === 'form'} className={mode === 'form' ? 'active' : ''} onClick={() => switchMode('form')}>
          Activities &amp; rules
        </button>
        <button role="tab" aria-selected={mode === 'json'} className={mode === 'json' ? 'active' : ''} onClick={() => switchMode('json')}>
          JSON (stages &amp; actions)
        </button>
      </div>

      {mode === 'json' ? (
        <>
          <div className="fk-hint">Edit the complete template JSON — stage topology, actions, activities/prompts and rules.</div>
          <textarea
            className="fk-tpl-json"
            value={jsonText}
            spellCheck={false}
            onChange={(e) => { setJsonText(e.target.value); setError(null); }}
          />
        </>
      ) : (
        <div className="fk-tpl-body">
          <section className="fk-tpl-card">
            <div className="fk-tpl-card-head"><b>Stages &amp; actions</b><span className="fk-tpl-hint">Edit topology in JSON</span></div>
            <div className="fk-tpl-stages">
              {stageRows.map((row) => (
                <div className="fk-tpl-stagerow" key={row.id}>
                  <code>{row.id}</code>
                  {row.final ? <span className="tag">final</span> : null}
                  <div className="fk-tpl-stage-entry">Entry: {row.entries.length ? row.entries.join(' → ') : '—'}</div>
                  <div className="fk-tpl-stage-actions">Actions: {row.actions.length ? row.actions.join(' · ') : '—'}</div>
                </div>
              ))}
              {globalActions && globalActions.length > 0 ? (
                <div className="fk-tpl-hint">Global actions: {globalActions.map((a) => `${a.name} → ${a.to}`).join(', ')}</div>
              ) : null}
            </div>
          </section>

          <h4 className="fk-tpl-heading">Activities</h4>
          <section className="fk-tpl-card">
            <div className="fk-tpl-card-head"><b>{str(triage.label) || 'Triage'}</b><code>triage</code></div>
            <CommonFields spec={triage} timePath="activities.triage.timeoutMs" includePrompt onChange={(f, v) => setActivity('triage', f, v)} />
            <PromptField label="Prompt" value={str(triage.prompt)} vars={BASE_VARS} onChange={(v) => setActivity('triage', 'prompt', v)} />
          </section>
          <section className="fk-tpl-card">
            <div className="fk-tpl-card-head"><b>{str(assess.label) || 'Assess readiness'}</b><code>assess_code</code></div>
            <CommonFields spec={assess} timePath="activities.assess_code.timeoutMs" includePrompt onChange={(f, v) => setActivity('assess_code', f, v)} />
            <Field label="Max assessment rounds">
              <input
                type="number" min={1} max={12} value={num(assess.maxRounds, 3)}
                onChange={(e) => setActivity('assess_code', 'maxRounds', Number(e.target.value))}
              />
            </Field>
            <PromptField label="Prompt" value={str(assess.prompt)} vars={ASSESS_VARS} onChange={(v) => setActivity('assess_code', 'prompt', v)} />
          </section>

          <section className="fk-tpl-card">
            <div className="fk-tpl-card-head"><b>{str(engineering.label) || 'Execute'}</b><code>engineering</code></div>
            <div className="fk-tpl-subhead">Planning activity</div>
            <CommonFields spec={plan} timePath="activities.engineering.plan.timeoutMs" includePrompt onChange={(f, v) => setEngineering('plan', f, v)} />
            <Field label="Max tasks">
              <input
                type="number" min={1} max={32} value={num(plan.maxTasks, 8)}
                onChange={(e) => setEngineering('plan', 'maxTasks', Number(e.target.value))}
              />
            </Field>
            <PromptField label="Plan prompt" value={str(plan.prompt)} vars={PLAN_VARS} onChange={(v) => setEngineering('plan', 'prompt', v)} />

            <div className="fk-tpl-subhead">Task types (branch agents)</div>
            {(Array.isArray(plan.agents) ? plan.agents.map(str) : []).map((agent, index) => (
              <div className="fk-tpl-agent" key={index}>
                <div className="fk-tpl-agent-head">
                  <Field label={`Task type ${index + 1}`}>
                    <input value={agent} onChange={(e) => renameAgent(index, e.target.value)} />
                  </Field>
                  <Button
                    mini variant="quiet"
                    disabled={(Array.isArray(plan.agents) ? plan.agents.length : 0) <= 1}
                    onClick={() => removeAgent(index)}
                  >Remove</Button>
                </div>
                <PromptField
                  label={`${agent || 'Task'} prompt`}
                  value={str(asObj(branchTask.prompts)[agent])}
                  vars={BRANCH_VARS}
                  rows={9}
                  onChange={(v) => setBranchPrompts((prompts) => { prompts[agent] = v; })}
                />
              </div>
            ))}
            <Button mini variant="quiet" onClick={addAgent}>Add task type</Button>
            <div className="fk-tpl-subhead">Branch task runtime</div>
            <CommonFields spec={branchTask} timePath="activities.engineering.branchTask.timeoutMs" includePrompt={false} onChange={(f, v) => setEngineering('branchTask', f, v)} />

            <div className="fk-tpl-subhead">Synthesis activity</div>
            <CommonFields spec={synthesize} timePath="activities.engineering.synthesize.timeoutMs" includePrompt onChange={(f, v) => setEngineering('synthesize', f, v)} />
            <PromptField label="Synthesis prompt" value={str(synthesize.prompt)} vars={SYNTH_VARS} onChange={(v) => setEngineering('synthesize', 'prompt', v)} />
          </section>

          <h4 className="fk-tpl-heading">Routing rules</h4>
          {renderMapping('routeTriage', 'Triage route')}
          {renderMapping('routeAssess', 'Assessment route')}
          <section className="fk-tpl-card">
            <div className="fk-tpl-card-head"><b>{str(asObj(rules.allTasksCompleted).label) || 'All tasks completed'}</b><code>allTasksCompleted</code></div>
            <div className="fk-tpl-grid2">
              <Field label="Success action">
                <select
                  value={str(asObj(rules.allTasksCompleted).success)}
                  onChange={(e) => setRule('allTasksCompleted', (r) => { r.success = e.target.value; })}
                >
                  {[...new Set([str(asObj(rules.allTasksCompleted).success), ...actionNames])].filter(Boolean).map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
              </Field>
              <Field label="Failure action">
                <select
                  value={str(asObj(rules.allTasksCompleted).failure)}
                  onChange={(e) => setRule('allTasksCompleted', (r) => { r.failure = e.target.value; })}
                >
                  {[...new Set([str(asObj(rules.allTasksCompleted).failure), ...actionNames])].filter(Boolean).map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
              </Field>
            </div>
            <div className="fk-tpl-hint">An empty task set fails closed with the failure action.</div>
          </section>
        </div>
      )}

      {error ? <div className="fk-editor-error" role="alert">{error}</div> : null}
      <div className="fk-editor-actions">
        <Button mini variant="primary" disabled={saving} onClick={() => void save()}>{labels.save}</Button>
        <Button mini variant="quiet" onClick={onClose}>{labels.cancel}</Button>
        {onReset ? <Button mini variant="quiet" disabled={saving} onClick={() => void reset()}>{labels.resetDefault}</Button> : null}
      </div>
    </aside>
  );
}
