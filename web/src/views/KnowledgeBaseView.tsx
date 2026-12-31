// Responsibility: knowledge base —— records table + detail (knowledge debt: injected but unused / used but still failed).
// Records table: port of Beautiful UI's "Records Table" (MIT © Shane Levine) —— tags / sorting / relationship strength.
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { Icon } from '../components/icons';
import { Button } from '../components/Button';
import { RecordsTable } from '../components/RecordsTable';
import { Markdown } from '../components/Markdown';
import { LoadingState } from '../components/LoadingState';
import {
  approveMemory,
  correctMemory,
  deleteMemory,
  invalidateKbNote,
  listKbNotes,
  listMemory,
  rejectMemory,
  revokeMemory,
  searchKbNotes,
  setKbNoteStable,
  type DebtStatus,
  type KbNoteRow,
  type MemoryRecord,
} from '../api/client';
import { relTime } from '../store/projection';
// @ts-expect-error pure helper ships no type declarations (allowJs is off by design)
import { canApprove, canDelete, canRevoke, filterMemoryRecords, memoryContentPreview, memoryGroups, memoryProvenanceSummary, memoryStatusLabel, memoryStatusTone, normalizeMemoryRecord } from './memoryModel.mjs';

function isPinned(n: KbNoteRow): boolean {
  return (n.tags ?? []).some((t) => t.toLowerCase() === 'stable');
}

/** Friendly source labels (for the table column + detail) */
const SOURCE_LABEL: Record<string, string> = {
  task: 'Task capture',
  subagent: 'Subagent',
  human: 'Manual entry',
  project: 'Project',
};

const TRUST_LABEL: Record<KbNoteRow['trust'], string> = {
  'human-approved': 'Human-confirmed',
  'agent-generated': 'Auto-captured',
  unverified: 'Unverified',
};

const STRENGTH: Record<DebtStatus, { id: string; label: string }> = {
  useful: { id: 'strong', label: 'Strong' },
  idle: { id: 'weak', label: 'Observing' },
  unused: { id: 'none', label: 'Never cited' },
  toxic: { id: 'toxic', label: 'Harmful' },
};

/** Strength order (for sorting): never cited < harmful < observing < strong */
const STRENGTH_ORDER: Record<DebtStatus, number> = { unused: 0, toxic: 1, idle: 2, useful: 3 };

type Filter = 'valid' | 'unused' | 'toxic';

function strengthOf(n: KbNoteRow): { id: string; label: string } {
  return n.debt ? STRENGTH[n.debt.status] : { id: 'weak', label: '—' };
}

const MEMORY_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'candidate', label: 'Candidates' },
  { id: 'approved', label: 'Approved' },
  { id: 'revoked', label: 'Revoked' },
  { id: 'deleted', label: 'Deleted' },
];

const MEMORY_INPUT_STYLE: CSSProperties = {
  width: '100%',
  minWidth: 0,
  background: 'var(--canvas)',
  color: 'var(--text)',
  border: '1px solid var(--line)',
  borderRadius: '8px',
  padding: '7px 10px',
  fontSize: '13px',
  fontFamily: 'var(--font)',
};

function memoryErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const typed = error as Error & { code?: string };
    return typed.code && !error.message.includes(typed.code)
      ? `${error.message} (${typed.code})`
      : error.message;
  }
  return String(error);
}

interface MemoryGroupView {
  status: string;
  label: string;
  tone: string;
  records: MemoryRecord[];
}

function ProjectMemorySection({ pid }: { pid: string }) {
  const [records, setRecords] = useState<MemoryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState('all');
  const [editing, setEditing] = useState<{ id: string; title: string; content: string } | null>(null);

  const loadMemory = async () => {
    setLoading(true);
    setError(null);
    try {
      const raw = await listMemory(pid);
      const normalized = raw
        .map((record) => normalizeMemoryRecord(record))
        .filter(Boolean) as MemoryRecord[];
      setRecords(normalized);
    } catch (e) {
      setError(memoryErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setEditing(null);
    void loadMemory();
  }, [pid]);

  const runAction = async (record: MemoryRecord, action: () => Promise<MemoryRecord>) => {
    setBusyId(record.id);
    setError(null);
    try {
      await action();
      if (editing?.id === record.id) setEditing(null);
      await loadMemory();
    } catch (e) {
      setError(memoryErrorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const saveEdit = async (record: MemoryRecord) => {
    if (!editing || editing.id !== record.id) return;
    setBusyId(record.id);
    setError(null);
    try {
      await correctMemory(record.id, {
        title: editing.title.trim(),
        content: editing.content.trim(),
      });
      setEditing(null);
      await loadMemory();
    } catch (e) {
      setError(memoryErrorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const visible = filterMemoryRecords(records, { status: filter }) as MemoryRecord[];
  const groups = memoryGroups(visible) as MemoryGroupView[];
  const countFor = (status: string) => (
    status === 'all' ? records.length : records.filter((record) => record.status === status).length
  );

  return (
    <section
      className="kb-grid"
      style={{
        flexShrink: 0,
        maxHeight: '42vh',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '12px 16px',
        overflow: 'hidden',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h2 style={{ fontSize: 15, fontWeight: 650, letterSpacing: '-.01em' }}>Project memory</h2>
        <span className="kb-stat">Reviewed, non-expired records are recalled</span>
        <div className="filters" style={{ padding: 0, marginLeft: 'auto' }}>
          {MEMORY_FILTERS.map((item) => (
            <button
              key={item.id}
              className={'chip' + (filter === item.id ? ' active' : '')}
              onClick={() => setFilter(item.id)}
            >
              {item.label}{countFor(item.id) ? ` ${countFor(item.id)}` : ''}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <div className="banner err" style={{ marginBottom: 0 }}>{error}</div>
      ) : null}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {loading && records.length === 0 ? (
          <div className="empty-state"><LoadingState variant="surfer" label="Loading project memory…" /></div>
        ) : visible.length === 0 ? (
          <div className="empty-state">
            <div className="t">{records.length === 0 ? 'No project memory yet' : 'No memory records match this filter'}</div>
            <div className="d">
              {records.length === 0
                ? 'Approved lessons and facts from this project appear here for owner review, correction, and revocation.'
                : 'Switch the status filter to see other records.'}
            </div>
          </div>
        ) : groups.map((group) => (
          <div key={group.status}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '2px 0 6px' }}>
              <span className={`wf-outcome-badge wf-tone-${group.tone}`}>{group.label}</span>
              <span className="kb-stat">{group.records.length}</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {group.records.map((record) => {
                const isEditing = editing?.id === record.id;
                const busy = busyId === record.id;
                return (
                  <div
                    key={record.id}
                    style={{
                      border: '1px solid var(--line)',
                      borderRadius: 'var(--r-md)',
                      background: 'var(--surface2)',
                      padding: '10px 12px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className="tag">{record.kind}</span>
                      <span style={{ fontWeight: 600, fontSize: 13, overflowWrap: 'anywhere' }}>
                        {record.title || '(untitled)'}
                      </span>
                      <span className={`wf-outcome-badge wf-tone-${memoryStatusTone(record)}`}>
                        {memoryStatusLabel(record)}
                      </span>
                      <span className="kb-stat">rev {record.revision}</span>
                      {record.expired ? <span className="wf-outcome-badge wf-tone-bad">expired</span> : null}
                      {record.expiresAt != null ? (
                        <span className="kb-stat">Expires {new Date(record.expiresAt).toLocaleString()}</span>
                      ) : null}
                      <span className="kb-stat muted" style={{ marginLeft: 'auto' }}>
                        {memoryProvenanceSummary(record)}
                      </span>
                    </div>
                    {isEditing ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <input
                          value={editing.title}
                          onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                          placeholder="Title"
                          aria-label="Memory title"
                          style={MEMORY_INPUT_STYLE}
                        />
                        <textarea
                          value={editing.content}
                          onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                          placeholder="Content"
                          aria-label="Memory content"
                          rows={3}
                          style={{ ...MEMORY_INPUT_STYLE, resize: 'vertical' }}
                        />
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <Button variant="primary" mini disabled={busy} onClick={() => void saveEdit(record)}>
                            Save
                          </Button>
                          <Button variant="ghost" mini disabled={busy} onClick={() => setEditing(null)}>
                            Cancel
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div
                          style={{
                            fontSize: 12.5,
                            color: 'var(--text2)',
                            whiteSpace: 'pre-wrap',
                            overflowWrap: 'anywhere',
                          }}
                        >
                          {memoryContentPreview(record.content, 240) || '(no content)'}
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                          {canApprove(record) && (
                            <>
                              <Button
                                variant="primary"
                                mini
                                disabled={busy}
                                onClick={() => void runAction(record, () => approveMemory(record.id))}
                              >
                                Approve
                              </Button>
                              <Button
                                variant="plain"
                                mini
                                disabled={busy}
                                onClick={() => void runAction(record, () => rejectMemory(record.id))}
                              >
                                Reject
                              </Button>
                            </>
                          )}
                          {canRevoke(record) && (
                            <>
                              <Button
                                variant="plain"
                                mini
                                disabled={busy}
                                onClick={() => void runAction(record, () => revokeMemory(record.id))}
                              >
                                Revoke
                              </Button>
                              <Button
                                variant="plain"
                                mini
                                disabled={busy}
                                onClick={() => void runAction(record, () => deleteMemory(record.id))}
                              >
                                Delete
                              </Button>
                              <Button
                                variant="ghost"
                                mini
                                disabled={busy}
                                onClick={() => setEditing({ id: record.id, title: record.title, content: record.content })}
                              >
                                Edit
                              </Button>
                            </>
                          )}
                          {canDelete(record) && record.note ? (
                            <span className="kb-stat muted">Note: {record.note}</span>
                          ) : null}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function KnowledgeBaseView({ pid }: { pid: string }) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('valid');
  const [notes, setNotes] = useState<KbNoteRow[]>([]);
  const [selected, setSelected] = useState<KbNoteRow | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async (query?: string) => {
    setLoading(true);
    setError(null);
    try {
      // M4: search uses server-side fused retrieval (keyword/summary/tag hits + ranking + debt demotion), no client-side substring fallback
      if (query && query.trim()) {
        setNotes(await searchKbNotes(pid, query.trim()));
      } else {
        setNotes(await listKbNotes(pid));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [pid]);

  useEffect(() => {
    const t = setTimeout(() => void load(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  const unusedCount = notes.filter((n) => n.debt?.status === 'unused').length;
  const toxicCount = notes.filter((n) => n.debt?.status === 'toxic').length;
  // Overview stats at the top
  const totalCount = notes.length;
  const pinnedCount = notes.filter(isPinned).length;
  const srcCounts = notes.reduce<Record<string, number>>((acc, n) => {
    acc[n.source.kind] = (acc[n.source.kind] ?? 0) + 1;
    return acc;
  }, {});
  const visible = notes.filter((n) => {
    if (n.validUntil !== null) return false;
    if (filter === 'unused') return n.debt?.status === 'unused';
    if (filter === 'toxic') return n.debt?.status === 'toxic';
    return true;
  });

  const mute = async (id: string) => {
    setBusy(true);
    try {
      if (await invalidateKbNote(id)) {
        setSelected(null);
        await load(q);
      }
    } finally {
      setBusy(false);
    }
  };

  const pin = async (n: KbNoteRow, pinned: boolean) => {
    setBusy(true);
    try {
      const updated = await setKbNoteStable(n.id, pinned);
      if (updated) {
        setSelected({ ...n, ...updated, debt: n.debt });
        await load(q);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id="kbview">
      <div className="ph-head">
        <h1>Knowledge base</h1>
        <div className="ph-path">
          Automatic task capture · manual entry · stable prefix · invalidation audit —— bitemporal evolution (version / valid_until)
        </div>
      </div>
      <div className="kb-bar">
        <div className="search">
          <Icon name="search" size="sm" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the knowledge base…" aria-label="Search the knowledge base" />
        </div>
        <div className="filters">
          <button className={'chip' + (filter === 'valid' ? ' active' : '')} onClick={() => setFilter('valid')}>Valid</button>
          <button className={'chip' + (filter === 'unused' ? ' active' : '')} onClick={() => setFilter('unused')}>Never cited{unusedCount ? ` ${unusedCount}` : ''}</button>
          <button className={'chip' + (filter === 'toxic' ? ' active' : '')} onClick={() => setFilter('toxic')}>Possibly toxic{toxicCount ? ` ${toxicCount}` : ''}</button>
        </div>
        <div className="kb-stats">
          <span className="kb-stat">{totalCount} entries</span>
          <span className="kb-stat">📌 {pinnedCount}</span>
          {Object.entries(srcCounts).map(([k, c]) => (
            <span key={k} className="kb-stat muted">{SOURCE_LABEL[k] ?? k} {c}</span>
          ))}
        </div>
      </div>
      <div className="kb-body">
        <div className="kb-grid">
          {error ? (
            <div className="empty-state"><div className="t">Failed to load</div><div className="d">{error}</div></div>
          ) : loading && notes.length === 0 ? (
            <div className="empty-state"><LoadingState variant="surfer" label="Loading knowledge base…" /></div>
          ) : (
            <RecordsTable
              rows={visible}
              rowKey={(n) => n.id}
              selectedKey={selected?.id}
              onRow={setSelected}
              empty={(
                <div className="empty-state">
                  <Icon name="kb" />
                  <div className="t">{filter === 'valid' ? 'The knowledge base is empty' : 'No notes of this kind'}</div>
                  <div className="d">{filter === 'valid' ? 'When tasks complete, their conclusions are captured here automatically. To put something at the start of every card, open the note and click "Pin to stable prefix".' : 'Debt only shows up after a note has been assembled a few times'}</div>
                </div>
              )}
              footer={<>{visible.length} entries · {unusedCount} never cited · {toxicCount} possibly toxic</>}
              columns={[
                {
                  key: 'title',
                  label: 'Note',
                  width: '28%',
                  sort: (a, b) => a.title.localeCompare(b.title, 'zh'),
                  cell: (n) => <span className="rtable-name">{n.title}</span>,
                },
                {
                  key: 'tags',
                  label: 'Tags',
                  width: '22%',
                  cell: (n) => (
                    <span className="rtable-tags">
                      <span className={'trust trust-' + n.trust}>{TRUST_LABEL[n.trust]}</span>
                      {isPinned(n) && <span className="trust trust-human-approved">Stable prefix</span>}
                      {n.tags.slice(0, 3).map((t) => <span key={t} className="tag">#{t}</span>)}
                    </span>
                  ),
                },
                {
                  key: 'when',
                  label: 'Recent',
                  width: '14%',
                  sort: (a, b) => a.validFrom - b.validFrom,
                  cell: (n) => relTime(n.validFrom),
                },
                {
                  key: 'str',
                  label: 'Strength',
                  width: '14%',
                  sort: (a, b) => (a.debt ? STRENGTH_ORDER[a.debt.status] : 2) - (b.debt ? STRENGTH_ORDER[b.debt.status] : 2),
                  cell: (n) => {
                    const s = strengthOf(n);
                    return <span className={'rtable-str ' + s.id}>{s.label}</span>;
                  },
                },
                {
                  key: 'src',
                  label: 'Source',
                  width: '22%',
                  cell: (n) => (
                    <span className="rtable-src">
                      {SOURCE_LABEL[n.source.kind] ?? n.source.kind}
                      {n.source.ref && n.source.ref !== n.source.kind ? ` · ${n.source.ref}` : ''}
                    </span>
                  ),
                },
              ]}
            />
          )}
        </div>
        {selected && (
        <div className="kb-main">
            <div className="note">
              <h3>{selected.title}</h3>
              <div className="note-meta">
                <span className={'trust trust-' + selected.trust}>{TRUST_LABEL[selected.trust]}</span>
                {isPinned(selected) && <span className="trust trust-human-approved">Stable prefix</span>}
                <span className="muted">Source: {SOURCE_LABEL[selected.source.kind] ?? selected.source.kind} · {new Date(selected.validFrom).toLocaleString()}</span>
              </div>
              {selected.debt && (
                <div className={'banner' + (selected.debt.status === 'toxic' ? ' warn' : selected.debt.status === 'unused' ? '' : ' ok')} style={{ marginTop: 12 }}>
                  Assembled {selected.debt.injected} times · cited {selected.debt.cited} times
                  {selected.debt.failedWhenCited > 0 ? ` · failed after citing ${selected.debt.failedWhenCited}` : ''}
                  {selected.debt.status === 'unused' ? ' —— it was injected but no tool/output ever touched it' : ''}
                  {selected.debt.status === 'toxic' ? ' —— tasks fail more often after using it' : ''}
                </div>
              )}
              <div className="note-content"><Markdown text={selected.content.join('\n\n')} /></div>
              {selected.keywords.length > 0 && (
                <div className="note-keywords">{selected.keywords.map((k) => <span key={k} className="tag">{k}</span>)}</div>
              )}
              {selected.applicability ? (
                <div className="note-applicability">Applies when: {selected.applicability}</div>
              ) : null}
              {selected.antiPatterns && selected.antiPatterns.length > 0 ? (
                <div className="note-antipatterns">
                  <div className="t">Avoid / anti-patterns</div>
                  <ul>{selected.antiPatterns.map((a, i) => <li key={i}>{a}</li>)}</ul>
                </div>
              ) : null}
              {selected.validUntil === null && (
                <div style={{ marginTop: 18, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button variant="ghost" mini disabled={busy} onClick={() => void pin(selected, !isPinned(selected))}>
                    {isPinned(selected) ? 'Unpin from stable prefix' : 'Pin to stable prefix'}
                  </Button>
                  <Button variant="plain" mini disabled={busy} onClick={() => void mute(selected.id)}>
                    Stop assembling
                  </Button>
                </div>
              )}
            </div>
        </div>
        )}
      </div>
      <ProjectMemorySection pid={pid} />
    </div>
  );
}
