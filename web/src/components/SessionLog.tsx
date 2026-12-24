// Responsibility: read-only Session Log shared by the task drawer and full-screen session page.
// Data comes exclusively from the server-sanitized TaskState.diagnostics REST projection (never from raw WS events).
// Shows the latest current failure near the header plus timestamps, turns, distinct lifecycle rows, and explicit
// loading / empty / error / truncation states.
import { useState } from 'react';
import { fmtTime, type DiagnosticEntry, type TaskDiagnostics } from '../store/projection';
import { Button } from './Button';

const KIND_LABEL: Record<string, string> = {
  started: 'Started',
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

function sortEntries(entries: DiagnosticEntry[]): DiagnosticEntry[] {
  return [...entries].sort((a, b) => (a.seq - b.seq) || (a.at - b.at));
}

/** The failure that still describes the session's current outcome; a later start/completion/cancellation clears it. */
export function latestFailure(diagnostics?: TaskDiagnostics | null): DiagnosticEntry | null {
  const entries = diagnostics?.entries;
  if (!entries || entries.length === 0) return null;
  const sorted = sortEntries(entries);
  const last = sorted[sorted.length - 1];
  return last.kind === 'failed' ? last : null;
}

/** Safe local fallback for a sanitized failure record; known provider auth failures get a readable explanation. */
export function failureExplanation(entry: DiagnosticEntry): string {
  const message = entry.message?.trim();
  if (message) return message;
  const code = (entry.code ?? '').trim().toUpperCase();
  if (code === 'AUTH' || entry.status === 401) return 'DeepSeek rejected the configured API key';
  if (entry.status === 403) return 'The provider rejected the request (forbidden)';
  if (entry.status === 429) return 'The provider rate limit was exceeded';
  if (typeof entry.status === 'number' && entry.status >= 500) return `The provider returned an error (HTTP ${entry.status})`;
  if (typeof entry.status === 'number') return `The request failed (HTTP ${entry.status})`;
  if (code) return `The task failed (${code})`;
  return 'The task failed for an unknown reason';
}

/** Compact failure summary rendered near the drawer / session header. */
export function SessionLogFailure({ diagnostics }: { diagnostics?: TaskDiagnostics | null }) {
  const failure = latestFailure(diagnostics);
  if (!failure) return null;
  return (
    <div className="banner err slog-failure" role="status">
      <div className="slog-failure-head">
        <strong>Latest failure</strong>
        <span>turn {failure.turn} · {fmtTime(failure.at)}</span>
        {typeof failure.status === 'number' ? <span className="tag">HTTP {failure.status}</span> : null}
        {failure.code ? <span className="tag">{failure.code}</span> : null}
      </div>
      <div className="slog-failure-msg">{failureExplanation(failure)}</div>
      {diagnostics?.truncated ? <div className="slog-failure-note">Session log truncated — showing the latest records only.</div> : null}
    </div>
  );
}

interface SessionLogProps {
  diagnostics?: TaskDiagnostics | null;
  /** Stable session id used to key rows by the actual session + event sequence. */
  sessionId?: string;
  loading?: boolean;
  error?: string | null;
  /** Narrow manual refresh; return false (or throw) to show the error state. */
  onRefresh?: () => Promise<boolean | void> | boolean | void;
}

export function SessionLog({ diagnostics, sessionId, loading, error, onRefresh }: SessionLogProps) {
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const entries = diagnostics?.entries ? sortEntries(diagnostics.entries) : [];
  const shownError = error ?? refreshError;

  const refresh = async () => {
    if (!onRefresh || busy) return;
    setBusy(true);
    setRefreshError(null);
    try {
      const ok = await onRefresh();
      if (ok === false) setRefreshError('Could not refresh the session log from the server.');
    } catch (e) {
      setRefreshError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="slog">
      <div className="slog-head">
        <span className="slog-title">Session Log</span>
        <span className="slog-count">{entries.length} event{entries.length === 1 ? '' : 's'}</span>
        {diagnostics?.truncated ? <span className="tag">Truncated</span> : null}
        {onRefresh ? (
          <Button mini variant="ghost" onClick={() => void refresh()} disabled={busy}>
            {busy ? 'Refreshing…' : 'Refresh'}
          </Button>
        ) : null}
      </div>

      {shownError ? (
        <div className="banner err slog-error" role="alert">
          {shownError}
        </div>
      ) : null}

      {diagnostics?.truncated ? (
        <div className="slog-truncated">Older session records were truncated — showing the latest {entries.length} entries.</div>
      ) : null}

      {loading ? (
        <div className="ph-empty">Loading session log…</div>
      ) : !diagnostics ? (
        <div className="ph-empty">Session log is not available for this session yet.</div>
      ) : entries.length === 0 ? (
        <div className="ph-empty">No session log records yet.</div>
      ) : (
        <div className="slog-list" aria-label="Session log events">
          {entries.map((e, i) => {
            const kind = KIND_LABEL[e.kind] ?? e.kind;
            const text = e.kind === 'failed' ? failureExplanation(e) : (e.message ?? '');
            return (
              <div key={`${sessionId ?? 'session'}:${e.seq}:${i}`} className={`slog-row ${e.kind}`}>
                <span className="slog-seq">#{e.seq}</span>
                <span className="slog-time" title={Number.isFinite(e.at) ? new Date(e.at).toLocaleString() : undefined}>
                  {fmtTime(e.at)}
                </span>
                <span className="slog-turn">turn {e.turn}</span>
                <span className={`slog-kind ${e.kind}`}>{kind}</span>
                <span className="slog-msg">
                  {typeof e.status === 'number' || e.code ? (
                    <span className="slog-badges">
                      {typeof e.status === 'number' ? <span className="tag">HTTP {e.status}</span> : null}
                      {e.code ? <span className="tag">{e.code}</span> : null}
                    </span>
                  ) : null}
                  {text}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
