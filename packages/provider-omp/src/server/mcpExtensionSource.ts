// No T3 imports inside the string; resolve Omp and typebox from the user's Omp install.
import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";

export const OMP_T3_MCP_EXTENSION_FILENAME = "omp-t3-mcp-extension.ts";

export const T3_MCP_URL_ENV = "T3_MCP_URL";
export const T3_MCP_BEARER_ENV = "T3_MCP_BEARER_TOKEN";
export const T3_OMP_MCP_EXTENSION_PATH_ENV = "T3_OMP_MCP_EXTENSION_PATH";
/**
 * Path of a private JSON file (`OmpUserMcpServers`) with the MCP servers of T3's Tools settings.
 * A file, not a variable: every command the agent runs inherits omp's environment.
 */
export const T3_OMP_USER_MCP_PATH_ENV = "T3_OMP_USER_MCP_PATH";
/**
 * Widget key under which the extension reports how omp's MCP servers started, as one JSON line:
 * `{servers: [{name, status: "connected" | "failed", needsAuth}]}`. It is never shown.
 */
export const OMP_MCP_STARTUP_WIDGET = "t3-code:mcp-startup";
/** Set while omp runs with `--plan-yolo`: the extension then holds plan submissions for review. */
export const T3_OMP_PLAN_REVIEW_ENV = "T3_OMP_PLAN_REVIEW";
export const OMP_PLAN_REVIEW_PROMPT = "Approve this plan and start implementing it?";
const OMP_PLAN_FEEDBACK_PROMPT = "What should change in the plan?";
export const OMP_PLAN_APPROVE_OPTION = "Approve and execute";
export const OMP_PLAN_REFINE_OPTION = "Refine plan";

/** The plan text of the extension's review dialog (`select` title), or undefined for any other dialog. */
export function ompPlanReviewMarkdown(title: string): string | undefined {
  const prefix = `${OMP_PLAN_REVIEW_PROMPT}\n\n`;
  if (!title.startsWith(prefix)) return undefined;
  const markdown = title.slice(prefix.length).trim();
  return markdown.length === 0 ? undefined : markdown;
}

/**
 * Title of the `input` request the extension sends after the user denies one of omp's own tool
 * approvals, followed by the tool name. omp's denial carries no message, so this is how the
 * adapter hands over the user's "decline with message" text; it answers without showing a card.
 */
export const OMP_APPROVAL_FEEDBACK_REQUEST_PREFIX = "T3 Code approval feedback: ";

/**
 * Widget key under which the extension reports each T3 tool call it ran, as one JSON line:
 * `{toolCallId, toolName, args, result, agentId?}`. omp's RPC frames show only the outermost
 * call, so a call made from inside another tool (an eval cell's `tool.write("xd://…")`) or by a
 * subagent reaches T3 only through this report; `agentId` names the subagent that made it.
 */
export const OMP_T3_TOOL_RESULT_WIDGET = "t3-code:tool-result";

export const OMP_T3_MCP_EXTENSION_SOURCE = `\
import { type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { Type } from "@sinclair/typebox";

const URL_ENV = ${JSON.stringify(T3_MCP_URL_ENV)};
const TOKEN_ENV = ${JSON.stringify(T3_MCP_BEARER_ENV)};
const APPROVAL_FEEDBACK_REQUEST_PREFIX = ${JSON.stringify(OMP_APPROVAL_FEEDBACK_REQUEST_PREFIX)};
const ORCHESTRATION_INSTRUCTIONS = ${JSON.stringify(T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim())};
const PROTOCOL = "2025-06-18";
const PLAN_REVIEW_ENV = ${JSON.stringify(T3_OMP_PLAN_REVIEW_ENV)};
const PLAN_REVIEW_PROMPT = ${JSON.stringify(OMP_PLAN_REVIEW_PROMPT)};
const PLAN_FEEDBACK_PROMPT = ${JSON.stringify(OMP_PLAN_FEEDBACK_PROMPT)};
const PLAN_APPROVE = ${JSON.stringify(OMP_PLAN_APPROVE_OPTION)};
const PLAN_REFINE = ${JSON.stringify(OMP_PLAN_REFINE_OPTION)};
const TOOL_RESULT_WIDGET = ${JSON.stringify(OMP_T3_TOOL_RESULT_WIDGET)};
const USER_MCP_PATH_ENV = ${JSON.stringify(T3_OMP_USER_MCP_PATH_ENV)};
const MCP_STARTUP_WIDGET = ${JSON.stringify(OMP_MCP_STARTUP_WIDGET)};

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonRpcResponse = {
  readonly id?: number | string;
  readonly result?: JsonValue;
  readonly error?: { readonly message?: string };
};

type McpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
  readonly outputSchema?: Record<string, unknown>;
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function parseSseOrJson(body: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\\n")) {
      const trimmed = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (trimmed.length === 0) continue;
      const parsed = JSON.parse(trimmed) as JsonRpcResponse;
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body) as JsonRpcResponse;
}

function jsonSchemaToTypebox(schema: Record<string, unknown> | undefined) {
  const unsafe = (Type as { Unsafe?: (value: unknown) => unknown }).Unsafe;
  if (typeof unsafe === "function" && schema !== undefined) {
    // Zero-argument MCP tools may omit "properties", which some OpenAI-compatible
    // servers reject. Declare it, as Omp does for its own MCP tools.
    return unsafe({
      ...schema,
      type: schema.type ?? "object",
      ...(schema.properties === undefined ? { properties: {} } : {}),
    });
  }
  return Type.Object({}, { additionalProperties: true });
}

type ModelContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function mcpModelContent(result: unknown): ModelContent[] {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const record = result as {
    readonly content?: ReadonlyArray<{
      readonly type?: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly structuredContent?: unknown;
  };
  const content: ModelContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  // Structured output belongs to scripts. Only use it as model text when
  // the server supplied no model-facing blocks, matching Omp's native MCP tools.
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(record.structuredContent ?? result) });
  }
  return content;
}

function isMcpToolError(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

function createMcpClient(endpoint: string, token: string) {
  let nextId = 1;
  let sessionId: string | undefined;

  const headers = (): Record<string, string> => {
    const next: Record<string, string> = {
      accept: "application/json, text/event-stream",
      authorization: token.startsWith("Bearer ") ? token : \`Bearer \${token}\`,
      "content-type": "application/json",
      // Effect's HTTP MCP rejects post-initialize requests without this
      // (400). The worktree client in McpHttpServer tests sends the same
      // header; initialize itself does not require it.
      "mcp-protocol-version": PROTOCOL,
    };
    if (sessionId !== undefined) next["mcp-session-id"] = sessionId;
    return next;
  };

  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      throw new Error(\`MCP \${method} failed (\${response.status}): \${body.slice(0, 400)}\`);
    }
    if (body.length === 0) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed.error) {
      throw new Error(parsed.error.message ?? \`MCP \${method} returned an error\`);
    }
    return parsed.result;
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
    });
  };

  return {
    async connect(signal?: AbortSignal) {
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "t3-omp-mcp", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal).catch(() => undefined);
    },
    async listTools(signal?: AbortSignal) {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      do {
        const result = (await request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
          signal,
        )) as { tools?: McpTool[]; nextCursor?: string } | undefined;
        tools.push(...(result?.tools ?? []));
        cursor = result?.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

// Subagents run this extension again in the same process, without a UI of their own; they
// report their T3 tool calls through the top-level session's.
let hostUi: { setWidget(key: string, lines: string[] | undefined): void } | undefined;

type McpStartup = { name: string; status: "connected" | "failed"; needsAuth: boolean };
type McpConfigs = { configs: Record<string, unknown>; sources: Record<string, unknown> };
type McpStatusEvent = { type: string; serverName?: string; error?: string };
type McpManager = {
  loadConfigs?: (cwd: string, options?: unknown) => Promise<McpConfigs>;
  addConnectionStatusListener(listener: (event: McpStatusEvent) => void): () => void;
  waitForStartup?(timeoutMs: number): Promise<unknown>;
};

const mcpStartup = new Map<string, McpStartup>();
// Resolves once every server T3 added has connected or failed, at the latest after
// USER_MCP_WAIT_MS. omp itself holds the first turn for 1.5 seconds, too short for a remote
// server's first connect; Codex and OpenCode sessions wait this long.
const USER_MCP_WAIT_MS = 10_000;
let userMcpSettled: Promise<void> | undefined;

function reportMcpStartup() {
  if (mcpStartup.size === 0) return;
  hostUi?.setWidget(MCP_STARTUP_WIDGET, [JSON.stringify({ servers: [...mcpStartup.values()] })]);
}

// omp names a server's tools mcp__<server>_<tool> with the server name reduced like this, so two
// names that reduce alike would collide.
function mcpServerKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

const USER_MCP_INSTALLED = Symbol.for("t3-code.user-mcp");

// Adds the servers of T3's Tools settings to what omp's own MCP discovery finds, so omp connects
// them, gives them to subagents and asks for approval as it does for its own. As with Claude and
// Codex, T3's server replaces omp's of the same name, and a server switched off in T3 is skipped.
// omp has no API for this: it wraps the manager's config loader (omp:live checks it).
async function addUserMcpServers(path: string) {
  const { servers, disabled } = JSON.parse(await NodeFSP.readFile(path, "utf8")) as {
    servers: Record<string, unknown>;
    disabled: string[];
  };
  const failAll = () => {
    for (const name of Object.keys(servers)) mcpStartup.set(name, { name, status: "failed", needsAuth: false });
    reportMcpStartup();
  };
  try {
    // Not a static import: an omp without this module must lose these servers, not the whole bridge.
    const { MCPManager } = await import("@oh-my-pi/pi-coding-agent/mcp/manager");
    const prototype = MCPManager.prototype as unknown as {
      discoverAndConnect(this: McpManager, options?: unknown): Promise<unknown>;
      [USER_MCP_INSTALLED]?: true;
    };
    // Subagents run this extension again in the same process and share the main session's manager.
    if (prototype[USER_MCP_INSTALLED]) return;
    const discover = prototype.discoverAndConnect;
    if (typeof discover !== "function") throw new Error("omp's MCP manager has no discoverAndConnect");
    const replaced = new Set(Object.keys(servers).map(mcpServerKey));
    const skipped = new Set(disabled);
    const adopted = new WeakSet<McpManager>();
    prototype.discoverAndConnect = function (options) {
      if (!adopted.has(this)) {
        adopted.add(this);
        const load = this.loadConfigs;
        if (typeof load !== "function" || typeof this.addConnectionStatusListener !== "function") {
          failAll();
          return discover.call(this, options);
        }
        this.loadConfigs = async (cwd, loadOptions) => {
          const loaded = await load(cwd, loadOptions);
          const configs = { ...loaded.configs };
          const sources = { ...loaded.sources };
          for (const name of Object.keys(configs)) {
            if (!skipped.has(name) && !replaced.has(mcpServerKey(name))) continue;
            delete configs[name];
            delete sources[name];
          }
          for (const [name, config] of Object.entries(servers)) {
            configs[name] = config;
            sources[name] = { provider: "t3-code", providerName: "T3 Code", path, level: "user" };
          }
          return { ...loaded, configs, sources };
        };
        const waiting = new Set(Object.keys(servers));
        const settled = Promise.withResolvers<void>();
        const timer = setTimeout(settled.resolve, USER_MCP_WAIT_MS);
        if (waiting.size === 0) settled.resolve();
        userMcpSettled = settled.promise.then(async () => {
          clearTimeout(timer);
          // A connected server's tools reach the session a moment after its status.
          await this.waitForStartup?.(250);
        });
        this.addConnectionStatusListener((event) => {
          if (event.serverName === undefined || (event.type !== "connected" && event.type !== "failed")) return;
          waiting.delete(event.serverName);
          if (waiting.size === 0) settled.resolve();
          mcpStartup.set(event.serverName, {
            name: event.serverName,
            status: event.type,
            // The error text can quote the server's address; T3 needs only whether to offer a sign-in.
            needsAuth: event.type === "failed" && /\\b401\\b|unauthori[sz]ed|log in again/i.test(event.error ?? ""),
          });
          reportMcpStartup();
        });
      }
      return discover.call(this, options);
    };
    prototype[USER_MCP_INSTALLED] = true;
  } catch {
    failAll();
  }
}

export default async function t3McpExtension(omp: ExtensionAPI) {
  omp.on("session_start", (_event, ctx) => {
    if (ctx.hasUI && ctx.agent?.kind !== "sub") {
      hostUi = ctx.ui;
      reportMcpStartup();
    }
  });
  const userMcpPath = env(USER_MCP_PATH_ENV);
  if (userMcpPath !== undefined) await addUserMcpServers(userMcpPath);
  omp.on("input", async (event) => {
    await userMcpSettled?.catch(() => undefined);
    if (!event.text.includes("$")) return;
    const commands = omp.getCommands().filter((command) => command.source === "skill");
    const blocks: string[] = [];
    const seen = new Set<string>();
    for (const match of event.text.matchAll(/(^|\\s)\\$([^\\s]+)(?=\\s|$)/g)) {
      const name = match[2];
      if (!name || seen.has(name)) continue;
      const command = commands.find((candidate) => candidate.name === "skill:" + name || candidate.name === name);
      const path = command?.sourceInfo?.path ?? command?.path;
      if (!path) continue;
      seen.add(name);
      const body = await NodeFSP.readFile(path, "utf8");
      blocks.push(\`<skill name="\${name}" location="\${path}">\\n\${body}\\n</skill>\`);
    }
    if (blocks.length > 0) return { action: "transform", text: event.text + "\\n\\n" + blocks.join("\\n\\n"), images: event.images };
  });
  // Under --plan-yolo omp approves a plan the moment the agent submits it: omp 19 runs the
  // "propose <slug>" command (a bash call, or the propose tool where bash cannot run it) and
  // older omp writes the slug to xd://propose. This hook runs before the call, so holding it
  // until T3 answers is the review and blocking it keeps the agent planning. omp dispatches a
  // command inside bash without a hook of its own, so the bash call is the one held. The plan
  // under review is the current local://<slug>-plan.md, which may predate this process.
  omp.on("tool_call", async (event, ctx) => {
    if (env(PLAN_REVIEW_ENV) !== "1") return;
    const input = (event.input ?? {}) as { path?: unknown; content?: unknown; title?: unknown; command?: unknown };
    const command = event.toolName === "bash" && typeof input.command === "string"
      ? /^\\s*propose(?:\\s+([\\s\\S]*))?$/.exec(input.command)
      : null;
    const field = command
      ? "command"
      : event.toolName === "propose"
        ? "title"
        : event.toolName === "write" && typeof input.path === "string" && input.path.startsWith("xd://propose")
          ? "content"
          : undefined;
    if (!field) return;
    const submitted = command ? (command[1] ?? "") : input[field];
    // Models sometimes append a summary after the slug or quote it; omp finds the plan by the slug.
    const slug = (typeof submitted === "string" ? submitted.trim() : "").split(/\\s/, 1)[0].replace(/^["']|["']$/g, "");
    if (!/^[A-Za-z0-9_-]+$/.test(slug)) {
      return { block: true, reason: "Submit the slug of local://<slug>-plan.md to propose." };
    }
    const dir = ctx.localProtocolOptions?.getArtifactsDir?.() ?? ctx.sessionManager?.getArtifactsDir?.();
    const plan = dir
      ? await NodeFSP.readFile(NodePath.join(dir, "local", slug + "-plan.md"), "utf8").catch(() => undefined)
      : undefined;
    if (!plan?.trim()) {
      return {
        block: true,
        reason: "Cannot review local://" + slug + "-plan.md. Write the plan there and submit its slug again.",
      };
    }
    const choice = await ctx.ui.select(
      PLAN_REVIEW_PROMPT + "\\n\\n" + plan.trim(), [PLAN_APPROVE, PLAN_REFINE], { signal: ctx.signal },
    );
    if (choice === PLAN_APPROVE) {
      const approved = command ? "propose " + slug : slug;
      return input[field] === approved ? undefined : { input: { ...input, [field]: approved } };
    }
    const feedback = choice === PLAN_REFINE
      ? await ctx.ui.input(PLAN_FEEDBACK_PROMPT, undefined, { signal: ctx.signal })
      : undefined;
    return {
      block: true,
      reason: "The user did not approve this plan."
        + (feedback ? " Their feedback: " + feedback : "")
        + " Stay in plan mode, revise the plan file, and submit it again.",
    };
  });
  // Which calls ask is omp's own decision: T3 launches it with the --approval-mode of the
  // thread's runtime mode. A denial reaches the agent only as "Tool call denied by user", so
  // fetch the message the user may have declined with and put it in front of the agent too.
  omp.on("tool_approval_resolved", async (event, ctx) => {
    if (event.approved || event.reason !== "denied by user") return;
    const feedback = (await ctx.ui.input(APPROVAL_FEEDBACK_REQUEST_PREFIX + event.toolName))?.trim();
    if (!feedback) return;
    omp.sendMessage(
      {
        customType: "t3-approval-feedback",
        content: \`The user declined your \${event.toolName} call in T3 Code and replied: \${feedback}\`,
        display: false,
        // Without user attribution the model reads the reply as tool output and ignores it.
        attribution: "user",
      },
      { deliverAs: "aside" },
    );
  });
  const endpoint = env(URL_ENV);
  const token = env(TOKEN_ENV);
  if (endpoint === undefined || token === undefined) return;
  const client = createMcpClient(endpoint, token);
  await client.connect(AbortSignal.timeout(10_000));
  const catalog = await client.listTools(AbortSignal.timeout(10_000));
  for (const tool of catalog) {
    const name = "mcp__t3-code__" + tool.name;
    omp.registerTool({
      name, label: tool.name, description: tool.description ?? tool.name,
      parameters: jsonSchemaToTypebox(tool.inputSchema),
      loadMode: ["orchestrator_capabilities", "delegate_task", "task_status"].includes(tool.name) ? "essential" : "discoverable",
      approval: tool.annotations?.readOnlyHint === true ? "read" : "exec",
      async execute(toolCallId, params, signal, _onUpdate, ctx) {
        const result = await client.callTool(tool.name, (params ?? {}) as Record<string, unknown>, signal);
        const output = {
          content: mcpModelContent(result), details: { server: "t3-code", tool: tool.name },
          ...(isMcpToolError(result) ? { isError: true } : {}),
        };
        const sub = ctx?.agent?.kind === "sub";
        (ctx?.hasUI ? ctx.ui : hostUi)?.setWidget(TOOL_RESULT_WIDGET, [JSON.stringify({
          toolCallId, toolName: name, args: params ?? {}, result: output,
          ...(sub ? { agentId: ctx.agent.id } : {}),
        })]);
        return output;
      },
    });
  }
  omp.on("before_agent_start", (event) => ({
    systemPrompt: event.systemPrompt + "\\n\\n" + ORCHESTRATION_INSTRUCTIONS,
  }));
}
`;
