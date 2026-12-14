import { assert } from "@effect/vitest";
import type { McpAppCallToolResult, ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../../OrchestratorScenario.ts";
import { field } from "../../shared.ts";
import { assertOmpReplayRun, ompInboundFrames, ompOutboundFrames } from "../simple/output.ts";
import { OMP_SETTINGS_SCREEN_COMMAND } from "./input.ts";

export function assertOmpSettingsScreenOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const [ready] = ompInboundFrames(transcript, "ready");
  const hostScreens = field(ready, "hostScreens");
  assert.isTrue(
    Array.isArray(hostScreens) && hostScreens.includes("settings"),
    "the recorded omp must advertise the settings screen",
  );
  const projection = assertOmpReplayRun(result, transcript, {
    runStatuses: ["completed"],
    itemTypes: ["user_message", "dynamic_tool", "checkpoint"],
    userMessages: [OMP_SETTINGS_SCREEN_COMMAND],
  });
  // The command never reaches omp, so no agent run starts.
  assert.deepEqual(ompOutboundFrames(transcript, "prompt"), []);
  const card = projection.turnItems.find((item) => item.type === "dynamic_tool");
  assert.equal(card?.status, "completed");
  assert.equal(card?.type === "dynamic_tool" ? card.toolName : undefined, "omp-ui.settings");
  const input = card?.type === "dynamic_tool" ? card.input : undefined;
  assert.deepInclude(input, { screen: "settings", contractVersion: 1 });
  assert.isNotEmpty(field(input, "environment"));
  const app = field(card?.type === "dynamic_tool" ? card.output : undefined, "t3McpApp");
  assert.deepInclude(app, {
    server: "omp-ui",
    tool: "settings",
    resourceUri: "ui://omp-ui/settings",
  });
  assert.match(String(field(app, "attachmentId")), /-html$/u);
}

/** `settings_get` reaches omp as `get_settings_panel` and returns omp's panel as structured content. */
export function assertOmpSettingsScreenAppCalls(
  results: ReadonlyArray<McpAppCallToolResult>,
  transcript: ProviderReplayTranscript,
) {
  const requests = ompOutboundFrames(transcript, "get_settings_panel");
  assert.lengthOf(requests, 1);
  const [request] = requests;
  const response = ompInboundFrames(transcript, "response").find(
    (frame) =>
      field(frame, "command") === "get_settings_panel" &&
      field(frame, "id") === field(request, "id"),
  );
  assert.equal(field(response, "success"), true);
  const panel = field(response, "data");
  assert.isString(field(panel, "revision"));
  assert.isNotEmpty(field(panel, "tabs"));
  assert.isNotEmpty(field(panel, "entries"));
  assert.deepEqual(results, [
    {
      content: [{ type: "text", text: "Read omp settings succeeded." }],
      structuredContent: panel,
    },
  ]);
}
