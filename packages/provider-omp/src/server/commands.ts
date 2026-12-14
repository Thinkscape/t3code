import { type ServerProviderSkill, type ServerProviderSlashCommand } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import { OMP_SCREEN_COMMANDS, type OmpScreen } from "./screenTools.ts";

// Native mode arguments must reach the command dispatcher rather than become summary instructions.
const OMP_COMPACT_SLASH_COMMAND: ServerProviderSlashCommand = {
  name: "compact",
  description: "Summarize the conversation and reduce context usage",
  input: { hint: "[soft|remote|snapcompact] or instructions" },
};

export interface OmpCompactCommand {
  readonly customInstructions?: string;
}

export function parseOmpCompactCommand(text: string): OmpCompactCommand | null {
  const trimmed = text.trim();
  if (trimmed === "/compact") return {};
  if (!trimmed.startsWith("/compact")) return null;
  const rest = trimmed.slice("/compact".length);
  if (rest.length === 0) return {};
  if (!/^\s/.test(rest)) return null;
  const customInstructions = rest.trim();
  if (/^(soft|remote|snapcompact)(?:\s|$)/.test(customInstructions)) return null;
  return customInstructions.length === 0 ? {} : { customInstructions };
}

// omp's RPC mode does not list its terminal-only screen commands; T3 opens them as cards.
// Descriptions are omp's own (`/roles` is T3's name for omp's model-roles screen).
const OMP_SCREEN_SLASH_COMMANDS: ReadonlyArray<{
  readonly screen: OmpScreen;
  readonly command: ServerProviderSlashCommand;
}> = [
  { screen: "settings", command: { name: "settings", description: "Open settings menu" } },
  { screen: "model-roles", command: { name: "roles", description: "Manage model roles" } },
  {
    screen: "agents",
    command: {
      name: "agents",
      description: "Open the agents hub (per-agent model, prewalk, and advisor)",
    },
  },
];

/**
 * The screen whose card `text` opens: exactly one of `OMP_SCREEN_COMMANDS`, with no arguments,
 * for a screen the connected omp supports. Anything else reaches omp unchanged.
 */
export function parseOmpScreenCommand(
  text: string,
  screens: ReadonlySet<OmpScreen>,
): OmpScreen | null {
  if (screens.size === 0) return null;
  const normalized = text.trim().split(/\s+/).join(" ");
  for (const screen of screens) {
    if (OMP_SCREEN_COMMANDS[screen] === normalized) return screen;
  }
  return null;
}

export function withOmpBuiltinSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
  screens: ReadonlySet<OmpScreen> = new Set(),
): ReadonlyArray<ServerProviderSlashCommand> {
  const names = new Set(commands.map((command) => command.name));
  const screenCommands = OMP_SCREEN_SLASH_COMMANDS.flatMap(({ screen, command }) =>
    screens.has(screen) && !names.has(command.name) ? [command] : [],
  );
  const withScreens = screenCommands.length === 0 ? commands : [...commands, ...screenCommands];
  return names.has("compact") ? withScreens : [OMP_COMPACT_SLASH_COMMAND, ...withScreens];
}

export interface OmpDiscoveredCommands {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

function normalizeOmpSkillScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const normalized = scope.trim().toLowerCase();
  if (normalized === "global" || normalized === "personal") return "user";
  if (normalized === "workspace" || normalized === "local") return "project";
  return scope;
}

export function parseOmpDiscoveredCommands(data: unknown): OmpDiscoveredCommands {
  const commands = recordField(data, "commands");
  if (!Array.isArray(commands)) return { slashCommands: [], skills: [] };
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  const skills: Array<ServerProviderSkill> = [];
  for (const command of commands) {
    const commandName = recordString(command, "name");
    if (commandName === undefined || commandName.length === 0) continue;
    const description = recordString(command, "description");
    if (recordString(command, "source") === "skill") {
      const name = commandName.startsWith("skill:")
        ? commandName.slice("skill:".length)
        : commandName;
      if (name.length === 0) continue;
      const sourceInfo = recordField(command, "sourceInfo");
      const commandInterface = recordField(command, "interface");
      const path =
        recordString(sourceInfo, "path") ?? recordString(command, "path") ?? `omp:skill:${name}`;
      const scope = normalizeOmpSkillScope(
        recordString(sourceInfo, "scope") ?? recordString(command, "location"),
      );
      const displayName =
        recordString(command, "displayName") ??
        recordString(sourceInfo, "displayName") ??
        recordString(commandInterface, "displayName");
      const shortDescription =
        recordString(command, "shortDescription") ??
        recordString(sourceInfo, "shortDescription") ??
        recordString(commandInterface, "shortDescription");
      skills.push({
        name,
        path,
        enabled: true,
        ...(description === undefined ? {} : { description }),
        ...(scope === undefined ? {} : { scope }),
        ...(displayName === undefined ? {} : { displayName }),
        ...(shortDescription === undefined ? {} : { shortDescription }),
      });
      continue;
    }
    const hint = recordString(recordField(command, "input"), "hint");
    slashCommands.push({
      name: commandName,
      ...(hint === undefined ? {} : { input: { hint } }),
      ...(description === undefined ? {} : { description }),
    });
  }
  return { slashCommands, skills };
}

function recordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

function recordString(input: unknown, key: string): string | undefined {
  const value = recordField(input, key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
