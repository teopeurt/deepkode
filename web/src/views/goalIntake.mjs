// Responsibility: pure goal-intake helpers for the Board "New goal" panel.
// Kept dependency-free so `node --test` can exercise the request/response mapping.

export const MAX_GOAL_CHARS = 4000;

/** Validate + build POST /api/projects/:pid/goals body. */
export function buildGoalRequest(text, confirmLocal) {
  if (typeof text !== 'string') throw new Error('Goal text is required');
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Goal text is required');
  if (trimmed.length > MAX_GOAL_CHARS) {
    throw new Error(`Goal text must be at most ${MAX_GOAL_CHARS} characters`);
  }
  return {
    text: trimmed,
    ...(confirmLocal === true ? { confirm_local: true } : {}),
  };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Map a goal endpoint response (status, body) to a UI action. */
export function interpretGoalResponse(status, body) {
  const code = Number.isFinite(Number(status)) ? Number(status) : 0;
  const payload = isObject(body) ? body : {};
  const intent = typeof payload.intent === 'string' ? payload.intent : '';

  if (code === 202 && intent === 'investigate'
    && typeof payload.card_id === 'string' && payload.card_id
    && typeof payload.run_id === 'string' && payload.run_id) {
    return {
      mode: 'started',
      intent: 'investigate',
      cardId: payload.card_id,
      runId: payload.run_id,
    };
  }

  if (code === 200 && intent === 'implement') {
    return { mode: 'open_modal', intent: 'implement' };
  }

  if (code === 200 && (intent === 'question' || intent === 'unclear')) {
    const question = typeof payload.question === 'string' ? payload.question.trim() : '';
    if (!question) {
      return {
        mode: 'error',
        status: code,
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
        error: 'Goal response did not include a clarifying question',
      };
    }
    return { mode: 'question', intent, question };
  }

  const detail = typeof payload.error === 'string' && payload.error
    ? payload.error
    : typeof payload.message === 'string' && payload.message
      ? payload.message
      : `Goal request failed${code ? ` (${code})` : ''}`;
  return {
    mode: 'error',
    status: code,
    ...(typeof payload.code === 'string' && payload.code ? { code: payload.code } : {}),
    error: detail,
  };
}

/** Map a /changes response (status, body) to a UI action. */
export function interpretChangeResponse(status, body) {
  const code = Number.isFinite(Number(status)) ? Number(status) : 0;
  const payload = isObject(body) ? body : {};
  const intent = typeof payload.intent === 'string' ? payload.intent : '';

  if (code === 202 && intent === 'implement'
    && typeof payload.card_id === 'string' && payload.card_id
    && typeof payload.run_id === 'string' && payload.run_id) {
    return {
      mode: 'started',
      intent: 'implement',
      cardId: payload.card_id,
      runId: payload.run_id,
    };
  }

  if (code === 200 && (intent === 'question' || intent === 'unclear')) {
    const question = typeof payload.question === 'string' ? payload.question.trim() : '';
    if (question) return { mode: 'question', intent, question };
  }

  if (code === 409 && typeof payload.code === 'string' && payload.code === 'GOAL_NOT_IMPLEMENTABLE') {
    return {
      mode: 'error',
      status: code,
      code: 'GOAL_NOT_IMPLEMENTABLE',
      error: 'This goal is not an implementable change — use New goal for an investigation.',
    };
  }

  const detail = typeof payload.error === 'string' && payload.error
    ? payload.error
    : typeof payload.message === 'string' && payload.message
      ? payload.message
      : `Change request failed${code ? ` (${code})` : ''}`;
  return {
    mode: 'error',
    status: code,
    ...(typeof payload.code === 'string' && payload.code ? { code: payload.code } : {}),
    error: detail,
  };
}
