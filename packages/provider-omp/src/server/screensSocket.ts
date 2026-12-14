/**
 * The client side of the screens extension's private unix socket (see `screensExtension.ts`):
 * newline-delimited JSON requests answered by id, possibly out of order.
 */
import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { OmpScreenRpc, OmpScreenRpcFailure } from "./screenTools.ts";

export interface OmpScreensSocketOptions {
  readonly socketPath: string;
  readonly token: string;
  /** How long one request may wait for its answer. */
  readonly timeoutMs: number;
}

export interface OmpScreensSocket extends OmpScreenRpc {
  /** Ends the connection; pending and later requests fail as `session-stopped`. */
  readonly close: Effect.Effect<void>;
}

interface Connection {
  readonly socket: NodeNet.Socket;
  /** Requests written on this connection and not yet answered. */
  readonly pending: Map<string, (result: Effect.Effect<unknown, OmpScreenRpcFailure>) => void>;
  buffer: string;
  error: Error | undefined;
}

const stopped = (message: string): OmpScreenRpcFailure => ({ code: "session-stopped", message });
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function answer(record: unknown): Effect.Effect<unknown, OmpScreenRpcFailure> {
  if (!Predicate.isObject(record)) return Effect.fail({ message: "omp sent an invalid answer" });
  if (record["success"] === true) return Effect.succeed(record["data"]);
  const error = record["error"];
  const code = record["code"];
  const details = record["details"];
  return Effect.fail({
    message: Predicate.isString(error) ? error : "omp's screen command failed",
    ...(Predicate.isString(code) ? { code } : {}),
    ...(details === undefined ? {} : { details }),
  });
}

/**
 * One omp process's screens socket. The connection opens on the first request and serves every
 * later one; after it drops, the next request connects again, so a socket that is gone (omp
 * exited or never listened) answers each request as `session-stopped`.
 */
export function makeOmpScreensSocket(options: OmpScreensSocketOptions): OmpScreensSocket {
  let current: Connection | undefined;
  let closed = false;
  let nextId = 0;

  const connect = (): Connection => {
    const socket = NodeNet.createConnection(options.socketPath);
    const connection: Connection = { socket, pending: new Map(), buffer: "", error: undefined };
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      connection.buffer += chunk;
      let newline = connection.buffer.indexOf("\n");
      while (newline >= 0) {
        const line = connection.buffer.slice(0, newline);
        connection.buffer = connection.buffer.slice(newline + 1);
        newline = connection.buffer.indexOf("\n");
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        const id = Predicate.isObject(record) ? record["id"] : undefined;
        const settle = Predicate.isString(id) ? connection.pending.get(id) : undefined;
        if (settle === undefined || !Predicate.isString(id)) continue;
        connection.pending.delete(id);
        settle(answer(record));
      }
    });
    socket.on("error", (error) => {
      connection.error = error;
    });
    socket.on("close", () => {
      if (current === connection) current = undefined;
      const message =
        connection.error === undefined
          ? "omp closed its screens socket"
          : `omp's screens socket is unavailable: ${connection.error.message}`;
      for (const settle of connection.pending.values()) settle(Effect.fail(stopped(message)));
      connection.pending.clear();
    });
    return connection;
  };

  const request: OmpScreenRpc["request"] = (command, params) =>
    Effect.callback<unknown, OmpScreenRpcFailure>((resume) => {
      if (closed) {
        resume(Effect.fail(stopped("The omp session has stopped")));
        return;
      }
      // A destroyed socket still owes its close event; its requests settle then.
      if (current === undefined || current.socket.destroyed) current = connect();
      const connection = current;
      const id = String(++nextId);
      connection.pending.set(id, resume);
      connection.socket.write(`${encodeJsonLine({ id, token: options.token, command, params })}\n`);
      return Effect.sync(() => {
        connection.pending.delete(id);
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.timeoutMs,
        orElse: () =>
          Effect.fail<OmpScreenRpcFailure>({
            code: "timeout",
            message: `omp did not answer ${command} within ${options.timeoutMs}ms`,
          }),
      }),
    );

  return {
    request,
    close: Effect.sync(() => {
      closed = true;
      current?.socket.destroy();
    }),
  };
}
