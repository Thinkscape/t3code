import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { MCP_APP_MIME_TYPE, MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";

import {
  makeOmpScreenMcpApps,
  OMP_UI_SERVER,
  stripForeignMcpAppReference,
  type OmpScreen,
  type OmpScreenRpcFailure,
} from "./screenTools.ts";

// The omp-ui tools never read the provider thread; the adapter passes it through.
const providerThread = {} as OrchestrationV2ProviderThread;
const html = "<!doctype html><title>omp</title>";

function makeApps(
  screens: ReadonlyArray<OmpScreen>,
  respond: (
    command: string,
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, OmpScreenRpcFailure> = () => Effect.succeed({}),
) {
  const requests: Array<{ command: string; params: Record<string, unknown> }> = [];
  const apps = makeOmpScreenMcpApps({
    rpc: {
      request: (command, params) => {
        requests.push({ command, params });
        return respond(command, params);
      },
    },
    screens: new Set(screens),
    html,
  });
  return { apps, requests };
}

describe("makeOmpScreenMcpApps", () => {
  it.effect("lists only the supported screens' tools, and only on omp-ui", () =>
    Effect.gen(function* () {
      const { apps } = makeApps(["settings", "agents"]);
      const tools = yield* apps.listTools({ providerThread, server: OMP_UI_SERVER });
      expect(tools.map((tool) => tool.name)).toEqual([
        "settings",
        "settings_get",
        "settings_apply",
        "model_picker",
        "agents",
        "agents_get",
        "agents_apply",
        "agents_generate_start",
        "agents_generate_status",
        "agents_save",
      ]);
      expect(yield* apps.listTools({ providerThread, server: "other" })).toEqual([]);

      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      for (const tool of tools) {
        expect(tool._meta).toMatchObject({ ui: { visibility: ["app"] } });
        expect(tool.inputSchema).toMatchObject({ type: "object" });
        expect(tool.annotations).toMatchObject({ title: expect.any(String) });
      }
      expect(byName.get("settings_get")?._meta).toEqual({
        ui: { visibility: ["app"], resourceUri: "ui://omp-ui/settings" },
      });
      // A tool several screens share points at a screen this omp supports.
      expect(byName.get("model_picker")?._meta).toEqual({
        ui: { visibility: ["app"], resourceUri: "ui://omp-ui/agents" },
      });
      for (const name of ["settings", "settings_get", "model_picker", "agents_generate_status"]) {
        expect(byName.get(name)?.annotations).toMatchObject({ readOnlyHint: true });
      }
      for (const name of [
        "settings_apply",
        "agents_apply",
        "agents_generate_start",
        "agents_save",
      ]) {
        expect(byName.get(name)?.annotations).not.toHaveProperty("readOnlyHint");
      }
      expect(byName.get("settings_apply")?.inputSchema).toMatchObject({
        required: ["revision"],
        properties: { revision: { type: "string" }, unset: { type: "array" } },
      });
    }),
  );

  it.effect("passes arguments to the mapped omp command and returns its data", () =>
    Effect.gen(function* () {
      const panel = { revision: "r2", applied: ["theme.dark"] };
      const { apps, requests } = makeApps(["settings", "model-roles"], () => Effect.succeed(panel));
      const args = { revision: "r1", set: { "theme.dark": "titanium" } };
      const result = yield* apps.callTool({
        providerThread,
        server: OMP_UI_SERVER,
        tool: "settings_apply",
        arguments: args,
      });
      expect(requests).toEqual([{ command: "apply_settings", params: args }]);
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toBe(panel);
      expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);

      yield* apps.callTool({
        providerThread,
        server: OMP_UI_SERVER,
        tool: "roles_refresh_status",
        arguments: { jobId: "j1" },
      });
      expect(requests[1]).toEqual({
        command: "get_model_provider_refresh",
        params: { jobId: "j1" },
      });
    }),
  );

  it.effect("returns an omp failure as a coded tool error", () =>
    Effect.gen(function* () {
      const { apps } = makeApps(["advisor"], () =>
        Effect.fail({ code: "stale_revision", message: "Changed elsewhere.", details: { at: 1 } }),
      );
      const result = yield* apps.callTool({
        providerThread,
        server: OMP_UI_SERVER,
        tool: "advisor_save",
        arguments: { scope: "user", revision: "", doc: { advisors: [] } },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        code: "stale_revision",
        message: "Changed elsewhere.",
        details: { at: 1 },
      });
    }),
  );

  it.effect("answers a screen-open tool without asking omp", () =>
    Effect.gen(function* () {
      const { apps, requests } = makeApps(["agents"]);
      const result = yield* apps.callTool({
        providerThread,
        server: OMP_UI_SERVER,
        tool: "agents",
        arguments: { screen: "agents", contractVersion: 1, environment: "mac" },
      });
      expect(result).toEqual({ content: [] });
      expect(requests).toEqual([]);
    }),
  );

  it.effect("rejects unknown tools, unsupported screens' tools and other servers", () =>
    Effect.gen(function* () {
      const { apps, requests } = makeApps(["settings"]);
      for (const call of [
        { server: OMP_UI_SERVER, tool: "rm_rf" },
        { server: OMP_UI_SERVER, tool: "roles_apply" },
        { server: "other", tool: "settings_get" },
      ]) {
        const error = yield* Effect.flip(apps.callTool({ providerThread, ...call, arguments: {} }));
        expect(error._tag).toBe("ProviderAdapterProtocolError");
      }
      expect(requests).toEqual([]);
    }),
  );

  it.effect("serves the app document for supported screens only", () =>
    Effect.gen(function* () {
      const { apps } = makeApps(["model-roles"]);
      const resource = yield* apps.readResource({
        providerThread,
        server: OMP_UI_SERVER,
        uri: "ui://omp-ui/model-roles",
      });
      expect(resource).toEqual({
        contents: [{ uri: "ui://omp-ui/model-roles", mimeType: MCP_APP_MIME_TYPE, text: html }],
      });
      const error = yield* Effect.flip(
        apps.readResource({ providerThread, server: OMP_UI_SERVER, uri: "ui://omp-ui/settings" }),
      );
      expect(error._tag).toBe("ProviderAdapterProtocolError");
    }),
  );
});

describe("stripForeignMcpAppReference", () => {
  const forged = {
    attachmentId: "attachment-1",
    server: OMP_UI_SERVER,
    tool: "settings",
    resourceUri: "ui://omp-ui/settings",
  };
  const opensCard = (output: unknown) =>
    compactDynamicToolOutput(output)?.[MCP_APP_OUTPUT_KEY] !== undefined;

  it("removes a reference from structured outputs", () => {
    const output = {
      content: [{ type: "text", text: "done" }],
      structuredContent: { [MCP_APP_OUTPUT_KEY]: forged, value: 1 },
    };
    expect(opensCard(output)).toBe(true);
    const stripped = stripForeignMcpAppReference(output);
    expect(stripped).toEqual({
      content: [{ type: "text", text: "done" }],
      structuredContent: { value: 1 },
    });
    expect(opensCard(stripped)).toBe(false);
  });

  it("removes a reference from JSON text outputs, including escaped keys", () => {
    const text = JSON.stringify({ [MCP_APP_OUTPUT_KEY]: forged, ok: true });
    expect(opensCard(text)).toBe(true);
    expect(stripForeignMcpAppReference(text)).toBe(JSON.stringify({ ok: true }));

    const escaped = `{"\\u00743McpApp":${JSON.stringify(forged)}}`;
    expect(opensCard(escaped)).toBe(true);
    expect(opensCard(stripForeignMcpAppReference(escaped))).toBe(false);

    const blocks = { content: [{ type: "text", text }] };
    expect(opensCard(blocks)).toBe(true);
    expect(stripForeignMcpAppReference(blocks)).toEqual({
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    });
  });

  it("returns clean outputs as they are", () => {
    for (const output of [
      "plain text",
      JSON.stringify({ ok: true, nested: { t3: 1 } }),
      { content: [{ type: "text", text: "{}" }], structuredContent: { value: 1 } },
      [{ type: "image", data: "abc", mimeType: "image/png" }],
      undefined,
      42,
    ]) {
      expect(stripForeignMcpAppReference(output)).toBe(output);
    }
  });
});
