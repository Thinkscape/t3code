import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { OMP_SCREENS_EXTENSION_FILES } from "./ompScreensExtension.generated.ts";
import { materializeOmpScreensExtension } from "./screensExtension.ts";

describe("omp screens extension", () => {
  it.effect("writes the extension once into a content-addressed directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "omp-screens-ext-" });
      const [first, second] = yield* Effect.all(
        [materializeOmpScreensExtension(cacheDir), materializeOmpScreensExtension(cacheDir)],
        { concurrency: "unbounded" },
      );
      assert.equal(first, second);
      assert.match(first, /\/omp-t3-screens\/[0-9a-f]{16}\/index\.ts$/u);
      const dir = first.slice(0, -"/index.ts".length);
      for (const [name, source] of Object.entries(OMP_SCREENS_EXTENSION_FILES)) {
        assert.equal(yield* fs.readFileString(`${dir}/${name}`), source);
      }
      // Racing launches leave no staging directories behind.
      assert.deepEqual(yield* fs.readDirectory(`${cacheDir}/omp-t3-screens`), [
        dir.slice(dir.lastIndexOf("/") + 1),
      ]);
      assert.equal(yield* materializeOmpScreensExtension(cacheDir), first);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
