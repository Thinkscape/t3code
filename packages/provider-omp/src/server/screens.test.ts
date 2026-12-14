import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { MCP_APP_MAX_HTML_BYTES } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  createOmpScreenAttachmentId,
  OMP_SCREENS_WIDGET,
  ompScreensReport,
  ompScreenUnavailableReason,
  snapshotOmpScreenApp,
} from "./screens.ts";

const report = (lines: unknown, widgetKey = OMP_SCREENS_WIDGET) => ({
  type: "extension_ui_request",
  id: "w-1",
  method: "setWidget",
  widgetKey,
  widgetLines: lines,
});

// apps/server/src/attachmentStore.ts ATTACHMENT_ID_PATTERN, which thread deletion and the asset
// route parse; the snapshot must keep producing ids it accepts.
const ATTACHMENT_ID_PATTERN =
  /^([a-z0-9_]+(?:-[a-z0-9_]+)*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-([a-z0-9]{1,10}))?$/i;

describe("omp screens", () => {
  it("reads the screens the extension reports, ignoring ones T3 does not know", () => {
    const listed = JSON.stringify({
      protocol: 1,
      screens: ["agents", "plugins", "settings"],
      session: "registry",
    });
    const reported = ompScreensReport(report([listed]));
    assert.deepEqual([...(reported?.screens ?? [])], ["settings", "agents"]);
    assert.isUndefined(ompScreenUnavailableReason(reported, "agents"));
    assert.equal(
      ompScreenUnavailableReason(reported, "advisor"),
      "omp's screens extension does not offer this screen",
    );
  });

  it("treats a failed, cleared, unreadable or other-protocol report as no screens", () => {
    for (const lines of [
      [JSON.stringify({ protocol: 2, screens: ["settings"] })],
      [JSON.stringify({ screens: ["settings"] })],
      ["{not json"],
      undefined,
    ]) {
      const reported = ompScreensReport(report(lines));
      assert.equal(reported?.screens.size, 0);
      assert.equal(
        ompScreenUnavailableReason(reported, "settings"),
        "omp's screens extension is not running in this session",
      );
    }
    // No report at all reads the same.
    assert.equal(
      ompScreenUnavailableReason(undefined, "settings"),
      "omp's screens extension is not running in this session",
    );
    // A failed report's reason is shown, on one line.
    const failed = ompScreensReport(
      report([
        JSON.stringify({ protocol: 1, screens: [], reason: "  no host session\nstack trace" }),
      ]),
    );
    assert.equal(failed?.screens.size, 0);
    assert.equal(ompScreenUnavailableReason(failed, "settings"), "no host session");
  });

  it("leaves other widgets, such as the bridge's tool reports, alone", () => {
    const listed = JSON.stringify({ protocol: 1, screens: ["settings"] });
    assert.isUndefined(ompScreensReport(report([listed], "t3-code:tool-result")));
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
});
