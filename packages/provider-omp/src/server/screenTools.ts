/**
 * The `omp-ui` MCP App server: the tools and document behind the cards that `/settings`, `/roles`,
 * `/advisor configure` and `/agents` open. Each tool maps one-to-one onto a command of the screens
 * extension T3 injects into omp; omp validates the arguments and owns every rule, so this module
 * only routes and shapes results.
 */
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { MCP_APP_MIME_TYPE, MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

export const OMP_UI_SERVER = "omp-ui";
export const OMP_SCREENS_CONTRACT_VERSION = 1;

export type OmpScreen = "settings" | "model-roles" | "advisor" | "agents";

export const OMP_SCREEN_COMMANDS: Record<OmpScreen, string> = {
  settings: "/settings",
  "model-roles": "/roles",
  advisor: "/advisor configure",
  agents: "/agents",
};

export interface OmpScreenRpcFailure {
  readonly code?: string;
  readonly message: string;
  readonly details?: unknown;
}

export interface OmpScreenRpc {
  /** Sends one screens-extension command on this session and returns its success `data`. */
  readonly request: (
    command: string,
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, OmpScreenRpcFailure>;
}

// Defined here rather than imported from adapter.ts, which imports this module.
const OMP_DRIVER = ProviderDriverKind.make("omp");

export const OMP_SCREENS: ReadonlyArray<OmpScreen> = [
  "settings",
  "model-roles",
  "advisor",
  "agents",
];

const objectSchema = (
  properties: Record<string, unknown>,
  required: ReadonlyArray<string> = [],
) => ({ type: "object", properties, required, additionalProperties: false });
const stringSchema = { type: "string" };
const stringListSchema = { type: "array", items: stringSchema };
const stringMapSchema = { type: "object", additionalProperties: stringSchema };
const roleScopeSchema = { type: "string", enum: ["global", "project"] };
const fileScopeSchema = { type: "string", enum: ["project", "user"] };
const revisionSchema = {
  type: "string",
  description: "The revision the change is based on, from the last read.",
};
const jobIdSchema = { type: "string", description: "The job id its start tool returned." };

interface ScreenToolSpec {
  readonly name: string;
  /** Screens whose card calls the tool; listed while omp supports any, pointing at the first supported. */
  readonly screens: ReadonlyArray<OmpScreen>;
  /** The screens-extension command; absent for a screen-open tool, which only names the card. */
  readonly command?: string;
  readonly title: string;
  readonly readOnly: boolean;
  readonly inputSchema: unknown;
}

const screenOpenTool = (screen: OmpScreen, title: string): ScreenToolSpec => ({
  name: screen,
  screens: [screen],
  title,
  readOnly: true,
  inputSchema: objectSchema(
    {
      screen: { type: "string", const: screen },
      contractVersion: { type: "integer", const: OMP_SCREENS_CONTRACT_VERSION },
      environment: { type: "string", description: "The environment the card's omp runs in." },
    },
    ["screen", "contractVersion", "environment"],
  ),
});

const SCREEN_TOOLS: ReadonlyArray<ScreenToolSpec> = [
  screenOpenTool("settings", "omp settings"),
  {
    name: "settings_get",
    screens: ["settings"],
    command: "get_settings_panel",
    title: "Read omp settings",
    readOnly: true,
    inputSchema: objectSchema({
      draft: {
        type: "object",
        description:
          "Unsaved edits as display values keyed by setting path; visibility and options are evaluated as if they were applied.",
      },
    }),
  },
  {
    name: "settings_apply",
    screens: ["settings"],
    command: "apply_settings",
    title: "Apply omp settings",
    readOnly: false,
    inputSchema: objectSchema(
      {
        revision: revisionSchema,
        set: { type: "object", description: "Display values keyed by setting path." },
        unset: { ...stringListSchema, description: "Setting paths to reset to their default." },
      },
      ["revision"],
    ),
  },
  {
    name: "model_picker",
    screens: ["model-roles", "advisor", "agents"],
    command: "get_model_picker",
    title: "Search omp models",
    readOnly: true,
    inputSchema: objectSchema({
      query: {
        type: "string",
        description:
          "Search text; blank browses every model, `provider/` limits matches to a provider.",
      },
      limit: { type: "integer", description: "Most rows to return; default 100." },
    }),
  },
  screenOpenTool("model-roles", "omp model roles"),
  {
    name: "roles_get",
    screens: ["model-roles"],
    command: "get_model_roles",
    title: "Read omp model roles",
    readOnly: true,
    inputSchema: objectSchema({}),
  },
  {
    name: "roles_apply",
    screens: ["model-roles"],
    command: "apply_model_roles",
    title: "Apply omp model roles",
    readOnly: false,
    inputSchema: objectSchema(
      {
        revision: revisionSchema,
        assign: {
          type: "array",
          items: objectSchema(
            { role: stringSchema, selector: stringSchema, scope: roleScopeSchema },
            ["role", "selector"],
          ),
        },
        unassign: {
          type: "array",
          items: objectSchema({ role: stringSchema, scope: roleScopeSchema }, ["role"]),
        },
        fallbackChains: { type: "object", additionalProperties: stringListSchema },
        cycleOrder: stringListSchema,
        disabledProviders: stringListSchema,
      },
      ["revision"],
    ),
  },
  {
    name: "roles_refresh_start",
    screens: ["model-roles"],
    command: "start_model_provider_refresh",
    title: "Refresh omp provider models",
    // Refreshing a provider's model list writes no configuration.
    readOnly: true,
    inputSchema: objectSchema({ provider: stringSchema }, ["provider"]),
  },
  {
    name: "roles_refresh_status",
    screens: ["model-roles"],
    command: "get_model_provider_refresh",
    title: "Read omp provider refresh",
    readOnly: true,
    inputSchema: objectSchema({ jobId: jobIdSchema }, ["jobId"]),
  },
  screenOpenTool("advisor", "omp advisors"),
  {
    name: "advisor_get",
    screens: ["advisor"],
    command: "get_advisor_config",
    title: "Read omp advisor config",
    readOnly: true,
    inputSchema: objectSchema({ scope: fileScopeSchema }, ["scope"]),
  },
  {
    name: "advisor_save",
    screens: ["advisor"],
    command: "save_advisor_config",
    title: "Save omp advisor config",
    readOnly: false,
    inputSchema: objectSchema(
      {
        scope: fileScopeSchema,
        revision: revisionSchema,
        doc: { type: "object", description: "The whole advisor config document to write." },
      },
      ["scope", "revision", "doc"],
    ),
  },
  screenOpenTool("agents", "omp agents"),
  {
    name: "agents_get",
    screens: ["agents"],
    command: "get_agents",
    title: "Read omp agents",
    readOnly: true,
    inputSchema: objectSchema({}),
  },
  {
    name: "agents_apply",
    screens: ["agents"],
    command: "apply_agents",
    title: "Apply omp agent changes",
    readOnly: false,
    inputSchema: objectSchema(
      {
        revision: revisionSchema,
        disabled: { ...stringListSchema, description: "Names of the agents to disable." },
        overrides: objectSchema({
          model: stringMapSchema,
          prewalk: stringMapSchema,
          advisor: stringMapSchema,
        }),
      },
      ["revision"],
    ),
  },
  {
    name: "agents_generate_start",
    screens: ["agents"],
    command: "start_agent_generation",
    title: "Generate an omp agent",
    // Spends model tokens.
    readOnly: false,
    inputSchema: objectSchema({ description: stringSchema }, ["description"]),
  },
  {
    name: "agents_generate_status",
    screens: ["agents"],
    command: "get_agent_generation",
    title: "Read omp agent generation",
    readOnly: true,
    inputSchema: objectSchema({ jobId: jobIdSchema }, ["jobId"]),
  },
  {
    name: "agents_save",
    screens: ["agents"],
    command: "save_generated_agent",
    title: "Save generated omp agent",
    readOnly: false,
    inputSchema: objectSchema({ jobId: jobIdSchema, scope: fileScopeSchema }, ["jobId", "scope"]),
  },
];

const protocolError = (detail: string) =>
  new ProviderAdapter.ProviderAdapterProtocolError({ driver: OMP_DRIVER, detail });

export function makeOmpScreenMcpApps(input: {
  readonly rpc: OmpScreenRpc;
  readonly screens: ReadonlySet<OmpScreen>;
  readonly html: string;
}): ProviderAdapter.ProviderAdapterMcpApps {
  const specs = new Map<string, ScreenToolSpec>();
  const tools: Array<ProviderAdapter.ProviderAdapterMcpTool> = [];
  for (const spec of SCREEN_TOOLS) {
    const screen = spec.screens.find((candidate) => input.screens.has(candidate));
    if (screen === undefined) continue;
    specs.set(spec.name, spec);
    tools.push({
      name: spec.name,
      inputSchema: spec.inputSchema,
      _meta: { ui: { visibility: ["app"], resourceUri: `ui://${OMP_UI_SERVER}/${screen}` } },
      annotations: spec.readOnly
        ? { readOnlyHint: true, title: spec.title }
        : { title: spec.title },
    });
  }
  const resourceUris = new Set(
    OMP_SCREENS.filter((screen) => input.screens.has(screen)).map(
      (screen) => `ui://${OMP_UI_SERVER}/${screen}`,
    ),
  );

  return {
    listTools: ({ server }) => Effect.succeed(server === OMP_UI_SERVER ? tools : []),
    callTool: Effect.fn("OmpScreenMcpApps.callTool")(function* (call) {
      if (call.server !== OMP_UI_SERVER) {
        return yield* protocolError(`omp serves no MCP App server ${call.server}`);
      }
      const spec = specs.get(call.tool);
      if (spec === undefined) {
        return yield* protocolError(`${OMP_UI_SERVER} has no tool ${call.tool} in this session`);
      }
      if (spec.command === undefined) return { content: [] };
      return yield* input.rpc.request(spec.command, call.arguments).pipe(
        Effect.match({
          onFailure: (failure): ProviderAdapter.ProviderAdapterMcpCallToolResult => ({
            content: [{ type: "text", text: `${spec.title} failed: ${failure.message}` }],
            structuredContent: {
              code: failure.code ?? "failed",
              message: failure.message,
              ...(failure.details === undefined ? {} : { details: failure.details }),
            },
            isError: true,
          }),
          onSuccess: (data): ProviderAdapter.ProviderAdapterMcpCallToolResult => ({
            content: [{ type: "text", text: `${spec.title} succeeded.` }],
            structuredContent: data,
          }),
        }),
      );
    }),
    readResource: Effect.fn("OmpScreenMcpApps.readResource")(function* ({ server, uri }) {
      if (server !== OMP_UI_SERVER || !resourceUris.has(uri)) {
        return yield* protocolError(`omp serves no MCP App resource ${uri} on ${server}`);
      }
      return { contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: input.html }] };
    }),
  };
}

// compactDynamicToolOutput walks at most 4 levels and never parses a string longer than its
// largest byte budget (128 KiB), so stripping somewhat deeper than it reads covers every
// reference it could surface.
const STRIP_MAX_DEPTH = 8;
const STRIP_MAX_PARSED_LENGTH = 128 * 1024;
const JSON_CONTAINER_START = /^\s*["[{]/;
// compactDynamicToolOutput reads the JSON after this marker in a terminal `output` string.
const TERMINAL_OUTPUT_MARKER = "\nCommand output:\n";

/**
 * Drops `t3McpApp` app references from an ordinary omp tool output, wherever
 * compactDynamicToolOutput would read one: only the provider's own `omp-ui.*` items may open a
 * card. Returns the output itself when it carries none.
 */
export function stripForeignMcpAppReference(output: unknown): unknown {
  return stripValue(output, 0);
}

function stripValue(value: unknown, depth: number): unknown {
  if (depth > STRIP_MAX_DEPTH) return value;
  if (typeof value === "string") return stripJsonText(value, depth);
  if (Array.isArray(value)) return stripContentBlocks(value, depth);
  if (!Predicate.isObject(value)) return value;
  let updates: Record<string, unknown> | undefined;
  for (const key of ["structuredContent", "content", "output"] as const) {
    const field = value[key];
    if (field === undefined) continue;
    const stripped =
      key === "output" ? stripTerminalOutput(field, depth + 1) : stripValue(field, depth + 1);
    if (stripped !== field) (updates ??= {})[key] = stripped;
  }
  if (updates === undefined && !Object.hasOwn(value, MCP_APP_OUTPUT_KEY)) return value;
  const { [MCP_APP_OUTPUT_KEY]: _forged, ...rest } = value;
  return updates === undefined ? rest : { ...rest, ...updates };
}

function stripJsonText(text: string, depth: number): string {
  if (text.length > STRIP_MAX_PARSED_LENGTH || !JSON_CONTAINER_START.test(text)) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const stripped = stripValue(parsed, depth + 1);
  return stripped === parsed ? text : JSON.stringify(stripped);
}

function stripTerminalOutput(output: unknown, depth: number): unknown {
  if (typeof output !== "string") return output;
  const marker = output.indexOf(TERMINAL_OUTPUT_MARKER);
  if (marker === -1) return output;
  const start = marker + TERMINAL_OUTPUT_MARKER.length;
  const tail = output.slice(start);
  const stripped = stripJsonText(tail, depth);
  return stripped === tail ? output : output.slice(0, start) + stripped;
}

// Content blocks are read through their `text`, which may itself be a `{ text }` wrapper.
function stripContentBlocks(blocks: ReadonlyArray<unknown>, depth: number): ReadonlyArray<unknown> {
  let next: Array<unknown> | undefined;
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    if (!Predicate.isObject(block)) continue;
    const text = block.text;
    let stripped: unknown;
    if (Predicate.isObject(text) && text.text != null) {
      const inner = stripValue(text.text, depth + 1);
      stripped = inner === text.text ? text : { ...text, text: inner };
    } else {
      stripped = stripValue(text, depth + 1);
    }
    if (stripped === text) continue;
    next ??= blocks.slice();
    next[index] = { ...block, text: stripped };
  }
  return next ?? blocks;
}
