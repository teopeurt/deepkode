// [deepkode] Goal intent classification (Phase 2 P2-4).
// One text-only model call classifies a natural-language goal before any
// durable run exists: investigate | implement | question | unclear.
// Invalid or failed classification is a typed, non-retryable GOAL_INTENT_FAILED.

export const GOAL_INTENTS = Object.freeze(['investigate', 'implement', 'question', 'unclear']);
export const MAX_GOAL_TEXT_LENGTH = 4000;
export const MAX_QUESTION_LENGTH = 500;

const goalError = (message, cause) => Object.assign(
  new Error(cause ? `${message}: ${cause}` : message),
  { code: 'GOAL_INTENT_FAILED', retryable: false },
);

/** Build the strict-JSON classification prompt for one user goal. */
export function buildGoalIntentPrompt(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw goalError('goal text must be a non-empty string');
  }
  const value = text.trim();
  if (value.length > MAX_GOAL_TEXT_LENGTH) {
    throw goalError(`goal text must be at most ${MAX_GOAL_TEXT_LENGTH} characters`);
  }
  return [
    'You classify a user goal for a software project. Respond with only a strict JSON object and nothing else.',
    'Allowed intents:',
    '- "investigate": the user wants to understand, trace, explain, or diagnose existing code or behavior without changing it.',
    '- "implement": the user wants to build, fix, change, add, remove, or refactor code.',
    '- "question": the goal is a general question or is ambiguous in a way that needs a clarifying question before any work.',
    '- "unclear": the goal is too unclear or underspecified to classify.',
    '',
    'Return shape: {"intent":"investigate"|"implement"|"question"|"unclear"}.',
    'For "question" or "unclear", include a non-empty "question" string of at most 500 characters asking the user to clarify.',
    'Do not include any other fields, prose, or code fences.',
    '',
    'User goal:',
    value,
  ].join('\n');
}

/** Strict validator for the model JSON; returns the normalized intent object or throws GOAL_INTENT_FAILED. */
export function validateGoalIntent(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw goalError('goal intent response must be a JSON object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'intent' && key !== 'question') {
      throw goalError(`unsupported goal intent field '${key}'`);
    }
  }
  if (typeof value.intent !== 'string' || !GOAL_INTENTS.includes(value.intent)) {
    throw goalError(`goal intent must be one of ${GOAL_INTENTS.join('|')}`);
  }
  let question;
  if (Object.prototype.hasOwnProperty.call(value, 'question')) {
    if (typeof value.question !== 'string') {
      throw goalError('goal intent question must be a string');
    }
    question = value.question.trim();
    if (question.length === 0) {
      throw goalError('goal intent question must be a non-empty string');
    }
    if (question.length > MAX_QUESTION_LENGTH) {
      throw goalError(`goal intent question must be at most ${MAX_QUESTION_LENGTH} characters`);
    }
  }
  if ((value.intent === 'question' || value.intent === 'unclear') && question === undefined) {
    throw goalError(`goal intent '${value.intent}' requires a non-empty question`);
  }
  return question === undefined ? { intent: value.intent } : { intent: value.intent, question };
}

const candidateFrom = (run) => {
  if (run && run.json !== undefined) return run.json;
  if (typeof run?.text === 'string' && run.text.trim().length > 0) {
    try { return JSON.parse(run.text.trim()); } catch { return undefined; }
  }
  return undefined;
};

/** Classify one goal via a single text-only runWorkflowAgent call. */
export async function classifyGoal({ tasksSvc, projectId, text, cwd } = {}) {
  if (!tasksSvc || typeof tasksSvc.runWorkflowAgent !== 'function') {
    throw goalError('deepkodeTasks.runWorkflowAgent is unavailable');
  }
  const prompt = buildGoalIntentPrompt(text);
  let run;
  try {
    run = await tasksSvc.runWorkflowAgent({
      cwd,
      prompt,
      projectId,
      // Text-only (no tools are visible), so confirmLocal cannot write anything;
      // the real local confirmation is still enforced by startInvestigation.
      confirmLocal: true,
      purpose: 'intent',
      maxTurns: 1,
      textOnly: true,
    });
  } catch (error) {
    if (error?.code === 'GOAL_INTENT_FAILED') throw error;
    throw goalError('goal intent classification failed', error?.message ?? String(error));
  }
  try {
    return validateGoalIntent(candidateFrom(run));
  } catch (error) {
    if (error?.code === 'GOAL_INTENT_FAILED') throw error;
    throw goalError('goal intent classification returned invalid output', error?.message ?? String(error));
  }
}
