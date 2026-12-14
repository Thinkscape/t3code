import type { OrchestratorFixtureInput } from "../../shared.ts";
import type { OmpAppCall } from "../replay.ts";

/** omp's ready frame lists `settings` in hostScreens, so the command opens a card, not a run. */
export const OMP_SETTINGS_SCREEN_COMMAND = "/settings";

export function ompSettingsScreenInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: OMP_SETTINGS_SCREEN_COMMAND }] };
}

/** The card's first read, as the app makes it on load. */
export const OMP_SETTINGS_SCREEN_APP_CALLS: ReadonlyArray<OmpAppCall> = [
  { card: "omp-ui.settings", name: "settings_get", arguments: {} },
];
