import type { OrchestratorFixtureInput } from "../../shared.ts";

/** omp's screens extension reports `settings`, so the command opens a card, not a run. */
export const OMP_SETTINGS_SCREEN_COMMAND = "/settings";

export function ompSettingsScreenInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: OMP_SETTINGS_SCREEN_COMMAND }] };
}
