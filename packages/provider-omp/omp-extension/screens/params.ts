/**
 * Param validation of the screen commands, from the host-screens branch's wire definitions
 * (`modes/rpc/wire/{settingsPanel,modelRoles,advisorConfig,agents}.ts`, without their docs). A command whose params
 * fail fails `invalid` with one detail per problem before its handler runs.
 */
import { type } from "@oh-my-pi/omptype";
import {
  ADVISOR_REVIEW_MODES,
  ADVISOR_SESSION_SCOPES,
  ADVISOR_SYNC_BACKLOG_MODES,
} from "./advisor-config.ts";
import { ScreenError } from "./screen-error.ts";

const literals = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(" | ");

const JSON_OBJECT = "Record<string, unknown>";

/** Param schema alias of each command that takes params. */
const PARAMS_ALIAS: Readonly<Record<string, string>> = {
  get_settings_panel: "GetSettingsPanelParams",
  apply_settings: "ApplySettingsParams",
  get_model_picker: "GetModelPickerParams",
  apply_model_roles: "ApplyModelRolesParams",
  start_model_provider_refresh: "StartModelProviderRefreshParams",
  get_model_provider_refresh: "JobParams",
  get_advisor_config: "GetAdvisorConfigParams",
  save_advisor_config: "SaveAdvisorConfigParams",
  apply_agents: "ApplyAgentsParams",
  start_agent_generation: "StartAgentGenerationParams",
  get_agent_generation: "JobParams",
  save_generated_agent: "SaveGeneratedAgentParams",
};

const paramsScope = type.scope({
  ModelRoleScope: "'global' | 'project'",
  ModelRoleAssign: { role: "string", selector: "string", "scope?": "ModelRoleScope" },
  ModelRoleUnassign: { role: "string", "scope?": "ModelRoleScope" },
  AdvisorConfigScope: "'project' | 'user'",
  AdvisorConfigEntry: {
    name: "string",
    "model?": "string",
    "tools?": "string[]",
    "instructions?": "string",
    "enabled?": "boolean",
    "maxNotesPerUpdate?": "number",
    "reviewMode?": literals(ADVISOR_REVIEW_MODES),
    "reviewInterval?": "number",
    "syncBacklog?": literals(ADVISOR_SYNC_BACKLOG_MODES),
    "scope?": literals(ADVISOR_SESSION_SCOPES),
    "includeReasoning?": "boolean",
  },
  WatchdogConfigDoc: {
    "instructions?": "string",
    "maxNotesPerUpdate?": "number",
    advisors: "AdvisorConfigEntry[]",
    "warnings?": "string[]",
  },
  ApplyAgentsOverrides: {
    "model?": "Record<string, string>",
    "prewalk?": "Record<string, string>",
    "advisor?": "Record<string, string>",
  },
  GetSettingsPanelParams: { "draft?": JSON_OBJECT },
  ApplySettingsParams: { revision: "string", "set?": JSON_OBJECT, "unset?": "string[]" },
  GetModelPickerParams: { "query?": "string", "limit?": "number" },
  ApplyModelRolesParams: {
    revision: "string",
    "assign?": "ModelRoleAssign[]",
    "unassign?": "ModelRoleUnassign[]",
    "fallbackChains?": "Record<string, string[]>",
    "cycleOrder?": "string[]",
    "disabledProviders?": "string[]",
  },
  StartModelProviderRefreshParams: { provider: "string" },
  JobParams: { jobId: "string" },
  GetAdvisorConfigParams: { scope: "AdvisorConfigScope" },
  SaveAdvisorConfigParams: {
    scope: "AdvisorConfigScope",
    revision: "string",
    doc: "WatchdogConfigDoc",
  },
  ApplyAgentsParams: {
    revision: "string",
    "disabled?": "string[]",
    "overrides?": "ApplyAgentsOverrides",
  },
  StartAgentGenerationParams: { description: "string" },
  SaveGeneratedAgentParams: { jobId: "string", scope: "'project' | 'user'" },
});

/**
 * `params` decoded against `command`'s param schema; commands without params take any object.
 * @throws ScreenError `invalid` with one detail per problem.
 */
export function decodeParams(
  command: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!Object.hasOwn(PARAMS_ALIAS, command)) return params;
  const decoded = paramsScope.resolve(PARAMS_ALIAS[command]!)(params);
  if (decoded instanceof type.errors) {
    throw new ScreenError(
      "invalid",
      `Invalid ${command} request: ${decoded.summary}`,
      decoded.map((problem) => ({
        path: problem.path.map(String).join("."),
        message: problem.problem,
      })),
    );
  }
  return decoded as Record<string, unknown>;
}
