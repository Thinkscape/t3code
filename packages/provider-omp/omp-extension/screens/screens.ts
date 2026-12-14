/**
 * The screens for one session: resolve the host session, build the four screens' handlers and serve them on the
 * private socket. Reads run at once; writes run one at a time; every request runs in the session's settings scope.
 */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { createAdvisorConfigHandlers } from "./advisor-config.ts";
import { createAgentsHandlers } from "./agents.ts";
import { resolveHostSession } from "./host.ts";
import { createModelRolesHandlers } from "./model-roles.ts";
import { decodeParams } from "./params.ts";
import { ScreenError, type ScreenHandlers } from "./screen-error.ts";
import { createSettingsPanelHandlers } from "./settings-panel.ts";
import { type SocketResponse, type SocketServer, startSocketServer } from "./socket-server.ts";

export const SCREENS = ["settings", "model-roles", "advisor", "agents"] as const;

/** Commands that write settings or files: they run one at a time, in arrival order. */
const WRITE_COMMANDS: Readonly<Record<string, true>> = {
  apply_settings: true,
  apply_model_roles: true,
  save_advisor_config: true,
  apply_agents: true,
  save_generated_agent: true,
};

export type ScreensStart =
  | { server: SocketServer; session: "api" | "registry" }
  | { reason: string };

/** Serve the screens of `ctx`'s session on `socketPath`; the reason when its host session cannot be resolved. */
export function startScreens(
  ctx: ExtensionContext,
  thinkingLevel: () => ConfiguredThinkingLevel | undefined,
  socketPath: string,
  token: string,
): ScreensStart {
  const host = resolveHostSession(ctx, thinkingLevel);
  if ("reason" in host) return host;
  const handlers: ScreenHandlers = {
    ...createSettingsPanelHandlers(host),
    ...createModelRolesHandlers(host),
    ...createAdvisorConfigHandlers(host),
    ...createAgentsHandlers(host),
  };
  let writes: Promise<unknown> = Promise.resolve();

  const run = async (command: string, params: Record<string, unknown>): Promise<unknown> => {
    const decoded = decodeParams(command, params);
    return withActiveSettings(host.settings, () => handlers[command]!(decoded));
  };

  const server = startSocketServer(
    socketPath,
    token,
    async ({ id, command, params }): Promise<SocketResponse> => {
      if (!Object.hasOwn(handlers, command)) {
        return {
          id,
          success: false,
          error: `Unknown command: ${command}`,
          code: "unknown_command",
        };
      }
      try {
        let result: Promise<unknown>;
        if (Object.hasOwn(WRITE_COMMANDS, command)) {
          result = writes.then(() => run(command, params));
          writes = result.catch(() => undefined);
        } else {
          result = run(command, params);
        }
        return { id, success: true, data: await result };
      } catch (error) {
        if (error instanceof ScreenError) {
          return {
            id,
            success: false,
            error: error.message,
            code: error.code,
            ...(error.details.length > 0 ? { details: [...error.details] } : {}),
          };
        }
        return {
          id,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  return { server, session: host.source };
}
