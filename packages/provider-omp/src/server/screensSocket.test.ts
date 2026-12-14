// oxlint-disable effecttsgo/node-builtin-import -- The tests serve the extension's side of the protocol on a real unix socket.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import { makeOmpScreensSocket } from "./screensSocket.ts";
import type { OmpScreenRpcFailure } from "./screenTools.ts";

const TOKEN = "a".repeat(64);

interface ScreensRequest {
  readonly id: string;
  readonly token: string;
  readonly command: string;
  readonly params: Record<string, unknown>;
}

/** What the fake extension does with one request: answer it (any time later), or not. */
type Handler = (request: ScreensRequest, socket: NodeNet.Socket) => void;

const reply = (socket: NodeNet.Socket, frame: Record<string, unknown>) =>
  socket.write(`${JSON.stringify(frame)}\n`);

/** A fake screens extension on a unix socket in a private directory, closed with the scope. */
const serveScreens = (handler: Handler) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-omp-test-"));
      const socketPath = NodePath.join(dir, "s.sock");
      const requests: Array<ScreensRequest> = [];
      const sockets = new Set<NodeNet.Socket>();
      let connections = 0;
      const server = NodeNet.createServer((socket) => {
        connections += 1;
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const request = JSON.parse(line) as ScreensRequest;
            requests.push(request);
            handler(request, socket);
          }
        });
      });
      const listening = Promise.withResolvers<void>();
      server.listen(socketPath, listening.resolve);
      await listening.promise;
      return {
        socketPath,
        requests,
        connections: () => connections,
        dropAll: () => {
          for (const socket of sockets) socket.destroy();
        },
        close: () => {
          const closed = Promise.withResolvers<void>();
          for (const socket of sockets) socket.destroy();
          server.close(() => {
            NodeFS.rmSync(dir, { recursive: true, force: true });
            closed.resolve();
          });
          return closed.promise;
        },
      };
    }),
    (served) => Effect.promise(served.close),
  );

/** The request's failure; a success fails the test. */
const failureOf = (request: Effect.Effect<unknown, OmpScreenRpcFailure>) =>
  request.pipe(
    Effect.match({
      onFailure: (failure) => failure,
      onSuccess: (data) => assert.fail(`expected a failure, got ${String(data)}`),
    }),
  );

const answerWithCommand: Handler = (request, socket) =>
  reply(socket, { id: request.id, success: true, data: { command: request.command } });

describe("omp screens socket", () => {
  it.live("answers concurrent requests on one connection by id, in any order", () =>
    Effect.gen(function* () {
      const held: Array<[ScreensRequest, NodeNet.Socket]> = [];
      const served = yield* serveScreens((request, socket) => {
        held.push([request, socket]);
        // Answer all three only once they arrived, last first.
        if (held.length === 3) {
          for (const [pending, owner] of held.toReversed()) {
            reply(owner, { id: pending.id, success: true, data: pending.params });
          }
        }
      });
      const client = makeOmpScreensSocket({
        socketPath: served.socketPath,
        token: TOKEN,
        timeoutMs: 5_000,
      });
      const results = yield* Effect.all(
        [
          client.request("get_settings_panel", { draft: { a: 1 } }),
          client.request("get_model_roles", { scope: "project" }),
          client.request("get_agents", {}),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(results, [{ draft: { a: 1 } }, { scope: "project" }, {}]);
      assert.equal(served.connections(), 1);
      assert.deepEqual(
        served.requests.map((request) => [request.token, request.command]),
        [
          [TOKEN, "get_settings_panel"],
          [TOKEN, "get_model_roles"],
          [TOKEN, "get_agents"],
        ],
      );
      assert.equal(new Set(served.requests.map((request) => request.id)).size, 3);
      yield* client.close;
    }).pipe(Effect.scoped),
  );

  it.live("passes omp's failure code and details through", () =>
    Effect.gen(function* () {
      const served = yield* serveScreens((request, socket) =>
        reply(socket, {
          id: request.id,
          success: false,
          error: "Settings changed elsewhere",
          code: "stale_revision",
          details: { revision: "r2" },
        }),
      );
      const client = makeOmpScreensSocket({
        socketPath: served.socketPath,
        token: TOKEN,
        timeoutMs: 5_000,
      });
      const failure = yield* failureOf(client.request("apply_settings", { revision: "r1" }));
      assert.deepEqual(failure, {
        message: "Settings changed elsewhere",
        code: "stale_revision",
        details: { revision: "r2" },
      });
      yield* client.close;
    }).pipe(Effect.scoped),
  );

  it.live("times out an unanswered request and keeps serving later ones", () =>
    Effect.gen(function* () {
      const served = yield* serveScreens((request, socket) => {
        if (request.command !== "start_agent_generation") answerWithCommand(request, socket);
      });
      const client = makeOmpScreensSocket({
        socketPath: served.socketPath,
        token: TOKEN,
        timeoutMs: 100,
      });
      const failure = yield* failureOf(client.request("start_agent_generation", {}));
      assert.equal(failure.code, "timeout");
      assert.deepEqual(yield* client.request("get_agents", {}), { command: "get_agents" });
      assert.equal(served.connections(), 1);
      yield* client.close;
    }).pipe(Effect.scoped),
  );

  it.live("fails pending requests when the connection drops, then reconnects", () =>
    Effect.gen(function* () {
      const served = yield* serveScreens((request, socket) => {
        if (request.command === "get_agents") answerWithCommand(request, socket);
        else served.dropAll();
      });
      const client = makeOmpScreensSocket({
        socketPath: served.socketPath,
        token: TOKEN,
        timeoutMs: 5_000,
      });
      const dropped = yield* Effect.forEach(
        ["get_settings_panel", "apply_settings"],
        (command) => failureOf(client.request(command, {})),
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        dropped.map((failure) => failure.code),
        ["session-stopped", "session-stopped"],
      );
      assert.deepEqual(yield* client.request("get_agents", {}), { command: "get_agents" });
      assert.equal(served.connections(), 2);
      yield* client.close;
    }).pipe(Effect.scoped),
  );

  it.live("reports a bad token as omp's unauthorized failure", () =>
    Effect.gen(function* () {
      const served = yield* serveScreens((request, socket) => {
        if (request.token === TOKEN) return;
        // The extension answers the first bad request, then closes the connection.
        reply(socket, {
          id: request.id,
          success: false,
          error: "Unauthorized",
          code: "unauthorized",
        });
        socket.end();
      });
      const client = makeOmpScreensSocket({
        socketPath: served.socketPath,
        token: "b".repeat(64),
        timeoutMs: 5_000,
      });
      const failure = yield* failureOf(client.request("get_settings_panel", {}));
      assert.deepEqual(failure, { message: "Unauthorized", code: "unauthorized" });
      yield* client.close;
    }).pipe(Effect.scoped),
  );

  it.live("reports a missing socket, or a closed client, as a stopped session", () =>
    Effect.gen(function* () {
      const served = yield* serveScreens(answerWithCommand);
      const missing = makeOmpScreensSocket({
        socketPath: `${served.socketPath}.gone`,
        token: TOKEN,
        timeoutMs: 5_000,
      });
      assert.equal((yield* failureOf(missing.request("get_agents", {}))).code, "session-stopped");

      const client = makeOmpScreensSocket({
        socketPath: served.socketPath,
        token: TOKEN,
        timeoutMs: 5_000,
      });
      yield* client.close;
      assert.equal((yield* failureOf(client.request("get_agents", {}))).code, "session-stopped");
      assert.equal(served.connections(), 0);
    }).pipe(Effect.scoped),
  );
});
