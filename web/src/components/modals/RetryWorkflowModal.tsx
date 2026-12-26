// Responsibility: retry a failed FlowKit workflow card with an editable
// requirement — prefilled title + split requirement fields parsed from the
// existing card description, submitted as a new run linked to the same card.
import { useEffect, useState } from 'react';
import { Modal } from '../Modal';
import { Button } from '../Button';
import { useUi } from '../../store/ui';
import { useProjection } from '../../store/projection';
import { getCard, startWorkflow, type CardDetail } from '../../api/client';
// @ts-expect-error pure helper ships no type declarations (allowJs is off by design)
import { WORKFLOW_REQUIREMENT_FIELDS, WORKFLOW_CONSTRAINTS_FIELD, composeWorkflowDescription, missingWorkflowRequirement, parseRetryRequirement } from './workflowRequirement.mjs';

type RetryDraft = Record<'title' | 'what' | 'expected' | 'criteria' | 'constraints' | 'notes', string>;
const retryDrafts = new Map<string, RetryDraft>();

type RetryModalProps = { pid: string; cardId: string | null; onClose: () => void };

export function RetryWorkflowModal({ pid, cardId, onClose }: RetryModalProps) {
  return cardId ? <LoadRetryCard key={JSON.stringify([pid, cardId])} pid={pid} cardId={cardId} onClose={onClose} /> : null;
}

function LoadRetryCard({ pid, cardId, onClose }: RetryModalProps & { cardId: string }) {
  const [card, setCard] = useState<CardDetail | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    void getCard(cardId).then((detail) => {
      if (detail.id !== cardId || (detail.project_id && detail.project_id !== pid)) throw new Error('Card does not match this project.');
      if (alive) setCard(detail);
    }).catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, [pid, cardId]);

  return (
    <Modal open onClose={onClose}>
      <h3>Retry workflow</h3>
      {card ? <RetryWorkflowForm pid={pid} card={card} onClose={onClose} /> : (
        <p role={error ? 'alert' : 'status'}>{error ? `Could not load saved card details: ${error}` : 'Loading saved card details…'}</p>
      )}
    </Modal>
  );
}

function RetryWorkflowForm({ pid, card, onClose }: { pid: string; card: CardDetail; onClose: () => void }) {
  const toast = useUi((s) => s.toast);
  const localMode = useProjection((s) => s.localMode);
  const projectPath = useProjection((s) => s.projects[pid]?.path ?? '');
  const [confirmedPath, setConfirmedPath] = useState('');
  const confirmLocal = Boolean(projectPath && confirmedPath === projectPath);

  const draftKey = JSON.stringify([pid, card.id, card.workflow?.run_id]);
  const [draft, setDraft] = useState<RetryDraft>(() => retryDrafts.get(draftKey) ?? {
    title: card.title,
    ...parseRetryRequirement(card.description),
  });
  const { title, what, expected, criteria, constraints, notes } = draft;
  const [submitError, setSubmitError] = useState('');
  const [busy, setBusy] = useState(false);

  const edit = (field: keyof RetryDraft, value: string) => {
    const next = { ...draft, [field]: value };
    retryDrafts.set(draftKey, next);
    setDraft(next);
  };
  const missing: string[] = missingWorkflowRequirement(draft);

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
      retryDrafts.delete(draftKey);
      setBusy(false);
      onClose();
      toast('Workflow retry started: the updated requirement is running in the background');
      const projection = useProjection.getState();
      void projection.loadProject(pid).then(() => projection.loadCard(result.card_id));
      useUi.getState().openDetail(result.card_id);
    } catch (e) {
      setBusy(false);
      setSubmitError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      {!card.description?.trim() ? <p role="status">This card was created without saved requirement details. Its goal has been restored; add the missing details below before retrying.</p> : null}
      <div className="field">
        <label>Goal</label>
        <input
          autoFocus
          value={title}
          onChange={(e) => edit('title', e.target.value)}
          placeholder="Describe the requirement/defect in one sentence"
        />
      </div>
      {WORKFLOW_REQUIREMENT_FIELDS.map((field: { key: 'what' | 'expected' | 'criteria'; label: string; placeholder: string }) => (
        <div className="field" key={field.key}>
          <label>{field.label}</label>
          <textarea
            rows={2}
            value={draft[field.key]}
            onChange={(e) => edit(field.key, e.target.value)}
            placeholder={field.placeholder}
          />
        </div>
      ))}
      <div className="field">
        <label>{WORKFLOW_CONSTRAINTS_FIELD.label}</label>
        <textarea
          rows={2}
          value={constraints}
          onChange={(e) => edit('constraints', e.target.value)}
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
        <textarea rows={2} value={notes} onChange={(e) => edit('notes', e.target.value)} placeholder="Optional" />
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
        <Button variant="quiet" disabled={busy} onClick={onClose}>Close</Button>
        <Button variant="primary" disabled={!canSubmit} onClick={submit}>Retry workflow</Button>
      </div>
    </>
  );
}
