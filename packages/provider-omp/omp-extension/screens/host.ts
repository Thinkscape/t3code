/**
 * The host session the screens read and write: the session's live Settings, model registry, scoped models and
 * advisors. Resolved once per `session_start`, from the proposed `ctx.sessionConfig` when omp offers it, else from
 * the live main `AgentSession` in the global agent registry (checked to be this context's session).
 */
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, ServiceTier } from "@oh-my-pi/pi-ai";
import { AgentRegistry, type AgentSession, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SubmenuOption } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { RpcModelPicker } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import type { AdvisorStats } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { NATIVE_TODO_BACKEND } from "@oh-my-pi/pi-coding-agent/tools/settings";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";

/** A `--models` scope entry, as `AgentSession.scopedModels` keeps it. */
export interface HostScopedModel {
  model: Model;
  thinkingLevel?: ThinkingLevel;
}

export interface HostAdvisors {
  stats(): AdvisorStats;
  availableToolNames(): string[];
  reload(): Promise<{ count: number; warnings: string[] }>;
}

/** The proposed upstream `ExtensionContext.sessionConfig`. */
export interface ExtensionSessionConfig {
  readonly settings: Settings;
  scopedModels(): ReadonlyArray<HostScopedModel>;
  effectiveServiceTier(model: Model): ServiceTier | undefined;
  extensionRoots(): EffectiveExtensionRoots;
  readonly advisors: HostAdvisors;
}

export interface HostSession {
  /** Where the session came from: the `sessionConfig` API or the agent registry. */
  readonly source: "api" | "registry";
  /** The session's live Settings. */
  readonly settings: Settings;
  /** The session's working directory, read per request. */
  cwd(): string;
  readonly modelRegistry: ModelRegistry;
  currentModel(): Model | undefined;
  /** Authenticated models available to the session (its enabled-model filter applied). */
  availableModels(): Model[];
  scopedModels(): ReadonlyArray<HostScopedModel>;
  effectiveServiceTier(model: Model): ServiceTier | undefined;
  extensionRoots(): EffectiveExtensionRoots;
  readonly advisors: HostAdvisors;
  /** `todo.backend` choices: `Native`, then the backends enabled extensions registered. */
  todoBackendOptions(): SubmenuOption[];
  /** Bind the session's startup-deferred extensions (so their todo backends are listed); resolves at once without. */
  loadDeferredExtensions(): Promise<void>;
  /** omp's session model picker (`get_model_picker`). */
  readonly modelPicker: Pick<RpcModelPicker, "query">;
}

const NATIVE_TODO_OPTION: SubmenuOption = {
  value: NATIVE_TODO_BACKEND,
  label: "Native",
  description: "Keep the todo list in the session only",
};

function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

/** `ctx.sessionConfig` when omp provides it with every member the screens use. */
function sessionConfigOf(ctx: ExtensionContext): ExtensionSessionConfig | undefined {
  const config = (ctx as ExtensionContext & { sessionConfig?: Partial<ExtensionSessionConfig> })
    .sessionConfig;
  if (!config || typeof config !== "object") return undefined;
  const advisors = config.advisors;
  if (
    !config.settings ||
    !isFunction(config.scopedModels) ||
    !isFunction(config.effectiveServiceTier) ||
    !isFunction(config.extensionRoots) ||
    !advisors ||
    !isFunction(advisors.stats) ||
    !isFunction(advisors.availableToolNames) ||
    !isFunction(advisors.reload)
  ) {
    return undefined;
  }
  return config as ExtensionSessionConfig;
}

/** The live main session of `ctx`, when the global agent registry holds it under the context's agent id. */
function registrySessionOf(ctx: ExtensionContext): AgentSession | undefined {
  const id = ctx.agent?.id;
  if (!id) return undefined;
  // The registry types its entry as a narrow handle; the main session's entry is the AgentSession itself, which the
  // identity checks below confirm.
  const session = AgentRegistry.global().get(id)?.session as AgentSession | null | undefined;
  if (!session) return undefined;
  if (session.sessionManager !== ctx.sessionManager || session.modelRegistry !== ctx.modelRegistry)
    return undefined;
  return session;
}

/**
 * Resolve the host session for `ctx`.
 *
 * @param thinkingLevel the session's thinking level (`omp.getThinkingLevel()`), for the picker's sliders when the
 *   session object itself is not reachable.
 * @returns the host session, or the reason none is available.
 */
export function resolveHostSession(
  ctx: ExtensionContext,
  thinkingLevel: () => ConfiguredThinkingLevel | undefined,
): HostSession | { reason: string } {
  const config = sessionConfigOf(ctx);
  if (config) return apiHostSession(ctx, config, thinkingLevel);
  const session = registrySessionOf(ctx);
  if (session) return registryHostSession(ctx, session);
  return { reason: "host session not found" };
}

function apiHostSession(
  ctx: ExtensionContext,
  config: ExtensionSessionConfig,
  thinkingLevel: () => ConfiguredThinkingLevel | undefined,
): HostSession {
  // RpcModelPicker reads only these members of its session.
  const pickerSession = {
    settings: config.settings,
    modelRegistry: ctx.modelRegistry,
    effectiveServiceTier: (model: Model) => config.effectiveServiceTier(model),
    get scopedModels() {
      return config.scopedModels();
    },
    get model() {
      return ctx.models.current();
    },
    autoResolvedThinkingLevel: () => undefined,
    configuredThinkingLevel: thinkingLevel,
    getContextUsage: () => ctx.getContextUsage(),
  };
  return {
    source: "api",
    settings: config.settings,
    cwd: () => ctx.sessionManager.getCwd(),
    modelRegistry: ctx.modelRegistry,
    currentModel: () => ctx.models.current(),
    availableModels: () => ctx.models.list(),
    scopedModels: () => config.scopedModels(),
    effectiveServiceTier: (model) => config.effectiveServiceTier(model),
    extensionRoots: () => config.extensionRoots(),
    advisors: config.advisors,
    todoBackendOptions: () => [NATIVE_TODO_OPTION],
    loadDeferredExtensions: () => Promise.resolve(),
    modelPicker: new RpcModelPicker(pickerSession as unknown as AgentSession),
  };
}

function registryHostSession(ctx: ExtensionContext, session: AgentSession): HostSession {
  return {
    source: "registry",
    settings: session.settings,
    cwd: () => session.sessionManager.getCwd(),
    modelRegistry: session.modelRegistry,
    currentModel: () => ctx.models.current(),
    availableModels: () => session.getAvailableModels(),
    scopedModels: () => session.scopedModels,
    effectiveServiceTier: (model) => session.effectiveServiceTier(model),
    extensionRoots: () => session.effectiveExtensionRoots,
    advisors: {
      stats: () => session.getAdvisorStats(),
      availableToolNames: () => session.getAdvisorAvailableToolNames(),
      reload: () => session.reloadAdvisorConfigs(),
    },
    todoBackendOptions: () => {
      const options = [NATIVE_TODO_OPTION];
      for (const [id, { definition }] of session.extensionRunner?.getTodoBackends() ?? []) {
        options.push({
          value: id,
          label: definition.label ?? id,
          description: definition.description,
        });
      }
      return options;
    },
    loadDeferredExtensions: () =>
      session.hasPendingDeferredExtensions ? session.loadDeferredExtensions() : Promise.resolve(),
    modelPicker: new RpcModelPicker(session),
  };
}
