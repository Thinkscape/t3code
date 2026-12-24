import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../../OrchestratorScenario.ts";
import { field } from "../../shared.ts";
import { assertOmpReplayRun, ompInboundFrames, ompOutboundFrames } from "../simple/output.ts";
import { OMP_SETTINGS_SCREEN_COMMAND } from "./input.ts";

/**
 * The card's own calls reach omp's screens extension over its private socket, which replay does
 * not carry; provider-omp's socket tests and `omp:live` cover them.
 */
export function assertOmpSettingsScreenOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const report = ompInboundFrames(transcript, "extension_ui_request").find(
    (frame) => field(frame, "widgetKey") === "t3-code:screens",
  );
  const lines = field(report, "widgetLines");
  const reported: unknown = Array.isArray(lines) ? JSON.parse(String(lines[0])) : undefined;
  assert.deepInclude(reported, { protocol: 1 });
  assert.include(field(reported, "screens"), "settings");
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
