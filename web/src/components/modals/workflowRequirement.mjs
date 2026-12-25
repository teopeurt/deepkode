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
