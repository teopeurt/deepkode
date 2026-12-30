// FlowKit executor gRPC client for Deepkode RC3 (plan Task 3).
// Wraps the vendored dependency-free wire transport (flowkit-wire.mjs) with
// typed request/response methods over the flowkit_executor contract. Every
// run_json / kernel_state_json field is parsed into an object before it
// reaches callers. connectImpl is a test seam (fake transport); production
// callers never pass it.
import * as wire from './flowkit-wire.mjs';
import {
  StartRunRequest, StartRunResponse,
  WorkRequest, WorkResponse,
  TickRequest, TickResponse,
  CancelRequest, CancelResponse,
  StatusRequest, StatusResponse,
  UpdateRequest, UpdateResponse,
  StreamEventsRequest, RunEvent,
  method,
} from './flowkit-messages.mjs';

const parseJson = (value) => (value === undefined ? undefined : JSON.parse(value));

export function createFlowKitClient({ socketPath, timeoutMs = 60_000, connectImpl } = {}) {
  if (!socketPath) throw new TypeError('createFlowKitClient: socketPath is required');

  const connect = connectImpl ?? wire.connect;
  const client = connect(socketPath);

  const unaryCall = (rpc, requestSpec, msg, responseSpec, perCallTimeoutMs) =>
    wire.unaryCall(client, method(rpc), requestSpec, msg, responseSpec, {
      timeoutMs: perCallTimeoutMs ?? timeoutMs,
    });

  return {
    async startKernel({ namespace, runId, definitionJson, inputJson }) {
      const { message } = await unaryCall(
        'StartKernel', StartRunRequest,
        { namespace, runId, definitionJson, inputJson },
        StartRunResponse,
      );
      return { run: parseJson(message.runJson) };
    },

    async work({ namespace, runId, worker }, { timeoutMs: perCallTimeoutMs } = {}) {
      const { message } = await unaryCall(
        'Work', WorkRequest,
        { namespace, runId, worker },
        WorkResponse,
        perCallTimeoutMs,
      );
      // worked=false is the proto3 default and absent on the wire; normalize.
      return { run: parseJson(message.runJson), worked: message.worked === true };
    },

    async tick({ namespace, runId }) {
      const { message } = await unaryCall(
        'Tick', TickRequest,
        { namespace, runId },
        TickResponse,
      );
      return { run: parseJson(message.runJson) };
    },

    async status({ namespace, runId }) {
      const { message } = await unaryCall(
        'Status', StatusRequest,
        { namespace, runId },
        StatusResponse,
      );
      return { run: parseJson(message.runJson), kernelState: parseJson(message.kernelStateJson) };
    },

    async cancel({ namespace, runId }) {
      const { message } = await unaryCall(
        'Cancel', CancelRequest,
        { namespace, runId },
        CancelResponse,
      );
      return { run: parseJson(message.runJson) };
    },

    // Private human Update (fixed Phase 0.1 contract). expectedRevision is a
    // canonical decimal string; the authorization token is only sent on the
    // wire and never logged or returned.
    async updateKernel({
      namespace, runId, operationId, expectedRevision, action, projectId, cardId, authorization, note,
    }) {
      const revision = typeof expectedRevision === 'number' && Number.isSafeInteger(expectedRevision) && expectedRevision >= 0
        ? String(expectedRevision)
        : expectedRevision;
      const message = {
        namespace, runId, operationId, expectedRevision: revision, action, projectId, cardId, authorization,
      };
      if (typeof note === 'string' && note.length > 0) message.note = note;
      const { message: response } = await unaryCall(
        'Update', UpdateRequest,
        message,
        UpdateResponse,
      );
      return { run: parseJson(response.runJson) };
    },

    // Server-streamed events; resolves { messages, trailers, status } at stream
    // end. onEvent receives parsed { kind, sequence, history?, run? } objects.
    // The request timeoutMs is the server-side long-poll window; the call
    // itself is allowed the window plus headroom so the poll is not cut short.
    streamEvents({ namespace, runId, sinceSequence, maxEvents, timeoutMs = 0 }, onEvent) {
      return wire.streamCall(
        client,
        method('StreamEvents'),
        StreamEventsRequest,
        { namespace, runId, sinceSequence, maxEvents, timeoutMs },
        (event) => {
          onEvent({
            kind: event.kind,
            sequence: event.sequence,
            history: parseJson(event.historyJson),
            run: parseJson(event.runJson),
          });
        },
        RunEvent,
        { timeoutMs: timeoutMs > 0 ? timeoutMs + 30_000 : 180_000 },
      );
    },

    close() {
      wire.close(client);
    },
  };
}
