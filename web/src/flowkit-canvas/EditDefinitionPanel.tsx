// Responsibility: EditDefinitionPanel —— the generic JSON definition side panel
// of the FlowKit canvas (web/src/flowkit-canvas/). Presentational + local draft
// state only: no API, no store, no Deepkode imports. Save validates the parsed
// JSON locally with schema.mjs (structural), then delegates to the host
// onSaveDefinition callback — host/server validation errors remain
// authoritative and are surfaced in the panel. Reset default delegates to
// onResetDefinition.
import { useState } from 'react';
import type { ReactNode } from 'react';
// @ts-expect-error pure .mjs module ships no type declarations (allowJs is off by design)
import { validateFlowDefinitionStructure } from './schema.mjs';
import { Button } from '../components/Button';

export interface FlowGlobalAction {
  name: string;
  to: string;
  [k: string]: unknown;
}

export interface EditDefinitionPanelProps {
  definition: unknown;
  labels: {
    editorTitle: string;
    hint: string;
    save: string;
    cancel: string;
    resetDefault: string;
  };
  globalActions?: FlowGlobalAction[];
  onClose: () => void;
  onSave: (definition: unknown) => Promise<void> | void;
  onReset?: () => Promise<void> | void;
  onValidationError?: (message: string) => void;
}

export function EditDefinitionPanel({
  definition,
  labels,
  globalActions,
  onClose,
  onSave,
  onReset,
  onValidationError,
}: EditDefinitionPanelProps): ReactNode {
  const [draft, setDraft] = useState(() => JSON.stringify(definition ?? {}, null, 2));
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch (e) {
      setError(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    try {
      validateFlowDefinitionStructure(parsed);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      onValidationError?.(message);
      return;
    }
    try {
      await onSave(parsed);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const reset = async () => {
    if (!onReset) return;
    try {
      await onReset();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <aside className="fk-editor">
      <div className="fk-editor-head">
        <b>{labels.editorTitle}</b>
        <Button mini variant="quiet" aria-label="Close editor" onClick={onClose}>×</Button>
      </div>
      <div className="fk-hint">{labels.hint}</div>
      {globalActions && globalActions.length > 0 ? (
        <div className="fk-hint">
          Global actions: {globalActions.map((a) => `${a.name} → ${a.to}`).join(', ')}
        </div>
      ) : null}
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        spellCheck={false}
      />
      {error ? <div className="fk-editor-error">{error}</div> : null}
      <div className="fk-editor-actions">
        <Button mini variant="primary" onClick={() => void save()}>{labels.save}</Button>
        <Button mini variant="quiet" onClick={onClose}>{labels.cancel}</Button>
        {onReset ? <Button mini variant="quiet" onClick={() => void reset()}>{labels.resetDefault}</Button> : null}
      </div>
    </aside>
  );
}
