#!/usr/bin/env bash
# Fork gates for the omp provider (see FORK.md). Runs without a live omp binary; exit 0 = green.
# Needs the workspace's node_modules/.bin on PATH (vp) and the upstream nightly tags fetched.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

step() {
  printf '\n==> %s\n' "$*"
}

base=$(git describe --tags --abbrev=0 --match 'v*-nightly.*' HEAD) || {
  echo "omp:gates: no upstream nightly tag in HEAD's history; run git fetch upstream --tags" >&2
  exit 1
}

step "client protocol unchanged"
# Official desktop/iOS clients cannot be modified; the fork must never touch the wire version.
git diff --exit-code "$base" -- packages/contracts/src/environment.ts
step "screens extension generated file current"
node packages/provider-omp/scripts/generate-screens-extension.ts --check
# Upstream's check runs format, lint and type checking with the Effect build of Oxlint.
step "workspace check"
vp run check
step "knip"
vp run knip:check
step "provider-omp tests"
vp run --filter @t3tools/provider-omp test
step "omp replay fixtures"
(cd apps/server && vp test run src/orchestration-v2/testkit/OmpReplayFixtures.integration.test.ts)
step "omp:gates green"
