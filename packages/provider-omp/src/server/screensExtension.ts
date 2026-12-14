// oxlint-disable effecttsgo/node-builtin-import -- The extension's content hash and the socket token are synchronous node:crypto helpers.
/**
 * The screens extension T3 injects into every omp session: omp serves the screen cards' commands
 * over a private unix socket (`screensSocket.ts`) and reports its screens as a widget.
 */
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { OMP_SCREENS_EXTENSION_FILES } from "./ompScreensExtension.generated.ts";

/** The extension listens on this socket path when both variables are set. */
export const T3_OMP_SCREENS_SOCKET_ENV = "T3_OMP_SCREENS_SOCKET";
/** Every request on the socket carries this token. */
export const T3_OMP_SCREENS_TOKEN_ENV = "T3_OMP_SCREENS_TOKEN";

const OMP_SCREENS_EXTENSION_ENTRY = "index.ts";

/** Content-addressed, so concurrent servers and older materializations never collide. */
const OMP_SCREENS_EXTENSION_HASH = (() => {
  const hash = NodeCrypto.createHash("sha256");
  for (const name of Object.keys(OMP_SCREENS_EXTENSION_FILES).toSorted()) {
    hash.update(`${name}\0${OMP_SCREENS_EXTENSION_FILES[name]}\0`);
  }
  return hash.digest("hex").slice(0, 16);
})();

/**
 * Writes the extension's files to `<cacheDir>/omp-t3-screens/<content hash>/` and returns its
 * entry file. Files are written into a staging directory that is renamed into place, so concurrent
 * omp launches never load a partial extension.
 */
export const materializeOmpScreensExtension = Effect.fn("materializeOmpScreensExtension")(
  function* (cacheDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const root = `${cacheDir.replace(/\\/g, "/")}/omp-t3-screens`;
    const dir = `${root}/${OMP_SCREENS_EXTENSION_HASH}`;
    const entry = `${dir}/${OMP_SCREENS_EXTENSION_ENTRY}`;
    if (yield* fs.exists(entry)) return entry;
    yield* fs.makeDirectory(root, { recursive: true });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const staging = yield* fs.makeTempDirectoryScoped({ directory: root });
        for (const [name, source] of Object.entries(OMP_SCREENS_EXTENSION_FILES)) {
          const file = `${staging}/${name}`;
          const parent = file.slice(0, file.lastIndexOf("/"));
          if (parent !== staging) yield* fs.makeDirectory(parent, { recursive: true });
          yield* fs.writeFileString(file, source);
        }
        // Another launch may have renamed its identical copy into place first.
        yield* fs
          .rename(staging, dir)
          .pipe(
            Effect.catch((error) =>
              Effect.flatMap(fs.exists(entry), (exists) =>
                exists ? Effect.void : Effect.fail(error),
              ),
            ),
          );
      }),
    );
    return entry;
  },
);

/** One omp process's socket and token. */
export interface OmpScreensTransport {
  readonly extensionPath: string;
  readonly socketPath: string;
  readonly token: string;
}

/**
 * A private directory for one omp process's socket, removed when `scope` closes. mkdtemp
 * creates it 0700; the path stays short because macOS limits unix socket paths to 104 bytes.
 */
export const makeOmpScreensTransport = Effect.fn("makeOmpScreensTransport")(function* (
  extensionPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-omp-" });
  return {
    extensionPath,
    socketPath: `${dir}/s.sock`,
    token: NodeCrypto.randomBytes(32).toString("hex"),
  } satisfies OmpScreensTransport;
});
