// Responsibility: new-card modal (M2.3, O1=B) —— card = asset: goal (one sentence) + type (requirement/defect/task) +
// requirement description (card description) + milestone (attribute, P1 filtering) + notes + preset profile (three-axis combination) +
// dependencies (target contract taskgraph: cards that must be completed before this one).
// POST /api/projects/:pid/cards {title, description, kind, milestone, preset_id, deps}: creating a card automatically runs its first execution.
import { useEffect, useState } from 'react';
import { Modal } from '../Modal';
import { Button } from '../Button';
import { useUi } from '../../store/ui';
import { useProjection, cardStatus, latestExecution, isPeakHour } from '../../store/projection';
import { listProfiles, MODE_LABEL, SETTING_LABEL, APPROVAL_LABEL, SANDBOX_LABEL, startWorkflow, type Profile } from '../../api/client';
import { StatusPill } from '../StatusPill';
// @ts-expect-error pure helper ships no type declarations (allowJs is off by design)
import { WORKFLOW_REQUIREMENT_FIELDS, WORKFLOW_CONSTRAINTS_FIELD, missingWorkflowRequirement, composeWorkflowDescription } from './workflowRequirement.mjs';

const KINDS: { value: string; label: string }[] = [
  { value: 'requirement', label: 'Requirement' },
  { value: 'bug', label: 'Defect' },
  { value: 'task', label: 'Task' },
];

/** Engine choice (plan Task 7): dsh is the default card engine; flowkit runs the pinned FlowKit workflow. */
const ENGINES: { value: 'dsh' | 'flowkit'; label: string }[] = [
  { value: 'dsh', label: 'DSH' },
  { value: 'flowkit', label: 'FlowKit workflow' },
];

interface NewTaskModalProps {
  /** Optional controlled open state (Board goal intake opens its own prefilled instance). */
  open?: boolean;
  onClose?: () => void;
  initialTitle?: string;
  initialDescription?: string;
}

export function NewTaskModal({
  open: openProp,
  onClose,
  initialTitle,
  initialDescription,
}: NewTaskModalProps = {}) {
  const storeOpen = useUi((s) => s.newTaskOpen);
  const setStoreOpen = useUi((s) => s.setNewTaskOpen);
  const open = openProp ?? storeOpen;
  const pid = useUi((s) => s.pid);
  const toast = useUi((s) => s.toast);
  const createCard = useProjection((s) => s.createCard);
  const localMode = useProjection((s) => s.localMode);
  const projectPath = useProjection((s) => (pid ? s.projects[pid]?.path ?? '' : ''));

  const [title, setTitle] = useState('');
  const [kind, setKind] = useState('task');
  const [engine, setEngine] = useState<'dsh' | 'flowkit'>('dsh'); // plan Task 7: dsh default unchanged
  const [submitError, setSubmitError] = useState('');
  const [presetId, setPresetId] = useState('');
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [description, setDescription] = useState('');
  const [wfWhat, setWfWhat] = useState('');
  const [wfExpected, setWfExpected] = useState('');
  const [wfCriteria, setWfCriteria] = useState('');
  const [wfConstraints, setWfConstraints] = useState('');
  const wfValues: Record<string, string> = { what: wfWhat, expected: wfExpected, criteria: wfCriteria, constraints: wfConstraints };
  const wfSetters: Record<string, (v: string) => void> = { what: setWfWhat, expected: setWfExpected, criteria: setWfCriteria, constraints: setWfConstraints };
  const wfMissing: string[] = engine === 'flowkit'
    ? missingWorkflowRequirement({ what: wfWhat, expected: wfExpected, criteria: wfCriteria })
    : [];
  const [milestone, setMilestone] = useState('');
  const [note, setNote] = useState('');
  const [depIds, setDepIds] = useState<string[]>([]);
  const [calibrate, setCalibrate] = useState(false);
  const [confirmLocal, setConfirmLocal] = useState(false);
  const [budget, setBudget] = useState('');
  const [busy, setBusy] = useState(false);
  const peak = isPeakHour();
  const cards = useProjection((s) => (pid ? s.cards[pid] || {} : {}));
  // Completed cards don't block starting; checking them has no scheduling meaning, so they are left out of the list.
  const depOptions = Object.values(cards)
    .filter((c) => { const st = cardStatus(c); return st !== 'Done' && st !== 'Cancelled'; })
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  // §2.1 scheduling gate: if a selected dependency is unfinished → the card will be "waiting on upstream" and won't run automatically (it starts automatically once unblocked)
  const hasUnmetDep = depIds.some((d) => {
    const dc = cards[d];
    const le = dc ? latestExecution(dc) : null;
    return !le || cardStatus(dc) !== 'Done';
  });

  // Load the project's profiles when opening (the default is pre-selected —— visible to the user, §2.6 "pre-filled at card creation")
  useEffect(() => {
    if (!open) return;
    setConfirmLocal(false);
    setEngine('dsh'); // every open starts on the default engine (existing behavior unchanged)
    setSubmitError('');
    if (initialTitle !== undefined) setTitle(initialTitle);
    if (initialDescription !== undefined) setDescription(initialDescription);
  }, [open, initialTitle, initialDescription]);

  const closeModal = () => {
    if (onClose) onClose();
    else setStoreOpen(false);
  };

  useEffect(() => {
    if (!open || !pid) return;
    void listProfiles(pid).then((ps) => {
      setProfiles(ps);
      const def = ps.find((p) => p.is_default);
      setPresetId(def ? def.id : '');
    }).catch(() => setProfiles([]));
  }, [open, pid]);

  /** Shared post-success reset: close the modal and clear the draft. */
  const resetDraft = () => {
    closeModal();
    setTitle('');
    setKind('task');
    setDescription('');
    setMilestone('');
    setNote('');
    setDepIds([]);
    setCalibrate(false);
    setBudget('');
    setWfWhat('');
    setWfExpected('');
    setWfCriteria('');
    setWfConstraints('');
    setSubmitError('');
  };

  const submit = async () => {
    if (!pid || !title.trim() || busy || (localMode && !confirmLocal)) return;
    if (engine === 'flowkit' && wfMissing.length > 0) {
      setSubmitError(`A FlowKit workflow needs these required fields: ${wfMissing.join(', ')}`);
      return;
    }
    setBusy(true);
    // Notes are merged into the description (first context; card = asset, description = requirement description)
    const baseDescription = engine === 'flowkit'
      ? composeWorkflowDescription({ what: wfWhat, expected: wfExpected, criteria: wfCriteria, constraints: wfConstraints })
      : description.trim();
    const desc = note.trim() ? (baseDescription ? `${baseDescription}

Notes: ${note.trim()}` : `Notes: ${note.trim()}`) : baseDescription;
    if (engine === 'flowkit') {
      // FlowKit branch (plan Task 7): only after the existing local-mode confirmation rule.
      // The draft is preserved on failure and the server error is shown inline.
      try {
        const r = await startWorkflow(pid, {
          title: title.trim(),
          description: desc || undefined,
          confirm_local: localMode ? confirmLocal : undefined,
        });
        setBusy(false);
        resetDraft();
        toast('Workflow started: the FlowKit engine runs triage → assess → plan → branch tasks in the background');
        void useProjection.getState().loadProject(pid);
        void useProjection.getState().loadCard(r.card_id);
        useUi.getState().openDetail(r.card_id); // close modal → open/links the workflow card
      } catch (e) {
        setBusy(false);
        setSubmitError(e instanceof Error ? e.message : String(e)); // draft preserved
      }
      return;
    }
    const cardId = await createCard(pid, {
      title: title.trim(),
      description: desc,
      kind,
      milestone: milestone.trim() || undefined,
      preset: presetId || undefined,
      deps: depIds.length ? depIds : undefined,
      calibrate: localMode ? false : (calibrate || undefined),
      budget: budget.trim() && Number(budget) > 0 ? Number(budget) : undefined,
      confirm_local: localMode ? confirmLocal : undefined,
    });
    setBusy(false);
    if (cardId) {
      toast(localMode ? 'Card created; running directly in the original local directory (no sandbox)' : (calibrate ? 'Card created; running requirement calibration first (AI proposes acceptance criteria → you confirm → then it runs)' : 'Card created; the engine runs its first execution automatically'));
      closeModal();
      setTitle('');
      setKind('task');
      setDescription('');
      setMilestone('');
      setNote('');
      setDepIds([]);
      setCalibrate(false);
      setBudget('');
      setWfWhat('');
      setWfExpected('');
      setWfCriteria('');
      setWfConstraints('');
    } else {
      toast('Creation failed, see the error banner');
    }
  };

  return (
    <Modal open={open} onClose={closeModal}>
      <h3>New card (asset)</h3>
      <div className="field">
        <label>Goal</label>
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Describe the requirement/defect in one sentence"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) submit(); }}
        />
      </div>
      <div className="field">
        <label>Type</label>
        <div className="kind-opts">
          {KINDS.map((k) => (
            <span
              key={k.value}
              className={'kind-opt' + (kind === k.value ? ' active' : '')}
              onClick={() => setKind(k.value)}
            >{k.label}</span>
          ))}
        </div>
      </div>
      <div className="field">
        <label>Engine</label>
        <div className="kind-opts">
          {ENGINES.map((e) => (
            <span
              key={e.value}
              className={'kind-opt' + (engine === e.value ? ' active' : '')}
              onClick={() => { setEngine(e.value); setSubmitError(''); }}
            >{e.label}</span>
          ))}
        </div>
        <div className="ph-hint2" style={{ marginTop: 4 }}>
          {engine === 'flowkit'
            ? 'Runs the pinned FlowKit engineering workflow (triage → assess → plan → branch tasks → synthesis). Preset / upstream / budget apply to the DSH engine only.'
            : 'Default engine: creates a card whose first execution runs automatically.'}
        </div>
      </div>
      {engine === 'dsh' ? (<>
      <div className="field">
        <label>Milestone (optional · P1 filter dimension; the attribute is stored now)</label>
        <input
          value={milestone}
          onChange={(e) => setMilestone(e.target.value)}
          placeholder="e.g. v0.2"
        />
      </div>
      <div className="field">
        <label>Preset profile (three-axis combination · policy is visible)</label>
        <select value={presetId} onChange={(e) => setPresetId(e.target.value)}>
          {profiles.map((p) => (
            <option key={p.id} value={p.id} title={`${MODE_LABEL[p.mode]} · ${SETTING_LABEL[p.setting]} · ${APPROVAL_LABEL[p.approval]} · sandbox ${SANDBOX_LABEL[p.sandbox]}`}>
              {p.name}{p.is_default ? ' (default)' : ''}
            </option>
          ))}
        </select>
        <div className="ph-hint2" style={{ marginTop: 4 }}>Preset = collaboration mode × execution setting × approval posture · sandbox (hover an option for details; snapshotted when the execution starts and not changed).</div>
      </div>
      <div className="field">
        <label>Upstream (optional · which cards must finish before this one starts)</label>
        {depOptions.length === 0 ? (
          <div className="ph-hint2" style={{ padding: '6px 0' }}>
            {Object.keys(cards).length === 0
              ? 'The project has no cards yet —— create one first so later cards can wait on it.'
              : 'All existing cards are done; there is no upstream to wait on.'}
          </div>
        ) : (
          <div className="dep-pick">
            {depOptions.map((c) => {
              const st = cardStatus(c);
              const checked = depIds.includes(c.id);
              const name = (c.title || '').trim() || 'Untitled';
              const kind = KINDS.find((k) => k.value === c.kind)?.label ?? c.kind ?? 'Task';
              const blurb = (c.description || '').replace(/\s+/g, ' ').trim();
              return (
                <div
                  key={c.id}
                  className={'dep-pick-row' + (checked ? ' on' : '')}
                  onClick={() => setDepIds((prev) => (checked ? prev.filter((d) => d !== c.id) : [...prev, c.id]))}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    readOnly
                    tabIndex={-1}
                  />
                  <span className="dep-pick-text">
                    {name}
                    {c.milestone ? <span className="milestone-chip">{c.milestone}</span> : null}
                    <span className="dep-pick-meta"> · {kind}{blurb ? ` · ${blurb}` : ''}</span>
                  </span>
                  <StatusPill status={st as never} />
                </div>
              );
            })}
          </div>
        )}
        {hasUnmetDep ? (
          <div className="ph-hint2" style={{ marginTop: 4, color: 'var(--yellow)' }}>
            ⏳ A selected dependency is unfinished —— the card will be "waiting on upstream" and won't run automatically; it starts automatically when the upstream completes.
          </div>
        ) : null}
      </div>
      </>) : null}
      {engine === 'flowkit' ? (
        <>
          {WORKFLOW_REQUIREMENT_FIELDS.map((field: { key: string; label: string; placeholder: string }) => (
            <div className="field" key={field.key}>
              <label>{field.label} (required)</label>
              <textarea
                rows={2}
                value={wfValues[field.key] ?? ''}
                onChange={(e) => wfSetters[field.key]?.(e.target.value)}
                placeholder={field.placeholder}
              />
            </div>
          ))}
          <div className="field">
            <label>{WORKFLOW_CONSTRAINTS_FIELD.label}</label>
            <textarea
              rows={2}
              value={wfConstraints}
              onChange={(e) => setWfConstraints(e.target.value)}
              placeholder={WORKFLOW_CONSTRAINTS_FIELD.placeholder}
            />
          </div>
          {wfMissing.length > 0 ? (
            <div className="ph-hint2" style={{ marginTop: 4, color: 'var(--yellow)' }}>
              ⚠ Required for a FlowKit workflow: {wfMissing.join(', ')} — triage rejects a card without a concrete requirement.
            </div>
          ) : null}
        </>
      ) : (
        <div className="field">
          <label>Requirement description</label>
          <textarea
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Optional: acceptance criteria / constraints / context (check calibration below to have the AI propose acceptance criteria)"
          />
        </div>
      )}
      {!localMode && engine === 'dsh' ? <label className="calibrate-opt" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, margin: '4px 0 10px', cursor: 'pointer' }}>
        <input type="checkbox" checked={calibrate} onChange={(e) => setCalibrate(e.target.checked)} />
        <span>Calibrate the requirement first (D1.7): the AI explores and proposes acceptance criteria → you confirm → written back automatically → then it runs</span>
      </label> : null}
      {localMode ? (
        <div className="local-confirm" style={{ border: '1px solid var(--yellow)', borderRadius: 8, padding: 10, margin: '8px 0 10px', fontSize: 12.5 }}>
          <strong>Local · no sandbox</strong>
          <p style={{ margin: '6px 0' }}>This run writes directly to the original directory, not a copy. There is no sandbox isolation; run tests manually.</p>
          <code style={{ display: 'block', margin: '6px 0', wordBreak: 'break-all' }}>{projectPath || 'Resolved project path unavailable'}</code>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={confirmLocal} onChange={(e) => setConfirmLocal(e.target.checked)} />
            <span>I confirm the resolved folder above is the original local directory I want edited.</span>
          </label>
        </div>
      ) : null}
      {engine === 'dsh' ? (<>
      <div className="field">
        <label>Execution budget ¥ (optional · opt-in budget gate; overspending suspends it awaiting approval)</label>
        <input
          type="number" min="0" step="0.1"
          value={budget}
          onChange={(e) => setBudget(e.target.value)}
          placeholder="e.g. 1 (¥) —— overspend → Waiting{cost}; approve = accept the cost / reject = stop"
        />
        {peak ? (
          <div className="ph-hint2" style={{ marginTop: 4, color: 'var(--yellow)' }}>
            ⏰ It is currently peak hours (Beijing 9-12 / 14-18) —— cost ×2. If it isn't urgent, wait for off-peak hours.
          </div>
        ) : null}
      </div>
      </>) : null}
      <div className="field">
        <label>Notes (used as the first execution context)</label>
        <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
      </div>
      {submitError ? (
        <div className="ph-hint2" style={{ border: '1px solid var(--red, #d33)', borderRadius: 8, padding: 8, margin: '8px 0 10px', fontSize: 12.5, color: 'var(--red, #d33)', wordBreak: 'break-word' }}>
          ⚠ Workflow start failed: {submitError} —— the draft above is preserved; fix and retry.
        </div>
      ) : null}
      <div className="modal-actions">
        <Button variant="quiet" onClick={closeModal}>Cancel</Button>
        <Button variant="primary" disabled={!title.trim() || busy || (localMode && !confirmLocal) || (engine === 'flowkit' && wfMissing.length > 0)} onClick={submit}>{engine === 'flowkit' ? 'Start workflow' : (localMode ? 'Confirm and run locally' : 'Create and run')}</Button>
      </div>
    </Modal>
  );
}
