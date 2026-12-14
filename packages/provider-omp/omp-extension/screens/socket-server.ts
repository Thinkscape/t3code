/**
 * The screens' private unix socket: newline-delimited JSON, any number of requests per connection, each answered by
 * its id as soon as it settles (possibly out of order). Every request carries the session token; a wrong one is
 * answered `unauthorized` and the connection closed. A line longer than 1 MiB closes the connection.
 */
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- omp extension code: it runs inside omp, without Effect.
import * as NodeFS from "node:fs";
import { isRecord } from "@oh-my-pi/pi-utils";

/** Longest request line accepted, in bytes. */
const MAX_LINE_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

export interface SocketRequest {
  id: string;
  command: string;
  params: Record<string, unknown>;
}

export type SocketResponse =
  | { id: string; success: true; data: unknown }
  | { id: string; success: false; error: string; code?: string; details?: unknown };

/** Answers one authorized request; never rejects. */
export type SocketDispatch = (request: SocketRequest) => Promise<SocketResponse>;

export interface SocketServer {
  /** Stop listening, drop every connection and remove the socket file; synchronous. */
  stop(): void;
}

interface Connection {
  /** Bytes of the current line received so far. */
  pending: Buffer[];
  pendingBytes: number;
  /** Response bytes the socket has not taken yet. */
  outbound: Uint8Array[];
  closing: boolean;
}

/** Listen on `socketPath` (a stale file there is replaced) and answer requests that carry `token`. */
export function startSocketServer(
  socketPath: string,
  token: string,
  dispatch: SocketDispatch,
): SocketServer {
  const expected = Buffer.from(token);
  const tokenMatches = (candidate: unknown): boolean => {
    if (typeof candidate !== "string") return false;
    const given = Buffer.from(candidate);
    return given.length === expected.length && NodeCrypto.timingSafeEqual(given, expected);
  };

  const flush = (socket: Bun.Socket<Connection>): void => {
    const state = socket.data;
    while (state.outbound.length > 0) {
      const chunk = state.outbound[0]!;
      const written = socket.write(chunk);
      if (written < 0) return;
      if (written < chunk.byteLength) {
        state.outbound[0] = chunk.subarray(written);
        return;
      }
      state.outbound.shift();
    }
    if (state.closing) socket.end();
  };

  const send = (socket: Bun.Socket<Connection>, response: SocketResponse, close = false): void => {
    const state = socket.data;
    if (state.closing) return;
    state.outbound.push(Buffer.from(`${JSON.stringify(response)}\n`));
    if (close) state.closing = true;
    flush(socket);
  };

  const handleLine = (socket: Bun.Socket<Connection>, line: string): void => {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      send(socket, {
        id: "",
        success: false,
        error: "Request is not valid JSON.",
        code: "invalid_request",
      });
      return;
    }
    const id = isRecord(request) && typeof request.id === "string" ? request.id : "";
    if (!isRecord(request) || !tokenMatches(request.token)) {
      send(socket, { id, success: false, error: "Unauthorized.", code: "unauthorized" }, true);
      return;
    }
    const params = request.params ?? {};
    if (!id || typeof request.command !== "string" || !isRecord(params)) {
      send(socket, {
        id,
        success: false,
        error: "A request needs a string id, a string command and object params.",
        code: "invalid_request",
      });
      return;
    }
    void dispatch({ id, command: request.command, params }).then((response) =>
      send(socket, response),
    );
  };

  NodeFS.rmSync(socketPath, { force: true });
  const listener = Bun.listen<Connection>({
    unix: socketPath,
    socket: {
      open(socket) {
        socket.data = { pending: [], pendingBytes: 0, outbound: [], closing: false };
      },
      data(socket, data) {
        const state = socket.data;
        if (state.closing) return;
        let start = 0;
        for (
          let index = data.indexOf(NEWLINE);
          index !== -1;
          index = data.indexOf(NEWLINE, start)
        ) {
          const piece = data.subarray(start, index);
          start = index + 1;
          if (state.pendingBytes + piece.byteLength > MAX_LINE_BYTES) {
            socket.end();
            state.closing = true;
            return;
          }
          const line =
            state.pending.length === 0
              ? piece.toString("utf8")
              : Buffer.concat([...state.pending, piece]).toString("utf8");
          state.pending = [];
          state.pendingBytes = 0;
          if (line.trim()) handleLine(socket, line);
          if (state.closing) return;
        }
        if (start < data.byteLength) {
          const rest = data.subarray(start);
          if (state.pendingBytes + rest.byteLength > MAX_LINE_BYTES) {
            socket.end();
            state.closing = true;
            return;
          }
          // Copy: Bun reuses the receive buffer.
          state.pending.push(Buffer.from(rest));
          state.pendingBytes += rest.byteLength;
        }
      },
      drain(socket) {
        flush(socket);
      },
      error() {
        // The connection closes; the session keeps running.
      },
    },
  });

  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      listener.stop(true);
      NodeFS.rmSync(socketPath, { force: true });
    },
  };
}
