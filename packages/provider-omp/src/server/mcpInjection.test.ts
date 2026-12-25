import { expect, it } from "@effect/vitest";
import { T3_OMP_PLAN_REVIEW_ENV } from "./mcpExtensionSource.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { buildOmpRpcLaunch, ompMcpServerConfig, resolveOmpLaunchArgs } from "./mcpInjection.ts";
import { T3_OMP_SCREENS_SOCKET_ENV, T3_OMP_SCREENS_TOKEN_ENV } from "./screensExtension.ts";

it.each([
  "--restore",
  "--from-claude",
  "--from-codex",
  "--goal",
  "--alias",
  "--cwd",
  "--resume",
  "--continue",
])("reserves native startup lifecycle argument %s in both forms", (flag) => {
  expect(resolveOmpLaunchArgs(`${flag} /fixture/session.jsonl`).ok).toBe(false);
  expect(resolveOmpLaunchArgs(`${flag}=/fixture/session.jsonl`).ok).toBe(false);
});

it.each(["--plan-yolo", "--plan-yolo-into"])(
  "reserves %s, which approves plans unattended without T3's review hook",
  (flag) => {
    expect(resolveOmpLaunchArgs(`${flag} anthropic/claude-opus-5-5`).ok).toBe(false);
  },
);

it.each(["--approval-mode yolo", "--auto-approve", "--yolo", "--approval-mode=write"])(
  "reserves %s, which would override the thread's runtime mode",
  (args) => {
    expect(resolveOmpLaunchArgs(args).ok).toBe(false);
  },
);

it.each([
  ["approval-required", "always-ask"],
  ["auto-accept-edits", "write"],
  ["auto", "always-ask"],
  ["full-access", "yolo"],
] as const)("launches a %s thread with omp's %s approval mode", (runtimeMode, approvalMode) => {
  const launch = buildOmpRpcLaunch({
    launchArgs: ["--model", "anthropic/claude-opus-5-5"],
    environment: {},
    mcpSession: undefined,
    // omp enforces the mode itself, so it holds without the T3 extension too.
    extensionPath: undefined,
    runtimeMode,
  });
  const index = launch.args.indexOf("--approval-mode");
  expect(launch.args[index + 1]).toBe(approvalMode);
  expect(launch.args.lastIndexOf("--approval-mode")).toBe(index);
});

it("gives omp a server's values as written", () => {
  const threadId = ThreadId.make("thread-mcp");
  expect(
    ompMcpServerConfig(
      {
        name: "local",
        transport: {
          type: "stdio",
          command: "local-mcp",
          args: ["--stdio"],
          env: [{ name: "KEY", value: "!not-a-command", sensitive: true }],
        },
      },
      threadId,
    ),
  ).toEqual({
    type: "stdio",
    command: "local-mcp",
    args: ["--stdio"],
    env: { KEY: "!not-a-command", T3CODE_THREAD_ID: threadId, T3CODE_MCP_SERVER: "1" },
    envPolicy: "literal",
  });
  expect(
    ompMcpServerConfig(
      {
        name: "remote",
        transport: {
          type: "http",
          url: "https://remote.test/mcp",
          headers: [{ name: "X-Key", value: "HOME", sensitive: true }],
          oauth: { clientId: "client" },
        },
      },
      threadId,
    ),
  ).toEqual({
    type: "http",
    url: "https://remote.test/mcp",
    headers: { "X-Key": "HOME" },
    headerPolicy: "origin-locked",
    oauth: { clientId: "client" },
  });
});

it("leaves omp's configured approval mode alone without a runtime mode", () => {
  const launch = buildOmpRpcLaunch({
    launchArgs: [],
    environment: {},
    mcpSession: undefined,
    extensionPath: undefined,
  });
  expect(launch.args).not.toContain("--approval-mode");
});

it("starts plan mode only together with the review extension", () => {
  const base = {
    launchArgs: [],
    // An inherited marker must not switch reviews on for a default-mode session.
    environment: { [T3_OMP_PLAN_REVIEW_ENV]: "1" },
    mcpSession: undefined,
  };
  const model = "anthropic/claude-opus-5-5";

  const reviewed = buildOmpRpcLaunch({
    ...base,
    extensionPath: "/fixture/extension.ts",
    planExecutionModel: model,
  });
  expect(reviewed.args.join(" ")).toContain(`--plan-yolo --plan-yolo-into ${model}`);
  expect(reviewed.env[T3_OMP_PLAN_REVIEW_ENV]).toBe("1");

  const withoutExtension = buildOmpRpcLaunch({
    ...base,
    extensionPath: undefined,
    planExecutionModel: model,
  });
  expect(withoutExtension.args).not.toContain("--plan-yolo");
  expect(withoutExtension.env[T3_OMP_PLAN_REVIEW_ENV]).toBeUndefined();

  const defaultMode = buildOmpRpcLaunch({ ...base, extensionPath: "/fixture/extension.ts" });
  expect(defaultMode.args).not.toContain("--plan-yolo");
  expect(defaultMode.env[T3_OMP_PLAN_REVIEW_ENV]).toBeUndefined();
});

it("injects the screens extension and its private socket next to the bridge", () => {
  const screens = {
    extensionPath: "/cache/omp-t3-screens/abc/index.ts",
    socketPath: "/tmp/t3-omp-x/s.sock",
    token: "f".repeat(64),
  };
  // Values inherited from a parent T3 or omp belong to another omp process.
  const environment = {
    [T3_OMP_SCREENS_SOCKET_ENV]: "/tmp/other/s.sock",
    [T3_OMP_SCREENS_TOKEN_ENV]: "inherited",
  };
  const extensions = (args: ReadonlyArray<string>) =>
    args.flatMap((arg, index) => (arg === "--extension" ? [args[index + 1]] : []));

  const launch = buildOmpRpcLaunch({
    launchArgs: [],
    environment,
    mcpSession: undefined,
    extensionPath: "/cache/omp-t3-mcp-extension.ts",
    screens,
  });
  expect(extensions(launch.args)).toEqual([
    "/cache/omp-t3-mcp-extension.ts",
    screens.extensionPath,
  ]);
  expect(launch.env[T3_OMP_SCREENS_SOCKET_ENV]).toBe(screens.socketPath);
  expect(launch.env[T3_OMP_SCREENS_TOKEN_ENV]).toBe(screens.token);

  // A user who already names the extension gets it once.
  const named = buildOmpRpcLaunch({
    launchArgs: ["--extension", screens.extensionPath],
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
    screens,
  });
  expect(extensions(named.args)).toEqual([screens.extensionPath]);

  // Forks and other extension-free launches get neither the extension nor a socket.
  const forked = buildOmpRpcLaunch({
    launchArgs: ["--extension", screens.extensionPath],
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
    screens,
    disableExtensions: true,
  });
  expect(extensions(forked.args)).toEqual([]);
  expect(forked.env[T3_OMP_SCREENS_SOCKET_ENV]).toBeUndefined();
  expect(forked.env[T3_OMP_SCREENS_TOKEN_ENV]).toBeUndefined();
});
