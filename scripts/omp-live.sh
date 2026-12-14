#!/usr/bin/env bash
# Live screens test for the omp provider (see FORK.md): drives the omp binary in $T3_OMP_BIN with the generated
# screens extension and exercises every screen command. Not part of the hermetic omp:gates; exit 0 = green.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

if [ -z "${T3_OMP_BIN:-}" ]; then
  echo "omp:live: set T3_OMP_BIN to the omp binary to test" >&2
  exit 1
fi

echo "==> screens extension generated file current"
node packages/provider-omp/scripts/generate-screens-extension.ts --check
echo "==> live screens test against $("$T3_OMP_BIN" --version)"
vp run --filter @t3tools/provider-omp omp:live
