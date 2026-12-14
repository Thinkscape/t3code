import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";

import { OMP_REPLAY_FIXTURES } from "./fixtures/omp/index.ts";
import { runOmpReplayFixture } from "./fixtures/omp/replay.ts";

// omp fixtures live in their own list (fixtures/omp), so this mirrors itRunsReplayFixtures over it.
describe("omp replay fixtures", () => {
  it.effect.each(
    OMP_REPLAY_FIXTURES.flatMap((fixture) =>
      fixture.providers.map(
        (provider) => [fixture.name, provider.driver, fixture, provider] as const,
      ),
    ),
  )("runs %s/%s through OrchestratorV2 using deterministic replay", ([, , fixture, provider]) =>
    runOmpReplayFixture(fixture, provider).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});
