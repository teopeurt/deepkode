// Vendored from /home/appadmin/workspace/flowkit-elixir-plan
// (clients/node/lib/wire.mjs, branch feat/elixir-executor @ 264a950).
// Extension for the Deepkode integration: gRPC errors now carry the trailer's
// numeric status code (`error.code`) and decoded message (`error.grpcMessage`).
import net from "node:net";
import http2 from "node:http2";

// Minimal gRPC client over a Unix domain socket plus a protobuf wire codec for
// the flowkit_executor contract. No npm dependencies: the transport is Node's
// HTTP/2 (h2c prior knowledge, the standard cleartext gRPC transport) with a
// custom Unix-socket connection factory.
//
// Message specs are [{ n, name, type }] with type in "string" | "bool" |
// "uint64"; unknown fields are skipped on decode (proto3).

const VARINT = 0;
const LEN = 2;

const tag = (fieldNumber, wireType) => (fieldNumber << 3) | wireType;

export function encode(spec, msg) {
  const parts = [];

  for (const field of spec) {
    const value = msg[field.name];

    if (value === undefined || value === null || value === "" || value === false || value === 0) {
      continue; // proto3: default values are not serialized
    }

    if (field.type === "string") {
      const text = Buffer.from(value, "utf8");
      parts.push(varint(tag(field.n, LEN)), varint(text.length), text);
    } else if (field.type === "bool") {
      parts.push(varint(tag(field.n, VARINT)), varint(1));
    } else {
      parts.push(varint(tag(field.n, VARINT)), varint(value));
    }
  }

  return Buffer.concat(parts);
}

export function decode(spec, buffer) {
  const msg = {};
  let offset = 0;

  while (offset < buffer.length) {
    const [key, next] = readVarint(buffer, offset);
    offset = next;
    const fieldNumber = Number(key >> 3n);
    const wireType = Number(key & 7n);

    if (wireType === LEN) {
      const [length, after] = readVarint(buffer, offset);
      offset = after;
      const bytes = buffer.subarray(offset, offset + Number(length));
      offset += Number(length);
      const field = spec.find((f) => f.n === fieldNumber);

      if (field && field.type === "string") msg[field.name] = bytes.toString("utf8");
    } else if (wireType === VARINT) {
      const [value, after] = readVarint(buffer, offset);
      offset = after;
      const field = spec.find((f) => f.n === fieldNumber);

      if (field) msg[field.name] = field.type === "bool" ? value !== 0n : Number(value);
    } else {
      throw new Error(`unsupported wire type ${wireType}`);
    }
  }

  return msg;
}

function varint(value) {
  let n = typeof value === "bigint" ? value : BigInt(value);
  const out = [];

  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;

    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);

  return Buffer.from(out);
}

function readVarint(buffer, offset) {
  let value = 0n;
  let shift = 0n;

  while (true) {
    const byte = buffer[offset++];
    value |= BigInt(byte & 0x7f) << shift;

    if ((byte & 0x80) === 0) return [value, offset];
    shift += 7n;
  }
}

// gRPC length-prefixed message framing: 1 byte compressed flag (always 0) +
// 4 bytes big-endian length + payload.
function frame(message) {
  const prefix = Buffer.alloc(5);
  prefix.writeUInt8(0, 0);
  prefix.writeUInt32BE(message.length, 1);
  return Buffer.concat([prefix, message]);
}

class FrameParser {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
  }

  drain() {
    const messages = [];

    while (this.buffer.length >= 5) {
      const length = this.buffer.readUInt32BE(1);

      if (this.buffer.length < 5 + length) break;
      if (this.buffer.readUInt8(0) !== 0) throw new Error("compressed gRPC frames are unsupported");
      messages.push(this.buffer.subarray(5, 5 + length));
      this.buffer = this.buffer.subarray(5 + length);
    }

    return messages;
  }
}

export function connect(socketPath) {
  // Deepkode restarts its executor sidecar; the vendored transport therefore
  // treats the HTTP/2 session as replaceable: once a session is gone or has
  // received GOAWAY, later calls open a fresh connection instead of reusing a
  // poisoned session. In-flight failures are never retried here: a request
  // that may already have reached the server is surfaced to the caller.
  let session = null
  const openSession = () => {
    if (session && (session.destroyed || session.closed)) {
      const stale = session
      session = null
      try { stale.close() } catch { /* already gone */ }
    }
    if (!session) {
      const next = http2.connect('http://flowkit-executor.local', {
        createConnection: () => net.createConnection({ path: socketPath }),
      })
      // Transport-level failures surface as per-request errors; invalidate the
      // shared reference so subsequent calls reconnect rather than reuse it.
      const forget = () => {
        if (session === next) session = null
      }
      next.on('error', forget)
      next.on('goaway', forget)
      next.on('close', forget)
      session = next
    }
    return session
  }
  const client = {
    socketPath,
    request(headers) {
      for (let attempt = 0; ; attempt += 1) {
        const current = openSession()
        try {
          return current.request(headers)
        } catch (error) {
          // Only a synchronous refusal (nothing was written) is safe to
          // redirect to a fresh session, and only when the session is stale.
          const stale = current.destroyed || current.closed
            || error?.code === 'ERR_HTTP2_INVALID_SESSION'
            || error?.code === 'ERR_HTTP2_GOAWAY_SESSION'
          if (attempt > 0 || !stale) throw error
          if (session === current) session = null
          try { current.close() } catch { /* already gone */ }
        }
      }
    },
    reopen(stale) {
      if (stale) {
        if (session === stale) session = null
        try { stale.close() } catch { /* already gone */ }
        return
      }
      const live = session
      session = null
      try { live?.close() } catch { /* already gone */ }
    },
    close() {
      const live = session
      session = null
      try { live?.close() } catch { /* already gone */ }
    },
  }
  return client
}

export function close(client) {
  client.close()
}

// A response stream that closes without grpc-status trailers (socket/session
// loss, RST_STREAM) is an interrupted call, not a successful one. This untyped
// error lets callers classify it as a transient transport outage.
function incompleteStreamError(methodPath, req) {
  const reset = typeof req?.rstCode === 'number' ? ` (rstCode=${req.rstCode})` : "";
  const error = new Error(`grpc ${methodPath} stream closed without grpc-status trailers${reset}`);
  error.code = "ERR_GRPC_MISSING_TRAILERS";
  return error;
}

function invalidateStaleSession(client, req) {
  const stale = req?.session;
  if (!stale) return;
  if (stale.destroyed || stale.closed) {
    if (typeof client.reopen === "function") client.reopen(stale);
  }
}

// Unary RPC: resolves { message } on stream end; rejects on non-zero
// grpc-status trailers (with the decoded grpc-message). gRPC trailers are
// mandatory, so completion waits for both the stream end and the trailers.
// Typed gRPC statuses never retry, and no in-flight call is retried
// automatically because a lost response may hide a committed mutation.
export function unaryCall(client, methodPath, requestSpec, msg, responseSpec, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
    };

    const timer = setTimeout(() => {
      settle(reject, new Error(`grpc call ${methodPath} timed out`));
      req.close(http2.constants.NGHTTP2_CANCEL);
    }, timeoutMs);

    const req = request(client, methodPath);
    const parser = new FrameParser();
    let message = null;
    let ended = false;
    let trailers = null;

    const maybeFinish = () => {
      if (!ended || trailers === null) return;

      if (Number(trailers["grpc-status"]) !== 0) {
        settle(reject, grpcError(methodPath, trailers));
      } else {
        settle(resolve, { message: message ?? {}, trailers });
      }
    };

    // gRPC "trailers-only" responses carry grpc-status in the response headers
    // (a failed call has no message body).
    req.on("response", (headers) => {
      if (headers[":status"] !== 200) {
        settle(reject, new Error(`transport status ${headers[":status"]} on ${methodPath}`));
        return;
      }

      if (headers["grpc-status"] !== undefined) {
        trailers = headers;
        maybeFinish();
      }
    });

    req.on("data", (chunk) => {
      parser.push(chunk);

      for (const raw of parser.drain()) {
        message = decode(responseSpec, raw);
      }
    });

    req.on("trailers", (t) => {
      trailers = t;
      maybeFinish();
    });

    req.on("error", (error) => {
      if (settled) return;
      invalidateStaleSession(client, req);
      settle(reject, error);
    });

    req.on("end", () => {
      ended = true;
      maybeFinish();
      if (!settled && trailers === null) {
        // Defer past the current tick so a synchronous end-then-trailers
        // emitter still resolves, while a real end without trailers rejects.
        queueMicrotask(() => {
          if (settled || trailers !== null) return;
          invalidateStaleSession(client, req);
          settle(reject, incompleteStreamError(methodPath, req));
        });
      }
    });

    req.on("close", () => {
      if (settled) return;

      if (trailers !== null) {
        ended = true;
        maybeFinish();
        if (settled) return;
      }

      invalidateStaleSession(client, req);
      settle(reject, incompleteStreamError(methodPath, req));
    });

    req.end(frame(encode(requestSpec, msg)));
  });
}

// Server-streaming RPC: onEvent(message) fires per event as it arrives; the
// returned promise resolves { messages, trailers, status } at stream end
// (after both the stream end and the mandatory grpc trailers arrive).
export function streamCall(
  client,
  methodPath,
  requestSpec,
  msg,
  onEvent,
  responseSpec,
  { timeoutMs = 180_000 } = {},
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn(value);
      }
    };

    const timer = setTimeout(() => {
      settle(reject, new Error(`grpc stream ${methodPath} timed out`));
      req.close(http2.constants.NGHTTP2_CANCEL);
    }, timeoutMs);

    const req = request(client, methodPath);
    const parser = new FrameParser();
    const messages = [];
    let ended = false;
    let trailers = null;

    const maybeFinish = () => {
      if (!ended || trailers === null) return;

      const status = Number(trailers["grpc-status"]);

      if (status !== 0) {
        settle(reject, grpcError(methodPath, trailers));
      } else {
        settle(resolve, { messages, trailers, status });
      }
    };

    // gRPC "trailers-only" responses carry grpc-status in the response headers
    // (a failed call has no message body).
    req.on("response", (headers) => {
      if (headers[":status"] !== 200) {
        settle(reject, new Error(`transport status ${headers[":status"]} on ${methodPath}`));
        return;
      }

      if (headers["grpc-status"] !== undefined) {
        trailers = headers;
        maybeFinish();
      }
    });

    req.on("data", (chunk) => {
      parser.push(chunk);

      for (const raw of parser.drain()) {
        const message = decode(responseSpec, raw);
        messages.push(message);
        onEvent(message);
      }
    });

    req.on("trailers", (t) => {
      trailers = t;
      maybeFinish();
    });

    req.on("error", (error) => {
      if (settled) return;
      invalidateStaleSession(client, req);
      settle(reject, error);
    });
    req.on("end", () => {
      ended = true;
      maybeFinish();
      if (!settled && trailers === null) {
        // Defer past the current tick so a synchronous end-then-trailers
        // emitter still resolves, while a real end without trailers rejects.
        queueMicrotask(() => {
          if (settled || trailers !== null) return;
          invalidateStaleSession(client, req);
          settle(reject, incompleteStreamError(methodPath, req));
        });
      }
    });
    req.on("close", () => {
      if (settled) return;

      if (trailers !== null) {
        ended = true;
        maybeFinish();
        if (settled) return;
      }

      invalidateStaleSession(client, req);
      settle(reject, incompleteStreamError(methodPath, req));
    });

    req.end(frame(encode(requestSpec, msg)));
  });
}

function request(client, methodPath) {
  return client.request({
    ":path": methodPath,
    ":method": "POST",
    "content-type": "application/grpc",
    te: "trailers",
  });
}

function grpcError(methodPath, trailers) {
  const message = trailers["grpc-message"]
    ? decodeURIComponent(trailers["grpc-message"].replace(/\+/g, " "))
    : "";

  const error = new Error(`grpc ${methodPath} status ${trailers["grpc-status"]}: ${message}`);
  error.code = Number(trailers["grpc-status"]); // typed gRPC status code (e.g. 5 = NOT_FOUND)
  error.grpcMessage = message;
  return error;
}
