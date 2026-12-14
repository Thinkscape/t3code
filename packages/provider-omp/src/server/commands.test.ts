import { expect, it } from "@effect/vitest";

import {
  parseOmpDiscoveredCommands,
  parseOmpCompactCommand,
  parseOmpScreenCommand,
  withOmpBuiltinSlashCommands,
} from "./commands.ts";

it("maps current Omp skill metadata to T3's user and project skill scopes", () => {
  expect(
    parseOmpDiscoveredCommands({
      commands: [
        {
          name: "skill:global-review",
          description: "Review changes.",
          source: "skill",
          sourceInfo: {
            path: "/home/test/.agents/skills/global-review/SKILL.md",
            scope: "user",
          },
        },
        {
          name: "skill:project-deploy",
          description: "Deploy this project.",
          source: "skill",
          sourceInfo: {
            path: "/workspace/.agents/skills/project-deploy/SKILL.md",
            scope: "project",
          },
        },
        { name: "hello", description: "Say hello.", source: "extension" },
      ],
    }),
  ).toEqual({
    skills: [
      {
        name: "global-review",
        description: "Review changes.",
        path: "/home/test/.agents/skills/global-review/SKILL.md",
        scope: "user",
        enabled: true,
      },
      {
        name: "project-deploy",
        description: "Deploy this project.",
        path: "/workspace/.agents/skills/project-deploy/SKILL.md",
        scope: "project",
        enabled: true,
      },
    ],
    slashCommands: [{ name: "hello", description: "Say hello." }],
  });
});

it("preserves OMP native command hints and exact thinking metadata", () => {
  expect(
    parseOmpDiscoveredCommands({
      commands: [
        {
          name: "switch",
          source: "builtin",
          description: "Switch model",
          input: { hint: "[model]" },
        },
      ],
    }).slashCommands,
  ).toEqual([{ name: "switch", description: "Switch model", input: { hint: "[model]" } }]);
});

it.each([
  "soft",
  "remote",
  "snapcompact",
  "soft retain goals",
  "remote retain goals",
  "snapcompact retain goals",
])("leaves native compact mode %s to the native command dispatcher", (mode) => {
  expect(parseOmpCompactCommand(`/compact ${mode}`)).toBeNull();
});
it("retains custom compaction instructions and the native advertised mode hints", () => {
  expect(parseOmpCompactCommand("/compact")).toEqual({});
  expect(parseOmpCompactCommand("/compact retain goals")).toEqual({
    customInstructions: "retain goals",
  });
  const commands = [{ name: "compact", input: { hint: "soft|remote|snapcompact" } }];
  expect(withOmpBuiltinSlashCommands(commands)).toEqual(commands);
});

it("opens a screen only for its exact command on an omp that supports it", () => {
  const screens = new Set(["settings", "model-roles", "advisor", "agents"] as const);
  expect(parseOmpScreenCommand("  /settings\n", screens)).toBe("settings");
  expect(parseOmpScreenCommand("/roles", screens)).toBe("model-roles");
  expect(parseOmpScreenCommand("/advisor  configure", screens)).toBe("advisor");
  expect(parseOmpScreenCommand("/agents", screens)).toBe("agents");
  for (const text of ["/settings foo", "/advisor", "/advisor configure now", "/settingsx"]) {
    expect(parseOmpScreenCommand(text, screens)).toBeNull();
  }
  expect(parseOmpScreenCommand("/settings", new Set(["agents"] as const))).toBeNull();
  expect(parseOmpScreenCommand("/settings", new Set())).toBeNull();
});

it("advertises the screen commands the connected omp supports, keeping omp's own", () => {
  const commands = [
    { name: "compact" },
    { name: "agents", description: "omp's agents" },
    { name: "advisor", input: { hint: "[on|off|status|dump [raw]|configure]" } },
  ];
  expect(
    withOmpBuiltinSlashCommands(commands, new Set(["settings", "model-roles", "agents"] as const)),
  ).toEqual([
    ...commands,
    { name: "settings", description: "Open settings menu" },
    { name: "roles", description: "Manage model roles" },
  ]);
  expect(withOmpBuiltinSlashCommands(commands, new Set())).toEqual(commands);
});
