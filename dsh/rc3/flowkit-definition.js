// Pinned FlowKit workflow definition (Spec §4) and its handler registry version.
// The workflow service sends FLOWKIT_DEFINITION_JSON unchanged on the wire;
// FLOWKIT_DEFINITION is a frozen read-only copy for checks and never mutated.
import { readFileSync } from 'node:fs';

export const FLOWKIT_DEFINITION_JSON = readFileSync(
  new URL('./workflows/deepkode-engineering.flow.json', import.meta.url),
  'utf8',
);
export const FLOWKIT_DEFINITION = Object.freeze(JSON.parse(FLOWKIT_DEFINITION_JSON));
export const FLOWKIT_HANDLER_REGISTRY_VERSION = 'deepkode-v1';
