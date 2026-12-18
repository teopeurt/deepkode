// Responsibility: server-backed per-session model selection state.
// The confirmed selection comes only from GET/PUT /api/sessions/:sid/model; a task's effective/default model is never
// treated as a confirmed selection. Every async result is guarded by request id + sid so late responses cannot leak
// across session switches or overwrite a newer write. A failed PUT leaves the previously committed selection intact.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiRequestError,
  getSessionModel,
  listModels,
  putSessionModel,
  type ModelOption,
  type ModelSelection,
} from '../api/client';

function describeError(err: unknown, kind: 'models' | 'load' | 'save'): string {
  const subject = kind === 'models' ? 'models' : kind === 'load' ? 'session model' : 'model selection';
  if (err instanceof ApiRequestError) {
    if (kind === 'models') {
      if (err.status === 404) return 'Models endpoint not found (404).';
      return `Could not load models (${err.status}).`;
    }
    if (err.status === 404) return 'Session not found (404). It may have been removed.';
    if (err.status === 400) return 'Model not supported (400).';
    if (err.status === 409) return 'Session is not live (409). Model can only be changed while the session is live.';
    return `Could not ${kind === 'load' ? 'load' : 'save'} ${subject} (${err.status}).`;
  }
  const msg = err instanceof Error && err.message ? err.message : 'Network error';
  return `Could not ${kind === 'load' ? 'load' : kind === 'save' ? 'save' : 'load'} ${subject}: ${msg}`;
}

interface ConfirmedState {
  sid: string | null;
  selected: ModelSelection | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

const EMPTY_CONFIRMED: ConfirmedState = { sid: null, selected: null, loaded: false, loading: false, error: null };

export interface SessionModelController {
  /** Provider/model routes from GET /api/models */
  models: ModelOption[];
  modelsLoading: boolean;
  modelsError: string | null;
  reloadModels: () => void;

  /** Confirmed session selection; null means the session has no explicit selection (not a default guess) */
  selected: ModelSelection | null;
  selectedLoaded: boolean;
  selectedLoading: boolean;
  selectedError: string | null;

  /** PUT in flight / last PUT failed (prior committed selection is kept on failure) */
  saving: boolean;
  saveError: string | null;

  /** Commit a provider/model selection for the current session */
  selectModel: (choice: ModelSelection) => void;
  /** Retry the last failed operation (save, then selection load, then models) */
  retry: () => void;
}

export function useSessionModel(
  sid: string | null,
  options?: { onCommitted?: (selection: ModelSelection) => void },
): SessionModelController {
  const onCommittedRef = useRef(options?.onCommitted);
  onCommittedRef.current = options?.onCommitted;

  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const modelsReqRef = useRef(0);

  const [confirmed, setConfirmed] = useState<ConfirmedState>(EMPTY_CONFIRMED);
  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;
  const selectionReqRef = useRef(0);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [retryTarget, setRetryTarget] = useState<ModelSelection | null>(null);
  const saveReqRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const activeSidRef = useRef<string | null>(sid);
  activeSidRef.current = sid;

  const loadModels = useCallback(() => {
    const reqId = ++modelsReqRef.current;
    setModelsLoading(true);
    setModelsError(null);
    listModels()
      .then((list) => {
        if (modelsReqRef.current !== reqId) return;
        setModels(list);
        setModelsLoading(false);
      })
      .catch((err) => {
        if (modelsReqRef.current !== reqId) return;
        setModelsLoading(false);
        setModelsError(describeError(err, 'models'));
      });
  }, []);

  useEffect(() => {
    loadModels();
    return () => { modelsReqRef.current++; };
  }, [loadModels]);

  const loadSelection = useCallback((targetSid: string) => {
    const reqId = ++selectionReqRef.current;
    setConfirmed((prev) => {
      const keep = prev.sid === targetSid && prev.loaded;
      return {
        sid: targetSid,
        selected: keep ? prev.selected : null,
        loaded: keep,
        loading: true,
        error: null,
      };
    });
    getSessionModel(targetSid)
      .then((selected) => {
        if (selectionReqRef.current !== reqId || activeSidRef.current !== targetSid) return;
        setConfirmed({ sid: targetSid, selected, loaded: true, loading: false, error: null });
      })
      .catch((err) => {
        if (selectionReqRef.current !== reqId || activeSidRef.current !== targetSid) return;
        setConfirmed((prev) => {
          const keep = prev.sid === targetSid && prev.loaded;
          return {
            sid: targetSid,
            selected: keep ? prev.selected : null,
            loaded: keep,
            loading: false,
            error: describeError(err, 'load'),
          };
        });
      });
  }, []);

  // Session change: drop transient save state and invalidate every in-flight request from the old session.
  useEffect(() => {
    saveReqRef.current++;
    saveInFlightRef.current = false;
    setSaving(false);
    setSaveError(null);
    setRetryTarget(null);
    selectionReqRef.current++;

    if (!sid) {
      setConfirmed(EMPTY_CONFIRMED);
      return;
    }
    loadSelection(sid);
    return () => {
      // Invalidate late responses on change/unmount so they cannot leak into the next session.
      selectionReqRef.current++;
      saveReqRef.current++;
    };
  }, [sid, loadSelection]);

  const attemptSave = useCallback((targetSid: string, choice: ModelSelection) => {
    if (!targetSid || saveInFlightRef.current) return;
    const current = confirmedRef.current;
    // Only write after the confirmed state for this exact session is known (no guessing from defaults).
    if (current.sid !== targetSid || !current.loaded || current.loading || current.error) return;
    if (activeSidRef.current !== targetSid) return;

    selectionReqRef.current++; // invalidate a pending selection GET; the PUT result is authoritative
    const reqId = ++saveReqRef.current;
    saveInFlightRef.current = true;
    setSaving(true);
    setSaveError(null);
    setRetryTarget(null);

    putSessionModel(targetSid, choice)
      .then((selected) => {
        if (saveReqRef.current !== reqId || activeSidRef.current !== targetSid) return;
        saveInFlightRef.current = false;
        setSaving(false);
        setSaveError(null);
        setRetryTarget(null);
        setConfirmed({ sid: targetSid, selected, loaded: true, loading: false, error: null });
        onCommittedRef.current?.(selected);
      })
      .catch((err) => {
        if (saveReqRef.current !== reqId || activeSidRef.current !== targetSid) return;
        saveInFlightRef.current = false;
        setSaving(false);
        // Keep the previously committed selection; expose a retry for the attempted choice.
        setSaveError(describeError(err, 'save'));
        setRetryTarget(choice);
      });
  }, []);

  const selectModel = useCallback((choice: ModelSelection) => {
    if (!sid) return;
    attemptSave(sid, choice);
  }, [sid, attemptSave]);

  const reloadModels = useCallback(() => { loadModels(); }, [loadModels]);

  // Never expose another session's state between a sid change and the effect above.
  const current: ConfirmedState = confirmed.sid === sid
    ? confirmed
    : { sid, selected: null, loaded: false, loading: !!sid, error: null };
  const selectedError = current.error;

  const retry = useCallback(() => {
    if (!sid || saving) return;
    if (saveError && retryTarget) {
      attemptSave(sid, retryTarget);
      return;
    }
    if (modelsError) loadModels();
    if (selectedError) loadSelection(sid);
  }, [sid, saving, saveError, retryTarget, modelsError, selectedError, loadModels, loadSelection, attemptSave]);

  return {
    models,
    modelsLoading,
    modelsError,
    reloadModels,
    selected: current.selected,
    selectedLoaded: current.loaded,
    selectedLoading: current.loading,
    selectedError: current.error,
    saving,
    saveError,
    selectModel,
    retry,
  };
}
