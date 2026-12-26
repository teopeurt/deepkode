// Responsibility: retry a failed FlowKit workflow card with an editable
// requirement — prefilled title + split requirement fields parsed from the
// existing card description, submitted as a new run linked to the same card.
import { useEffect, useState } from 'react';
import { Modal } from '../Modal';
import { Button } from '../Button';
import { useUi } from '../../store/ui';
import { useProjection } from '../../store/projection';
import { startWorkflow } from '../../api/client';
// @ts-expect-error pure helper ships no type declarations (allowJs is off by design)
import { WORKFLOW_REQUIREMENT_FIELDS, WORKFLOW_CONSTRAINTS_FIELD, composeWorkflowDescription, missingWorkflowRequirement, parseWorkflowRequirement } from './workflowRequirement.mjs';

export interface RetryWorkflowCard {
  id: string;
  title: string;
  description?: string;
}

export function RetryWorkflowModal({
  pid,
  card,
  onClose,
}: {
  pid: string;
  card: RetryWorkflowCard | null;
  onClose: () => void;
}) {
  const toast = useUi((s) => s.toast);
  const localMode = useProjection((s) => s.localMode);
  const projectPath = useProjection((s) => s.projects[pid]?.path ?? '');
  const [confirmedPath, setConfirmedPath] = useState('');
  const confirmLocal = Boolean(projectPath && confirmedPath === projectPath);

  const [title, setTitle] = useState('');
  const [what, setWhat] = useState('');
  const [expected, setExpected] = useState('');
  const [criteria, setCriteria] = useState('');
  const [constraints, setConstraints] = useState('');
  const [notes, setNotes] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [busy, setBusy] = useState(false);

  const values: Record<string, string> = { what, expected, criteria, constraints };
  const setters: Record<string, (v: string) => void> = {
    what: setWhat,
    expected: setExpected,
    criteria: setCriteria,
    constraints: setConstraints,
  };
  const missing: string[] = missingWorkflowRequirement({ what, expected, criteria });

  useEffect(() => {
    if (!card) return;
    const parsed = parseWorkflowRequirement(card.description ?? '');
    setTitle(card.title ?? '');
    setWhat(parsed.what ?? '');
    setExpected(parsed.expected ?? '');
    setCriteria(parsed.criteria ?? '');
    setConstraints(parsed.constraints ?? '');
    setNotes('');
    setConfirmedPath('');
    setSubmitError('');
    setBusy(false);
    // Prefill once per opened card id; later projection refreshes must not wipe edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card?.id]);

  const composed = composeWorkflowDescription({ what, expected, criteria, constraints });
  const description = notes.trim()
    ? (composed ? `${composed}\n\nNotes: ${notes.trim()}` : `Notes: ${notes.trim()}`)
    : composed;
  const canSubmit = Boolean(card && pid && title.trim() && missing.length === 0 && !busy && (!localMode || confirmLocal));

  const submit = async () => {
    if (!card || !pid || !canSubmit) return;
    setBusy(true);
    try {
      const result = await startWorkflow(pid, {
        card_id: card.id,
        title: title.trim(),
        description,
        confirm_local: localMode ? confirmLocal : undefined,
      });
      setBusy(false);
      onClose();
      toast('Workflow retry started: the updated requirement is running in the background');
      void useProjection.getState().loadProject(pid);
      void useProjection.getState().loadCard(result.card_id || card.id);
      useUi.getState().openDetail(result.card_id || card.id);
    } catch (e) {
      setBusy(false);
      setSubmitError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Modal open={Boolean(card)} onClose={onClose}>
      <h3>Retry workflow</h3>
      <div className="field">
        <label>Goal</label>
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Describe the requirement/defect in one sentence"
        />
      </div>
      {WORKFLOW_REQUIREMENT_FIELDS.map((field: { key: string; label: string; placeholder: string }) => (
        <div className="field" key={field.key}>
          <label>{field.label}</label>
          <textarea
            rows={2}
            value={values[field.key] ?? ''}
            onChange={(e) => setters[field.key]?.(e.target.value)}
            placeholder={field.placeholder}
          />
        </div>
      ))}
      <div className="field">
        <label>{WORKFLOW_CONSTRAINTS_FIELD.label}</label>
        <textarea
          rows={2}
          value={constraints}
          onChange={(e) => setConstraints(e.target.value)}
          placeholder={WORKFLOW_CONSTRAINTS_FIELD.placeholder}
        />
      </div>
      {missing.length > 0 ? (
        <div className="ph-hint2" style={{ marginTop: 4, color: 'var(--yellow)' }}>
          ⚠ Not filled yet: {missing.join(', ')} — describe them for a stronger triage requirement.
        </div>
      ) : null}
      <div className="field">
        <label>Notes (optional · appended to the requirement)</label>
        <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" />
      </div>
      {localMode ? (
        <div className="field">
          <strong>Local · no sandbox</strong>
          <p>This retry can edit the original directory: <code>{projectPath || 'Project path unavailable'}</code>.</p>
          <label>
            <input type="checkbox" checked={confirmLocal} disabled={!projectPath} onChange={(e) => setConfirmedPath(e.target.checked ? projectPath : '')} />
            I confirm this is the original directory I want edited.
          </label>
        </div>
      ) : null}
      {submitError ? (
        <div className="ph-hint2" style={{ border: '1px solid var(--red, #d33)', borderRadius: 8, padding: 8, margin: '8px 0 10px', fontSize: 12.5, color: 'var(--red, #d33)', wordBreak: 'break-word' }}>
          ⚠ Retry failed: {submitError} —— the draft above is preserved; fix and retry.
        </div>
      ) : null}
      <div className="modal-actions">
        <Button variant="quiet" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={!canSubmit} onClick={submit}>Retry workflow</Button>
      </div>
    </Modal>
  );
}
