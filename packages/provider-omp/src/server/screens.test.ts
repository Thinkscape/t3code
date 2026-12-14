import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { MCP_APP_MAX_HTML_BYTES } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { OmpRpcError, OmpRpcTimeoutError } from "./rpc.ts";
import {
  createOmpScreenAttachmentId,
  makeOmpHostScreensReader,
  ompScreenRpcFailure,
  parseOmpHostScreens,
  snapshotOmpScreenApp,
} from "./screens.ts";

// apps/server/src/attachmentStore.ts ATTACHMENT_ID_PATTERN, which thread deletion and the asset
// route parse; the snapshot must keep producing ids it accepts.
const ATTACHMENT_ID_PATTERN =
  /^([a-z0-9_]+(?:-[a-z0-9_]+)*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-([a-z0-9]{1,10}))?$/i;

describe("omp screens", () => {
  it("reads only the screens omp's ready frame lists", () => {
    assert.deepEqual([...parseOmpHostScreens({ type: "ready" })], []);
    assert.deepEqual([...parseOmpHostScreens({ type: "ready", hostScreens: "settings" })], []);
    assert.deepEqual(
      [...parseOmpHostScreens({ type: "ready", hostScreens: ["agents", "plugins", "settings"] })],
      ["settings", "agents"],
    );
  });

  it("knows no screens until the ready frame arrives", () => {
    let ready: Record<string, unknown> | undefined;
    const screens = makeOmpHostScreensReader(() => ready);
    assert.equal(screens().size, 0);
    ready = { type: "ready", hostScreens: ["advisor"] };
    assert.deepEqual([...screens()], ["advisor"]);
    assert.strictEqual(screens(), screens());
  });

  it("gives card documents attachment ids in apps/server's html attachment format", () => {
    const id = createOmpScreenAttachmentId("Thread:Omp/Test");
    assert.isNotNull(id);
    const match = ATTACHMENT_ID_PATTERN.exec(id ?? "");
    assert.isNotNull(match);
    assert.equal(match?.[1], "thread-omp-test");
    assert.equal(match?.[3], "html");
    assert.notEqual(createOmpScreenAttachmentId("Thread:Omp/Test"), id);
    assert.isTrue(createOmpScreenAttachmentId("pending")?.startsWith("_pending-"));
    assert.isNull(createOmpScreenAttachmentId("  ::  "));
  });

  it.effect("stores the card document with its CSP, and refuses one over the size limit", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "omp-screens-" });
      const reference = yield* snapshotOmpScreenApp({
        attachmentsDir,
        threadId: "thread-1",
        screen: "model-roles",
        html: "<!doctype html><html><body>roles</body></html>",
      });
      assert.isDefined(reference);
      if (reference === undefined) return;
      assert.deepEqual(
        { server: reference.server, tool: reference.tool, resourceUri: reference.resourceUri },
        { server: "omp-ui", tool: "model-roles", resourceUri: "ui://omp-ui/model-roles" },
      );
      assert.match(reference.attachmentId, ATTACHMENT_ID_PATTERN);
      const document = yield* fileSystem.readFileString(
        `${attachmentsDir}/${reference.attachmentId}.html`,
      );
      assert.isTrue(
        document.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"'),
      );
      assert.include(document, "default-src 'none'");
      assert.include(document, "roles</body>");

      const oversized = yield* snapshotOmpScreenApp({
        attachmentsDir,
        threadId: "thread-1",
        screen: "settings",
        html: "x".repeat(MCP_APP_MAX_HTML_BYTES + 1),
      });
      assert.isUndefined(oversized);
      assert.deepEqual(yield* fileSystem.readDirectory(attachmentsDir), [
        `${reference.attachmentId}.html`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("passes omp's coded failures to the app and reports a lost omp as a stopped session", () => {
    assert.deepEqual(
      ompScreenRpcFailure(
        new OmpRpcError({
          operation: "apply_settings",
          detail: "Invalid settings",
          response: {
            message: "Invalid settings",
            code: "invalid",
            details: [{ path: "display.theme", message: "Unknown theme" }],
          },
        }),
      ),
      {
        code: "invalid",
        message: "Invalid settings",
        details: [{ path: "display.theme", message: "Unknown theme" }],
      },
    );
    assert.deepEqual(
      ompScreenRpcFailure(new OmpRpcError({ operation: "read", detail: "omp exited" })).code,
      "session-stopped",
    );
    assert.deepEqual(
      ompScreenRpcFailure(new OmpRpcTimeoutError({ operation: "get_agents", timeoutMs: 15_000 }))
        .code,
      "timeout",
    );
  });
});
