// Vendored from /home/appadmin/workspace/flowkit-elixir-plan
// (clients/node/lib/messages.mjs, branch feat/elixir-executor @ 264a950).
// Extension for the Deepkode integration (plan Task 1/3): WorkRequest /
// WorkResponse message specs for Executor.Work, including bool support.
//
// flowkit_executor protobuf message specs (see proto/flowkit_executor.proto).
// Field numbers must match the contract exactly; wire types are the minimal
// set this client uses (strings, bool, uint64).

export const StartRunRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
  { n: 3, name: "definitionJson", type: "string" },
  { n: 4, name: "inputJson", type: "string" },
];

export const StartRunResponse = [{ n: 1, name: "runJson", type: "string" }];

export const SignalRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
  { n: 3, name: "eventId", type: "string" },
  { n: 4, name: "occurrenceId", type: "string" },
  { n: 5, name: "eventType", type: "string" },
  { n: 6, name: "correlation", type: "string" },
  { n: 7, name: "payloadJson", type: "string" },
];

export const SignalResponse = [{ n: 1, name: "runJson", type: "string" }];

export const PollRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "queue", type: "string" },
  { n: 3, name: "worker", type: "string" },
];

export const PollResponse = [{ n: 1, name: "runJson", type: "string" }];

export const TickRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
];

export const TickResponse = [{ n: 1, name: "runJson", type: "string" }];

export const CancelRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
];

export const CancelResponse = [{ n: 1, name: "runJson", type: "string" }];

export const StatusRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
];

export const StatusResponse = [
  { n: 1, name: "runJson", type: "string" },
  { n: 2, name: "kernelStateJson", type: "string" },
];

export const StreamEventsRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
  { n: 3, name: "sinceSequence", type: "uint64" },
  { n: 4, name: "maxEvents", type: "uint64" },
  { n: 5, name: "timeoutMs", type: "uint64" },
];

export const RunEvent = [
  { n: 1, name: "kind", type: "string" },
  { n: 2, name: "sequence", type: "uint64" },
  { n: 3, name: "historyJson", type: "string" },
  { n: 4, name: "runJson", type: "string" },
];

// Task 1 contract: Executor.Work(WorkRequest) → WorkResponse; worked=true when
// state changed or a branch task was executed. bool is varint 0/1 on the wire.
export const WorkRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
  { n: 3, name: "worker", type: "string" },
];

export const WorkResponse = [
  { n: 1, name: "runJson", type: "string" },
  { n: 2, name: "worked", type: "bool" },
];

// Private human Update RPC (Phase 0.1 fixed contract): the private activity
// token travels only in `authorization` and is never persisted or logged.
export const UpdateRequest = [
  { n: 1, name: "namespace", type: "string" },
  { n: 2, name: "runId", type: "string" },
  { n: 3, name: "operationId", type: "string" },
  { n: 4, name: "expectedRevision", type: "string" },
  { n: 5, name: "action", type: "string" },
  { n: 6, name: "projectId", type: "string" },
  { n: 7, name: "cardId", type: "string" },
  { n: 8, name: "authorization", type: "string" },
  { n: 9, name: "note", type: "string" },
];

export const UpdateResponse = [{ n: 1, name: "runJson", type: "string" }];

export const method = (rpc) => `/flowkit_executor.Executor/${rpc}`;
