// Responsibility: pure project-memory helpers for the Knowledge view — normalize
// API records (bounds + expiry), render status badges/provenance summaries, gate
// lifecycle actions, and group/filter the review list. Dependency-free for node --test.

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const cleanString = (value) => (typeof value === 'string' ? value.trim() : '');

const toFiniteNumber = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

const parseExpiry = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const MEMORY_KINDS = new Set(['lesson', 'fact', 'procedure', 'episode']);
const MEMORY_STATUS_ORDER = ['candidate', 'approved', 'revoked', 'deleted'];
const MEMORY_STATUSES = new Set(MEMORY_STATUS_ORDER);

const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_CHARS = 4000;
const MAX_CORRECTIONS = 50;

const STATUS_TONES = {
  candidate: 'warn',
  approved: 'ok',
  revoked: 'muted',
  deleted: 'bad',
};

const STATUS_LABELS = {
  candidate: 'Candidate',
  approved: 'Approved',
  revoked: 'Revoked',
  deleted: 'Deleted',
};

const statusOf = (record) => {
  const raw = isObject(record) ? record.status : record;
  const normalized = cleanString(raw).toLowerCase();
  return MEMORY_STATUSES.has(normalized) ? normalized : '';
};

const normalizeProvenance = (value) => {
  const source = isObject(value) ? value : {};
  const corrections = Array.isArray(source.corrections)
    ? source.corrections.slice(0, MAX_CORRECTIONS).map((item) => (isObject(item) ? { ...item } : item))
    : [];
  return {
    source: cleanString(source.source),
    runId: cleanString(source.runId ?? source.run_id),
    cardId: cleanString(source.cardId ?? source.card_id),
    step: cleanString(source.step),
    actor: cleanString(source.actor),
    at: toFiniteNumber(source.at),
    corrections,
  };
};

/** Normalize one API memory record: clamp title/content bounds, aliases, expired flag. */
export function normalizeMemoryRecord(value, now = Date.now()) {
  if (!isObject(value)) return null;
  const id = cleanString(value.id);
  if (!id) return null;

  const kindRaw = cleanString(value.kind).toLowerCase();
  const statusRaw = cleanString(value.status).toLowerCase();
  const expiresAt = parseExpiry(value.expiresAt ?? value.expires_at);
  const revisionRaw = toFiniteNumber(value.revision);
  const revision = revisionRaw !== null && revisionRaw >= 1 ? Math.floor(revisionRaw) : 1;

  return {
    id,
    projectId: cleanString(value.projectId ?? value.project_id),
    kind: MEMORY_KINDS.has(kindRaw) ? kindRaw : 'fact',
    title: cleanString(value.title).slice(0, MAX_TITLE_CHARS),
    content: cleanString(value.content).slice(0, MAX_CONTENT_CHARS),
    status: MEMORY_STATUSES.has(statusRaw) ? statusRaw : 'candidate',
    revision,
    provenance: normalizeProvenance(value.provenance),
    createdAt: toFiniteNumber(value.createdAt ?? value.created_at) ?? 0,
    updatedAt: toFiniteNumber(value.updatedAt ?? value.updated_at) ?? 0,
    reviewedBy: cleanString(value.reviewedBy ?? value.reviewed_by) || null,
    reviewedAt: toFiniteNumber(value.reviewedAt ?? value.reviewed_at),
    expiresAt,
    note: cleanString(value.note) || null,
    expired: value.expired === true || (expiresAt !== null && expiresAt <= now),
  };
}

/** Visual tone token for a memory status (or record). */
export function memoryStatusTone(value) {
  return STATUS_TONES[statusOf(value)] ?? 'muted';
}

/** Human-readable label for a memory status (or record). */
export function memoryStatusLabel(value) {
  return STATUS_LABELS[statusOf(value)] ?? 'Unknown';
}

/** Only candidate records can be approved. */
export function canApprove(record) {
  return isObject(record) && statusOf(record) === 'candidate';
}

/** Only approved records can be revoked. */
export function canRevoke(record) {
  return isObject(record) && statusOf(record) === 'approved';
}

/** Only approved records can be deleted. */
export function canDelete(record) {
  return isObject(record) && statusOf(record) === 'approved';
}

/** Compact provenance summary for the review list. */
export function memoryProvenanceSummary(record) {
  const provenance = isObject(record) && isObject(record.provenance) ? record.provenance : {};
  const source = cleanString(provenance.source);
  const runId = cleanString(provenance.runId ?? provenance.run_id);
  const cardId = cleanString(provenance.cardId ?? provenance.card_id);
  const step = cleanString(provenance.step);
  const actor = cleanString(provenance.actor);
  const corrections = Array.isArray(provenance.corrections) ? provenance.corrections.length : 0;
  const parts = [];

  if (source === 'run') {
    parts.push(runId ? `run ${runId}` : 'run');
    if (step) parts.push(`step ${step}`);
    if (cardId) parts.push(`card ${cardId}`);
    if (actor) parts.push(actor);
  } else if (source === 'api') {
    parts.push('api');
    if (actor) parts.push(actor);
  } else {
    if (source) parts.push(source);
    if (runId) parts.push(`run ${runId}`);
    if (step) parts.push(`step ${step}`);
    if (cardId) parts.push(`card ${cardId}`);
    if (actor) parts.push(actor);
  }

  if (corrections > 0) {
    parts.push(`${corrections} correction${corrections === 1 ? '' : 's'}`);
  }

  return parts.length > 0 ? parts.join(' · ') : 'unknown source';
}

/** Group records by lifecycle status in review order, newest updated first. */
export function memoryGroups(records) {
  const list = Array.isArray(records) ? records.filter(isObject) : [];
  const buckets = new Map(MEMORY_STATUS_ORDER.map((status) => [status, []]));

  for (const record of list) {
    buckets.get(statusOf(record) || 'candidate').push(record);
  }

  return MEMORY_STATUS_ORDER
    .map((status) => {
      const groupRecords = buckets.get(status).slice().sort((a, b) => {
        const byTime = (toFiniteNumber(b.updatedAt) ?? 0) - (toFiniteNumber(a.updatedAt) ?? 0);
        if (byTime !== 0) return byTime;
        return cleanString(a.id).localeCompare(cleanString(b.id));
      });
      return {
        status,
        label: memoryStatusLabel(status),
        tone: memoryStatusTone(status),
        records: groupRecords,
      };
    })
    .filter((group) => group.records.length > 0);
}

/** Filter normalized records by status and case-insensitive title/content/kind query. */
export function filterMemoryRecords(records, opts = {}) {
  const list = Array.isArray(records) ? records.filter(isObject) : [];
  const status = isObject(opts) ? cleanString(opts.status).toLowerCase() : '';
  const query = isObject(opts) ? cleanString(opts.query).toLowerCase() : '';

  return list.filter((record) => {
    if (status && status !== 'all' && statusOf(record) !== status) return false;
    if (!query) return true;
    return [record.title, record.content, record.kind]
      .some((field) => cleanString(field).toLowerCase().includes(query));
  });
}

/** One-line content preview for the review list. */
export function memoryContentPreview(content, max = 160) {
  const text = cleanString(content).replace(/\s+/g, ' ');
  if (!text || max <= 0) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
