// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a standalone Node script, without Effect.
// Typechecks the omp screens extension (omp-extension/screens/) against an omp source checkout whose dependencies
// are installed: `OMP_SRC=<omp checkout> vp run --filter @t3tools/provider-omp screens:typecheck`. T3's own checks
// skip these files (omp-extension/tsconfig.json sets noCheck), since omp, not T3, resolves their imports.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const ompSrc = process.env.OMP_SRC;
if (
  !ompSrc ||
  !NodeFS.existsSync(NodePath.join(ompSrc, "node_modules", "@oh-my-pi", "pi-coding-agent"))
) {
  console.error(
    "screens:typecheck: set OMP_SRC to an omp source checkout with its dependencies installed",
  );
  process.exit(1);
}

const packageDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
// Linked into a scratch directory beside omp's node_modules; preserveSymlinks resolves the extension's
// `@oh-my-pi/*` imports from there, through the packages' own exports, as omp does at load time.
const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-omp-screens-tsc-"));
try {
  NodeFS.symlinkSync(
    NodePath.resolve(ompSrc, "node_modules"),
    NodePath.join(scratch, "node_modules"),
  );
  NodeFS.symlinkSync(
    NodePath.join(packageDir, "omp-extension", "screens"),
    NodePath.join(scratch, "screens"),
  );
  NodeFS.writeFileSync(
    NodePath.join(scratch, "tsconfig.json"),
    JSON.stringify({
      extends: NodePath.resolve(ompSrc, "tsconfig.base.json"),
      compilerOptions: {
        preserveSymlinks: true,
        allowImportingTsExtensions: true,
        typeRoots: [
          NodePath.resolve(ompSrc, "types"),
          NodePath.resolve(ompSrc, "node_modules", "@types"),
        ],
      },
      include: ["screens/*.ts"],
    }),
  );
  const result = NodeChildProcess.spawnSync(
    "effect-tsgo",
    ["tsc", "--noEmit", "-p", "tsconfig.json"],
    {
      cwd: scratch,
      stdio: "inherit",
    },
  );
  process.exitCode = result.status ?? 1;
} finally {
  NodeFS.rmSync(scratch, { recursive: true, force: true });
}
