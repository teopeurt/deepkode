// Responsibility: FlowKit workflow-card requirement form fields —— required
// elements (what / expected / acceptance criteria) and the composed
// description sent to POST /api/projects/:pid/workflows.
export const WORKFLOW_REQUIREMENT_FIELDS = [
  {
    key: 'what',
    label: 'What should change',
    placeholder: 'The change or problem to solve, e.g. "Scan Directory skips dotfiles and reports counts"',
  },
  {
    key: 'expected',
    label: 'Expected behaviour',
    placeholder: 'What the finished behaviour looks like (inputs, outputs, edge cases)',
  },
  {
    key: 'criteria',
    label: 'Acceptance criteria',
    placeholder: 'How to verify it is done, e.g. "prints N files; exit 0; README updated"',
  },
];

export const WORKFLOW_CONSTRAINTS_FIELD = {
  key: 'constraints',
  label: 'Constraints / out of scope (optional)',
  placeholder: 'Optional: limits, files to avoid, compatibility requirements',
};

/** Labels of the required fields that are empty/whitespace. */
export const missingWorkflowRequirement = ({ what, expected, criteria } = {}) => {
  const values = { what, expected, criteria };
  return WORKFLOW_REQUIREMENT_FIELDS
    .filter((field) => typeof values[field.key] !== 'string' || values[field.key].trim().length === 0)
    .map((field) => field.label);
};

/** Compose the workflow description from the split form fields. */
export const composeWorkflowDescription = ({ what, expected, criteria, constraints } = {}) => {
  const sections = [
    ['What should change', what],
    ['Expected behaviour', expected],
    ['Acceptance criteria', criteria],
    ['Constraints / out of scope', constraints],
  ];
  return sections
    .map(([heading, value]) => ({ heading, value: typeof value === 'string' ? value.trim() : '' }))
    .filter((section) => section.value.length > 0)
    .map((section) => `## ${section.heading}\n${section.value}`)
    .join('\n\n');
};

const HEADING_KEYS = new Map([
  ['what should change', 'what'],
  ['what', 'what'],
  ['expected behaviour', 'expected'],
  ['expected behavior', 'expected'],
  ['expected', 'expected'],
  ['acceptance criteria', 'criteria'],
  ['acceptance', 'criteria'],
  ['constraints / out of scope', 'constraints'],
  ['constraints or out of scope', 'constraints'],
  ['constraints/out of scope', 'constraints'],
  ['constraints', 'constraints'],
  ['out of scope', 'constraints'],
]);

const normalizeHeading = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*\([^)]*\)\s*$/, '');

/**
 * Parse a workflow card description back into the split requirement fields.
 * Markdown `## heading` sections map onto what/expected/criteria/constraints;
 * a description without recognised headings falls back to `what`.
 */
export const parseWorkflowRequirement = (description) => {
  const empty = { what: '', expected: '', criteria: '', constraints: '' };
  if (typeof description !== 'string' || description.trim().length === 0) return empty;

  const raw = description.replace(/\r\n?/g, '\n');
  const buckets = { what: [], expected: [], criteria: [], constraints: [] };
  const preamble = [];
  let current = null;
  let matchedAny = false;

  for (const line of raw.split('\n')) {
    const match = /^\s*##\s+(.+?)\s*$/.exec(line);
    if (match) {
      const key = HEADING_KEYS.get(normalizeHeading(match[1]));
      if (key) {
        current = key;
        matchedAny = true;
        continue;
      }
    }
    if (current) buckets[current].push(line);
    else preamble.push(line);
  }

  if (!matchedAny) return { ...empty, what: raw.trim() };

  const out = {
    what: buckets.what.join('\n').trim(),
    expected: buckets.expected.join('\n').trim(),
    criteria: buckets.criteria.join('\n').trim(),
    constraints: buckets.constraints.join('\n').trim(),
  };
  const pre = preamble.join('\n').trim();
  if (pre) out.what = out.what ? `${pre}\n\n${out.what}` : pre;
  return out;
};

// Both card forms append notes using this separator to the stored description.
export const parseRetryRequirement = (description) => {
  const raw = (description ?? '').replace(/\r\n?/g, '\n');
  const marker = '\n\nNotes: ';
  const boundary = raw.lastIndexOf(marker);
  if (boundary >= 0) {
    return { ...parseWorkflowRequirement(raw.slice(0, boundary)), notes: raw.slice(boundary + marker.length).trim() };
  }
  if (raw.startsWith('Notes: ')) {
    return { ...parseWorkflowRequirement(''), notes: raw.slice('Notes: '.length).trim() };
  }
  return { ...parseWorkflowRequirement(raw), notes: '' };
};
