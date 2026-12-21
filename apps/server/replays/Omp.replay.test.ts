import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";

import { OmpOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/OmpAdapter.testkit.ts";
import { OMP_REPLAY_FIXTURES } from "../testkit/fixtures/omp/index.ts";
import { runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

// omp fixtures live in their own list (fixtures/omp), so this mirrors itRunsReplayFixtures over it.
describe("omp replay fixtures", () => {
  it.effect.each(
    OMP_REPLAY_FIXTURES.flatMap((fixture) =>
      fixture.providers.map(
        (provider) => [fixture.name, provider.driver, fixture, provider] as const,
      ),
    ),
  )("runs %s/%s through OrchestratorV2 using deterministic replay", ([, , fixture, provider]) =>
    runReplayFixture({
      fixtureName: fixture.name,
      buildInput: fixture.buildInput,
      driver: provider,
      harness: OmpOrchestratorReplayHarness,
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});
