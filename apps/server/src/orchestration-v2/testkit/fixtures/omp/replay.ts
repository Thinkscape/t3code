// The omp fixtures' replay runner. A fixture whose app card the user then drives makes MCP App tool
// calls after its steps, through T3's McpAppRequests as a client's `mcpApps.callTool` does, while
// the provider session is still open. Upstream's runner has no such step, so those fixtures run
// here on upstream's harness parts; the rest go through `runReplayFixture` unchanged.
import type { McpAppCallToolResult, ProviderReplayTranscript, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as McpAppRequests from "../../../../mcpApps/McpAppRequests.ts";
import { OmpOrchestratorReplayHarness } from "../../../Adapters/OmpAdapterV2.testkit.ts";
import * as CommandOutputRecorder from "../../CommandOutputRecorder.ts";
import { provideDeterministicTestRuntime } from "../../DeterministicRuntime.ts";
import {
  runOrchestratorV2Scenario,
  type OrchestratorV2ScenarioResult,
} from "../../OrchestratorScenario.ts";
import { readReplayFixtureTranscript, runReplayFixture } from "../../ProviderReplayFixtures.ts";
import {
  enabledInstanceSettings,
  layerWithRegistry,
  runOrchestratorV2ProviderReplayScenario,
  type OrchestratorV2ProviderReplayHarness,
  type OrchestratorV2ProviderReplayScenario,
  type ProviderReplayLayerOptions,
} from "../../ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "../../ReplayRuntimeInstructions.ts";
import {
  materializeFixtureInput,
  type OrchestratorReplayFixture,
  type ProviderOrchestratorReplayVariant,
} from "../shared.ts";

/** One MCP App tool call on the card a fixture's steps opened. */
export interface OmpAppCall {
  /** The card's dynamic_tool `toolName`, such as `omp-ui.settings`. */
  readonly card: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

interface OmpAppCalls {
  readonly calls: ReadonlyArray<OmpAppCall>;
  /** Checks each call's result, in call order, against the transcript. */
  readonly assertResults: (
    results: ReadonlyArray<McpAppCallToolResult>,
    transcript: ProviderReplayTranscript,
  ) => void;
}

export interface OmpReplayVariant extends ProviderOrchestratorReplayVariant {
  readonly appCalls?: OmpAppCalls;
}

export interface OmpReplayFixture extends OrchestratorReplayFixture {
  readonly providers: ReadonlyArray<OmpReplayVariant>;
}

interface OmpScenarioResult extends OrchestratorV2ScenarioResult {
  readonly appCallResults: ReadonlyArray<McpAppCallToolResult>;
}

/**
 * Runs the scenario as `runOrchestratorV2ProviderReplayScenario` does, then makes the app calls
 * on the first projected thread before the session closes.
 */
export function runOmpScenario<Transcript extends ProviderReplayTranscript, Error>(
  scenario: OrchestratorV2ProviderReplayScenario<Transcript>,
  harness: OrchestratorV2ProviderReplayHarness<Transcript, Error>,
  options: ProviderReplayLayerOptions,
  appCalls: ReadonlyArray<OmpAppCall>,
) {
  if (appCalls.length === 0) {
    return runOrchestratorV2ProviderReplayScenario(scenario, harness, options).pipe(
      Effect.map((result): OmpScenarioResult => ({ ...result, appCallResults: [] })),
    );
  }
  const replayGate = makeProviderReplayGate(
    scenario.steps?.flatMap((step) =>
      step.type === "release_replay_gate" || step.type === "release_replay_gate_after_waiting"
        ? [step.label]
        : [],
    ) ?? [],
  );
  const layer = layerWithRegistry(
    scenario,
    harness.makeProviderAdapterRegistryLayer(scenario.transcript, { replayGate }),
    options,
  );
  return Effect.gen(function* () {
    const result = yield* runOrchestratorV2Scenario(scenario, { replayGate });
    const threadId: ThreadId | undefined = scenario.projectionThreadIds?.[0];
    const turnItems = (threadId === undefined ? undefined : result.projections.get(threadId))
      ?.turnItems;
    const mcpApps = yield* McpAppRequests.McpAppRequests;
    const appCallResults = yield* Effect.forEach(appCalls, (call) => {
      const card = turnItems?.find(
        (item) => item.type === "dynamic_tool" && item.toolName === call.card,
      );
      if (threadId === undefined || card === undefined) {
        return Effect.die(new Error(`${scenario.name} opened no ${call.card} card to call`));
      }
      return mcpApps.callTool({
        threadId,
        itemId: card.id,
        name: call.name,
        arguments: call.arguments,
      });
    });
    const recorder = yield* CommandOutputRecorder.CommandOutputRecorder;
    return {
      ...result,
      commandOutput: yield* recorder.snapshot,
      appCallResults,
    } satisfies OmpScenarioResult;
  }).pipe(Effect.provide(layer));
}

/** Replays an app-call fixture with the checks it needs; see `runReplayFixture` for the rest. */
const replayWithAppCalls = Effect.fn("replayOmpAppCallFixture")(function* (
  fixture: OmpReplayFixture,
  variant: OmpReplayVariant,
  appCalls: OmpAppCalls,
) {
  const recorded = yield* readReplayFixtureTranscript(variant.transcriptFile);
  const transcript = yield* OmpOrchestratorReplayHarness.decodeTranscript(
    materializeReplayTranscriptRuntimeInstructions(recorded, {
      driver: variant.driver,
      model: variant.modelSelection.model,
    }),
  );
  const fixtureInput = fixture.buildInput();
  const workspace = yield* checkpointWorkspace(fixture.name, fixtureInput.workspaceFiles);
  const materialized = yield* materializeFixtureInput({
    scenario: fixture.name,
    fixtureInput,
    driver: variant.driver,
    modelSelection: variant.modelSelection,
  }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);
  const result = yield* runOmpScenario(
    {
      name: `${fixture.name}/${variant.driver}`,
      transcript,
      commands: materialized.commands,
      steps: materialized.steps,
      projectionThreadIds: materialized.projectionThreadIds,
      runtimePolicyOverride: { ...variant.runtimePolicyOverride, cwd: workspace },
    },
    OmpOrchestratorReplayHarness,
    { settings: enabledInstanceSettings(variant) },
    appCalls.calls,
  ).pipe(provideDeterministicTestRuntime);
  variant.assertOutput(result, transcript);
  appCalls.assertResults(result.appCallResults, transcript);
  return result;
});

/** Replays one omp fixture variant through OrchestratorV2. */
export function runOmpReplayFixture(fixture: OmpReplayFixture, variant: OmpReplayVariant) {
  return variant.appCalls === undefined
    ? runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver: variant,
        harness: OmpOrchestratorReplayHarness,
      })
    : replayWithAppCalls(fixture, variant, variant.appCalls).pipe(Effect.scoped);
}
