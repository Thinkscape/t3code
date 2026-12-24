// oxlint-disable effecttsgo/crypto-random-uuid, effecttsgo/global-date -- omp extension code: it runs inside omp, without Effect.
/**
 * The `/roles` screen (the /models hub's Roles view) and `get_model_picker`. Edits are persist-only: nothing here
 * switches the live session's model or thinking level, the `default` role included.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isValidModelPresetName } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { getKnownRoleIds } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import {
  formatModelSelectorValue,
  parseModelString,
  splitUpstreamRouting,
} from "@oh-my-pi/pi-coding-agent/config/model-selector";
import {
  cfgCycleOrder,
  cfgDisabledProviders,
  cfgModelRoleStorage,
  cfgModelTags,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { SettingProvenance, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";
import { DEFAULT_MODEL_PICKER_LIMIT } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import {
  buildSessionModelScope,
  MODEL_ROLE_IDS,
  type ModelBrowserItem,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import type {
  ModelHubRegistry,
  ModelHubSource,
  ModelRoleSelectionScope,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-hub";
import {
  cfgDefaultThinkingLevel,
  cfgRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { errorMessage, isRecord } from "@oh-my-pi/pi-utils";
import type { HostSession } from "./host.ts";
import { ScreenError, type ScreenErrorDetail, type ScreenHandlers } from "./screen-error.ts";

/** Refresh jobs kept at once (running and settled); running ones are at most one per provider. */
const MAX_REFRESH_JOBS = 32;
/** How long a settled refresh job stays retrievable. */
const REFRESH_JOB_TTL_MS = 10 * 60_000;
/** Thinking level that follows the session's effort (`thinking/levels.ts`, which an extension cannot import). */
const AUTO_THINKING = "auto";

interface ModelRoleEffective {
  provider: string;
  id: string;
  thinkingLevel?: string;
  name?: string;
  autoSelected?: boolean;
}

interface ModelRoleRow {
  role: string;
  label: string;
  builtin: boolean;
  globalSelector?: string;
  projectSelector?: string;
  source: "global" | "project" | "default";
  effective?: ModelRoleEffective;
  writable: boolean;
}

interface ModelRoleProvider {
  id: string;
  label: string;
  status: string;
  fetchedAt?: number;
  error?: string;
  disabled: boolean;
  authenticated: boolean;
}

/** Whether `start_model_provider_refresh` can run in this session; `reason` says why not. */
interface ModelRoleRefreshAvailability {
  available: boolean;
  reason?: string;
}

/** `get_model_roles` result. */
interface ModelRolesState {
  revision: string;
  storage: ModelRoleSelectionScope;
  roles: ModelRoleRow[];
  cycleOrder: string[];
  fallbackChains: Record<string, string[]>;
  providers: ModelRoleProvider[];
  refresh: ModelRoleRefreshAvailability;
}

/** `apply_model_roles` parameters. */
interface ApplyModelRolesParams {
  revision: string;
  assign?: { role: string; selector: string; scope?: ModelRoleSelectionScope }[];
  unassign?: { role: string; scope?: ModelRoleSelectionScope }[];
  fallbackChains?: Record<string, string[]>;
  cycleOrder?: string[];
  disabledProviders?: string[];
}

/** `get_model_provider_refresh` result. */
interface ModelProviderRefreshStatus {
  status: "running" | "done" | "failed";
  error?: string;
  state?: ModelRolesState;
}

/** Handlers for the `/roles` screen's commands and `get_model_picker`. */
export function createModelRolesHandlers(host: HostSession): ScreenHandlers {
  const jobs = new ProviderRefreshJobs(host);
  return {
    get_model_picker: async (params) => {
      const limit = (params.limit as number | undefined) ?? DEFAULT_MODEL_PICKER_LIMIT;
      if (!Number.isInteger(limit) || limit < 1) {
        throw new ScreenError("invalid", "`limit` must be a positive integer.", [
          { path: "limit", message: "Must be a positive integer." },
        ]);
      }
      await host.modelRegistry.awaitBackgroundRefresh();
      return host.modelPicker.query((params.query as string | undefined) ?? "", limit);
    },
    get_model_roles: async () => readModelRoles(host),
    apply_model_roles: (params) =>
      applyModelRoles(host, params as unknown as ApplyModelRolesParams),
    start_model_provider_refresh: async (params) => ({
      jobId: jobs.start(params.provider as string),
    }),
    get_model_provider_refresh: async (params) => jobs.status(params.jobId as string),
  };
}

// ─── Hub rules (ported from the host-screens branch's view-model/overlays/model-hub.ts) ─

/** What a new role name may hold, as the name field's hint shows it. */
const NAME_INPUT_HINT = "letters, digits, - and _";

/** Why `name` can't be used for a new role (`taken` lists names already in use), else `undefined`. */
function modelRoleNameError(name: string, taken: readonly string[]): string | undefined {
  if (name.length === 0) return "Enter a name";
  if (isValidModelPresetName(name))
    return taken.includes(name) ? `Role "${name}" already exists` : undefined;
  if (/\s/.test(name)) return "No spaces: use - or _ between words";
  if (!/^[a-zA-Z]/.test(name)) return "Start with a letter";
  return `Use only ${NAME_INPUT_HINT}`;
}

/** Thinking levels a role assignment can apply to `model` (none when it does not reason). */
function roleThinkingOptions(model: Model): ConfiguredThinkingLevel[] {
  if (!model.reasoning) return [];
  if (model.thinking?.unverified)
    return [ThinkingLevel.Inherit, ThinkingLevel.Off, ...getSupportedEfforts(model)];
  return [ThinkingLevel.Inherit, ThinkingLevel.Off, AUTO_THINKING, ...getSupportedEfforts(model)];
}

/** Thinking levels a fallback chain entry can carry: inherit (stored bare), off and the model's efforts. */
function fallbackThinkingOptions(model: Model): ConfiguredThinkingLevel[] {
  return [ThinkingLevel.Inherit, ThinkingLevel.Off, ...getSupportedEfforts(model)];
}

/** `retry.fallbackChains` with malformed keys and entries dropped. */
function cleanFallbackChains(chains: unknown): Record<string, string[]> {
  if (!isRecord(chains)) return {};
  const clean: Record<string, string[]> = {};
  for (const [key, chain] of Object.entries(chains)) {
    if (Array.isArray(chain))
      clean[key] = chain.filter((entry): entry is string => typeof entry === "string");
  }
  return clean;
}

/** A model selector split into the model, its explicit effort and its `@upstream` routing. */
interface ParsedHubSelector {
  provider: string;
  id: string;
  thinkingLevel?: ConfiguredThinkingLevel;
  upstream: string | undefined;
}

/**
 * Split a role or chain selector (`provider/id`, `:effort`, `@upstream`); an exact literal id (`find` resolves it)
 * wins over routing. Undefined when it names no `provider/id`.
 */
function parseHubSelector(
  raw: string,
  find: (provider: string, id: string) => Model | undefined,
): ParsedHubSelector | undefined {
  const trimmed = raw.trim();
  const parse = (pattern: string) =>
    parseModelString(pattern, {
      allowMaxSuffix: true,
      allowAutoAlias: true,
      isLiteralModelId: (provider, id) => find(provider, id) !== undefined,
    });
  const literal = parse(trimmed);
  if (literal && find(literal.provider, literal.id)) return { ...literal, upstream: undefined };
  const routing = splitUpstreamRouting(trimmed);
  if (!routing) return literal ? { ...literal, upstream: undefined } : undefined;
  const parsed = parse(routing.base.trim());
  return parsed ? { ...parsed, upstream: routing.upstream } : undefined;
}

/** A model's selector in the registry's spelling, with its routing. */
function hubSelectorValue(model: Model, upstream: string | undefined): string {
  const base = `${model.provider}/${model.id}`;
  return upstream ? `${base}@${upstream}` : base;
}

/**
 * The persisted scope a role's clear targets when none is named: the layer that supplies it in per-project storage
 * (undefined lets the writer pick its default), nothing to pick otherwise.
 */
function defaultUnassignScope(
  source: ModelHubSource,
  role: string,
): ModelRoleSelectionScope | undefined {
  if (source.modelRoleStorage !== "project") return undefined;
  const origin = source.getModelRoleSource(role);
  return origin === "default" ? undefined : origin;
}

/**
 * Sort the providers the hub lists into unlocked and locked ones, leaving out `disabled` providers and implicit
 * keyless endpoints discovery has not reached. A `--models` scope lists only its own.
 */
function hubProviderGroups(input: {
  registry: Pick<
    ModelHubRegistry,
    "authStorage" | "getDiscoverableProviders" | "getProviderDiscoveryState"
  >;
  catalogModels: ReadonlyArray<Model>;
  availableItems: ReadonlyArray<ModelBrowserItem>;
  disabled: ReadonlySet<string>;
  scoped: boolean;
}): { unlocked: string[]; locked: string[]; catalog: ReadonlySet<string> } {
  const { registry, disabled } = input;
  const unlocked = new Set<string>(input.availableItems.map((item) => item.provider));
  const catalog = new Set<string>(input.catalogModels.map((model) => model.provider));
  const locked = new Set<string>();
  if (!input.scoped) {
    for (const provider of catalog)
      if (!unlocked.has(provider) && !disabled.has(provider)) locked.add(provider);
    for (const provider of registry.getDiscoverableProviders()) {
      if (unlocked.has(provider) || disabled.has(provider)) continue;
      // Keyless discoverable endpoints surface so discovery can fill them; catalog providers without auth stay locked.
      const authenticated = registry.authStorage.keys.source(provider) !== undefined;
      if (!authenticated && locked.has(provider)) continue;
      if (!authenticated) {
        // Implicit local endpoints stay hidden until discovery reaches a server.
        const discovery = registry.getProviderDiscoveryState(provider);
        if (
          discovery?.optional &&
          (discovery.status === "idle" || discovery.status === "unavailable")
        )
          continue;
      }
      locked.delete(provider);
      unlocked.add(provider);
    }
  }
  return {
    unlocked: [...unlocked].sort((a, b) => a.localeCompare(b)),
    locked: [...locked].sort((a, b) => a.localeCompare(b)),
    catalog,
  };
}

// ─── Role edits (ported from the host-screens branch's modes/model-role-edits.ts) ─

/** The layer a role edit writes: the requested scope (project by default) under per-project storage, else global. */
function modelRoleTargetScope(
  settings: Settings,
  scope?: ModelRoleSelectionScope,
): ModelRoleSelectionScope {
  return cfgModelRoleStorage.get(settings) === "project" ? (scope ?? "project") : "global";
}

/** Write a role's configured value into `targetScope`'s layer. */
function writeModelRoleValue(
  settings: Settings,
  role: string,
  value: string,
  targetScope: ModelRoleSelectionScope,
): void {
  if (targetScope === "project") settings.setProjectModelRole(role, value);
  else settings.setModelRole(role, value);
}

/**
 * Persist `role → selector` at `thinkingLevel` in `targetScope`. Other roles keep an explicit `:auto` suffix; `auto`
 * on `default` stores the bare selector and makes `auto` the configured `defaultThinkingLevel`, the setting an
 * `auto` default pick persists.
 */
function persistModelRoleAssignment(settings: Settings, assignment: PlannedAssignment): void {
  const { role, selector, thinkingLevel, targetScope } = assignment;
  if (role !== "default") {
    writeModelRoleValue(
      settings,
      role,
      formatModelSelectorValue(selector, thinkingLevel),
      targetScope,
    );
    return;
  }
  const isAuto = thinkingLevel === AUTO_THINKING;
  writeModelRoleValue(
    settings,
    role,
    formatModelSelectorValue(selector, isAuto ? undefined : thinkingLevel),
    targetScope,
  );
  if (isAuto) cfgDefaultThinkingLevel.set(settings, AUTO_THINKING);
}

/** Clear a role's configured value from `targetScope`'s layer (auto-selection applies when no other layer sets it). */
function clearModelRoleValue(
  settings: Settings,
  role: string,
  targetScope: ModelRoleSelectionScope,
): void {
  if (targetScope === "project") settings.clearProjectModelRole(role);
  else settings.setModelRole(role, undefined);
}

// ─── Reads ──────────────────────────────────────────────────────────────────

/** The Roles view as the hub would show it now. */
function readModelRoles(host: HostSession): ModelRolesState {
  const settings = host.settings;
  const registry = host.modelRegistry;
  const source = createModelBrowserSource(settings, (model) => host.effectiveServiceTier(model));
  const scopedModels = host.scopedModels();
  const scope = buildSessionModelScope(
    source,
    registry,
    scopedModels.map((entry) => entry.model),
  );
  const builtin = new Set<string>(MODEL_ROLE_IDS);
  const roles = source.knownRoleIds
    .filter((role) => !source.getRoleInfo(role).hidden)
    .map((role): ModelRoleRow => {
      const info = source.getRoleInfo(role);
      const globalSelector = settings.getGlobalModelRole(role);
      const projectSelector = settings.getProjectModelRole(role);
      const assignment = scope.roles[role];
      return {
        role,
        label: info.tag ?? info.name ?? role,
        builtin: builtin.has(role),
        ...(globalSelector ? { globalSelector } : {}),
        ...(projectSelector ? { projectSelector } : {}),
        source: settings.getModelRoleSource(role),
        ...(assignment
          ? {
              effective: {
                provider: assignment.model.provider,
                id: assignment.model.id,
                name: assignment.model.name,
                ...(assignment.thinkingLevel !== ThinkingLevel.Inherit
                  ? { thinkingLevel: assignment.thinkingLevel }
                  : {}),
                ...(assignment.autoSelected ? { autoSelected: true } : {}),
              },
            }
          : {}),
        writable: roleWritable(settings.getModelRoleProvenance(role)),
      };
    });

  const disabled = new Set(cfgDisabledProviders.get(settings));
  const groups = hubProviderGroups({
    registry,
    catalogModels: scope.catalogModels,
    availableItems: scope.availableItems,
    disabled,
    scoped: scopedModels.length > 0,
  });
  const providerRow = (
    id: string,
    authenticated: boolean,
    isDisabled: boolean,
  ): ModelRoleProvider => {
    const discovery = registry.getProviderDiscoveryState(id);
    const policy = authPolicyFor(id);
    return {
      id,
      // Only a provider with a linked account takes its connected name, as in the hub's sidebar.
      label: (authenticated && !isDisabled ? policy?.connectedName : undefined) ?? id,
      status: discovery?.status ?? "catalog",
      ...(discovery?.fetchedAt !== undefined ? { fetchedAt: discovery.fetchedAt } : {}),
      ...(discovery?.error !== undefined ? { error: discovery.error } : {}),
      disabled: isDisabled,
      authenticated,
    };
  };
  const providers = [
    ...groups.unlocked.map((id) => providerRow(id, true, false)),
    ...groups.locked.map((id) => providerRow(id, false, false)),
  ];
  // `disabledProviders` also switches off capability providers; only model providers belong on this screen.
  for (const id of [...disabled].sort((a, b) => a.localeCompare(b))) {
    if (!groups.catalog.has(id) && registry.getDiscoveryProviderId(id) !== id) continue;
    providers.push(providerRow(id, registry.authStorage.keys.source(id) !== undefined, true));
  }

  return {
    revision: modelRolesRevision(settings),
    storage: modelRoleTargetScope(settings),
    roles,
    cycleOrder: [...cfgCycleOrder.get(settings)],
    fallbackChains: cleanFallbackChains(cfgRetryFallbackChains.get(settings)),
    providers,
    refresh: refreshAvailability(refreshUnavailableReason(scopedModels.length > 0, providers)),
  };
}

function refreshAvailability(reason: string | undefined): ModelRoleRefreshAvailability {
  return reason === undefined ? { available: true } : { available: false, reason };
}

/**
 * Why a provider refresh cannot run: a model scope (the hub refreshes nothing there, the list is fixed), or no enabled
 * provider listed. Stays out of the revision: the scope is fixed and `disabledProviders` is hashed already.
 */
function refreshUnavailableReason(
  scoped: boolean,
  providers: readonly ModelRoleProvider[],
): string | undefined {
  if (scoped) {
    return "This session's model list is fixed by its enabledModels or --models scope, so providers are not refreshed.";
  }
  if (!providers.some((provider) => !provider.disabled))
    return "No enabled model provider to refresh.";
  return undefined;
}

/**
 * A role a global or project write cannot reach: a `--config` overlay or the environment supplies it. (Stock omp
 * 19.6 has no session model presets, which the branch also locks.)
 */
function roleWritable(provenance: SettingProvenance): boolean {
  return provenance !== "overlay" && provenance !== "env";
}

/** Hash over every value the Roles view reads from settings: role layers, chains, cycle, provider switches. */
function modelRolesRevision(settings: Settings): string {
  const roles = getKnownRoleIds(settings).map((role) => [
    role,
    settings.getGlobalModelRole(role) ?? null,
    settings.getProjectModelRole(role) ?? null,
    settings.getModelRole(role) ?? null,
    settings.getModelRoleProvenance(role),
  ]);
  const payload = JSON.stringify([
    cfgModelRoleStorage.get(settings),
    roles,
    cfgRetryFallbackChains.get(settings),
    cfgCycleOrder.get(settings),
    cfgDisabledProviders.get(settings),
    cfgDefaultThinkingLevel.get(settings),
    cfgModelTags.get(settings),
  ]);
  return Bun.hash(payload).toString(36);
}

// ─── Writes ─────────────────────────────────────────────────────────────────

/** One validated assignment, in the hub's spelling. */
interface PlannedAssignment {
  role: string;
  selector: string;
  thinkingLevel: ConfiguredThinkingLevel | undefined;
  targetScope: ModelRoleSelectionScope;
}

type Fail = (path: string, message: string) => void;

async function applyModelRoles(
  host: HostSession,
  params: ApplyModelRolesParams,
): Promise<{ revision: string; state: ModelRolesState }> {
  const settings = host.settings;
  const registry = host.modelRegistry;
  const state = readModelRoles(host);
  if (params.revision !== state.revision) {
    throw new ScreenError(
      "stale_revision",
      "The model roles changed since they were read; reload them.",
    );
  }

  const details: ScreenErrorDetail[] = [];
  const fail: Fail = (path, message) => details.push({ path, message });
  const find = (provider: string, id: string): Model | undefined => registry.find(provider, id);
  const rows = new Map(state.roles.map((row) => [row.role, row]));
  const known = new Set(getKnownRoleIds(settings));
  const projectStorage = state.storage === "project";
  const source = createModelBrowserSource(settings);
  const newRoles = new Set<string>();

  /** The role's row, or a valid new custom role name; reports why it is unusable otherwise. */
  const checkRole = (path: string, role: string, create: boolean): boolean => {
    const row = rows.get(role);
    if (row) {
      if (row.writable) return true;
      fail(path, `${row.label} is set by the --config overlay or the environment`);
      return false;
    }
    if (known.has(role)) {
      fail(path, `Role "${role}" is hidden`);
      return false;
    }
    if (!create) {
      fail(path, `Unknown role "${role}"`);
      return false;
    }
    const error = modelRoleNameError(role, []);
    if (error) {
      fail(path, error);
      return false;
    }
    newRoles.add(role);
    return true;
  };
  const checkScope = (path: string, scope: ModelRoleSelectionScope | undefined): void => {
    if (scope === "project" && !projectStorage)
      fail(path, "Project scope needs modelRoleStorage: project");
  };

  const planned: PlannedAssignment[] = [];
  const touched = new Set<string>();
  for (const [index, entry] of (params.assign ?? []).entries()) {
    const path = `assign[${index}]`;
    checkScope(`${path}.scope`, entry.scope);
    if (!checkRole(`${path}.role`, entry.role, true)) continue;
    const targetScope = modelRoleTargetScope(settings, entry.scope);
    const key = `${targetScope}\u0000${entry.role}`;
    if (touched.has(key)) {
      fail(`${path}.role`, `Role "${entry.role}" is edited twice in the ${targetScope} scope`);
      continue;
    }
    touched.add(key);
    const parsed = parseHubSelector(entry.selector, find);
    const model = parsed ? find(parsed.provider, parsed.id) : undefined;
    if (!parsed || !model) {
      fail(`${path}.selector`, `Unknown model "${entry.selector}"`);
      continue;
    }
    const info = source.getRoleInfo(entry.role);
    if (!info.accepts(model)) {
      fail(
        `${path}.selector`,
        `${info.tag ?? info.name} does not take ${model.provider}/${model.id}`,
      );
      continue;
    }
    if (
      parsed.thinkingLevel !== undefined &&
      !roleThinkingOptions(model).includes(parsed.thinkingLevel)
    ) {
      fail(
        `${path}.selector`,
        `${model.provider}/${model.id} has no "${parsed.thinkingLevel}" thinking level`,
      );
      continue;
    }
    planned.push({
      role: entry.role,
      selector: hubSelectorValue(model, parsed.upstream),
      thinkingLevel: parsed.thinkingLevel,
      targetScope,
    });
  }

  const clears: { role: string; targetScope: ModelRoleSelectionScope }[] = [];
  for (const [index, entry] of (params.unassign ?? []).entries()) {
    const path = `unassign[${index}]`;
    checkScope(`${path}.scope`, entry.scope);
    if (!checkRole(`${path}.role`, entry.role, false)) continue;
    const targetScope = modelRoleTargetScope(
      settings,
      entry.scope ?? defaultUnassignScope(source, entry.role),
    );
    const key = `${targetScope}\u0000${entry.role}`;
    if (touched.has(key)) {
      fail(`${path}.role`, `Role "${entry.role}" is edited twice in the ${targetScope} scope`);
      continue;
    }
    touched.add(key);
    clears.push({ role: entry.role, targetScope });
  }

  const roleIds = new Set([...rows.keys(), ...newRoles]);
  const globalLayer = settings.getGlobalSettings();
  const chainUpdates = Object.entries(params.fallbackChains ?? {});
  if (chainUpdates.length > 0 && cfgRetryFallbackChains.provenance(settings) === "env") {
    fail("fallbackChains", "retry.fallbackChains is set by the environment");
  } else {
    const effectiveChains = cfgRetryFallbackChains.get(settings);
    const retry = globalLayer.retry;
    const globalChains =
      isRecord(retry) && isRecord(retry.fallbackChains) ? retry.fallbackChains : {};
    for (const [key, chain] of chainUpdates) {
      const path = `fallbackChains.${key}`;
      if (!checkChainKey(path, key, roleIds, find, state.providers, fail)) continue;
      // A key another layer supplies would keep that layer's chain after a global write.
      if (
        Object.hasOwn(effectiveChains, key) &&
        !Bun.deepEquals(effectiveChains[key], globalChains[key])
      ) {
        fail(path, `${key}'s chain is set by another settings layer`);
        continue;
      }
      const seen = new Set<string>();
      for (const [position, raw] of chain.entries()) {
        const entryPath = `${path}[${position}]`;
        if (seen.has(raw)) fail(entryPath, `"${raw}" is already in the chain`);
        seen.add(raw);
        checkChainEntry(entryPath, raw, find, state.providers, fail);
      }
    }
  }

  if (params.cycleOrder) {
    const seen = new Set<string>();
    for (const [index, role] of params.cycleOrder.entries()) {
      const path = `cycleOrder[${index}]`;
      if (!roleIds.has(role)) fail(path, `Unknown role "${role}"`);
      else if (seen.has(role)) fail(path, `Role "${role}" is in the cycle twice`);
      seen.add(role);
    }
    if (!Bun.deepEquals(params.cycleOrder, state.cycleOrder)) {
      checkGlobalWritable("cycleOrder", cfgCycleOrder.provenance(settings), fail);
    }
  }

  const disabledChanges: { provider: string; member: boolean }[] = [];
  if (params.disabledProviders) {
    const listed = new Map(state.providers.map((provider) => [provider.id, provider]));
    const requested = new Set<string>();
    for (const [index, id] of params.disabledProviders.entries()) {
      if (listed.has(id)) requested.add(id);
      else fail(`disabledProviders[${index}]`, `Unknown provider "${id}"`);
    }
    const globalDisabled = globalLayer.disabledProviders;
    for (const provider of listed.values()) {
      const member = requested.has(provider.id);
      if (member === provider.disabled) continue;
      // A path-scoped (`{ path, providers }`) entry or another layer keeps the provider off.
      if (!member && !(Array.isArray(globalDisabled) && globalDisabled.includes(provider.id))) {
        fail("disabledProviders", `${provider.id} is disabled by another settings layer`);
        continue;
      }
      disabledChanges.push({ provider: provider.id, member });
    }
    if (disabledChanges.length > 0) {
      checkGlobalWritable("disabledProviders", cfgDisabledProviders.provenance(settings), fail);
    }
  }

  if (details.length > 0)
    throw new ScreenError("invalid", "The model role edits were not applied.", details);

  for (const { role, targetScope } of clears) clearModelRoleValue(settings, role, targetScope);
  for (const assignment of planned) persistModelRoleAssignment(settings, assignment);
  for (const [key, chain] of chainUpdates) {
    cfgRetryFallbackChains.setEntry(settings, key, chain.length > 0 ? chain : undefined);
  }
  if (params.cycleOrder && !Bun.deepEquals(params.cycleOrder, state.cycleOrder)) {
    cfgCycleOrder.set(settings, params.cycleOrder);
  }
  for (const { provider, member } of disabledChanges)
    cfgDisabledProviders.setMember(settings, provider, { member });
  await settings.flush();

  const next = readModelRoles(host);
  return { revision: next.revision, state: next };
}

/** A global write of a whole setting takes effect only while no higher layer or the environment supplies it. */
function checkGlobalWritable(path: string, provenance: SettingProvenance, fail: Fail): void {
  if (provenance !== "global" && provenance !== "default")
    fail(path, `${path} is set by the ${provenance} layer`);
}

/** A chain key: a visible role, a model selector, or a `provider/*` wildcard. */
function checkChainKey(
  path: string,
  key: string,
  roles: ReadonlySet<string>,
  find: (provider: string, id: string) => Model | undefined,
  providers: readonly ModelRoleProvider[],
  fail: Fail,
): boolean {
  if (!key.includes("/")) {
    if (roles.has(key)) return true;
    fail(path, `Unknown role "${key}"`);
    return false;
  }
  if (key.endsWith("/*")) return checkWildcardProvider(path, key, providers, fail);
  const parsed = parseHubSelector(key, find);
  if (parsed && parsed.thinkingLevel === undefined && find(parsed.provider, parsed.id)) return true;
  fail(path, `Unknown model "${key}"`);
  return false;
}

/** A chain entry: a model selector (optionally `@upstream` and an effort suffix) or a `provider/*` wildcard. */
function checkChainEntry(
  path: string,
  raw: string,
  find: (provider: string, id: string) => Model | undefined,
  providers: readonly ModelRoleProvider[],
  fail: Fail,
): void {
  if (raw.endsWith("/*")) {
    checkWildcardProvider(path, raw, providers, fail);
    return;
  }
  const parsed = parseHubSelector(raw, find);
  const model = parsed ? find(parsed.provider, parsed.id) : undefined;
  if (!parsed || !model) {
    fail(path, `Unknown model "${raw}"`);
    return;
  }
  if (
    parsed.thinkingLevel !== undefined &&
    !fallbackThinkingOptions(model).includes(parsed.thinkingLevel)
  ) {
    fail(path, `${model.provider}/${model.id} has no "${parsed.thinkingLevel}" thinking level`);
  }
}

/** `provider/*` (or an id-prefixed `provider/prefix/*`) names a listed provider. */
function checkWildcardProvider(
  path: string,
  pattern: string,
  providers: readonly ModelRoleProvider[],
  fail: Fail,
): boolean {
  const provider = pattern.slice(0, pattern.indexOf("/"));
  if (providers.some((entry) => entry.id === provider)) return true;
  fail(path, `Unknown provider "${provider}"`);
  return false;
}

// ─── Provider refresh jobs ──────────────────────────────────────────────────

interface RefreshJob {
  provider: string;
  status: "running" | "done" | "failed";
  error?: string;
  settledAt?: number;
}

/** In-memory provider refresh jobs of one session, keyed by job id; settled jobs expire. */
class ProviderRefreshJobs {
  readonly #host: HostSession;
  readonly #jobs = new Map<string, RefreshJob>();

  constructor(host: HostSession) {
    this.#host = host;
  }

  /**
   * Refresh `provider`'s model list online, as selecting it in the hub does (never re-minting command credentials).
   * A refresh already running for the provider is joined.
   * @throws ScreenError `unavailable` when the Roles view reports refresh unavailable (an `enabledModels` /
   *   `--models` scope, or no enabled provider); `invalid` for a provider the screen does not list as enabled.
   */
  start(provider: string): string {
    this.#prune();
    const host = this.#host;
    const state = readModelRoles(host);
    const unavailable = refreshUnavailableReason(host.scopedModels().length > 0, state.providers);
    if (unavailable !== undefined) throw new ScreenError("unavailable", unavailable);
    const listed = state.providers.find((entry) => entry.id === provider);
    if (!listed || listed.disabled) {
      throw new ScreenError("invalid", `Unknown or disabled provider "${provider}".`, [
        {
          path: "provider",
          message: listed ? `${provider} is disabled` : `Unknown provider "${provider}"`,
        },
      ]);
    }
    for (const [jobId, job] of this.#jobs)
      if (job.provider === provider && job.status === "running") return jobId;
    const jobId = crypto.randomUUID();
    const job: RefreshJob = { provider, status: "running" };
    this.#jobs.set(jobId, job);
    host.modelRegistry.refreshProvider(provider, "online").then(
      () => {
        job.status = "done";
        job.settledAt = Date.now();
      },
      (error: unknown) => {
        job.status = "failed";
        job.error = errorMessage(error);
        job.settledAt = Date.now();
      },
    );
    this.#evictOverflow();
    return jobId;
  }

  /**
   * The job's progress; a finished job carries the refreshed Roles view.
   * @throws ScreenError `not_found` for an unknown or expired job.
   */
  status(jobId: string): ModelProviderRefreshStatus {
    this.#prune();
    const job = this.#jobs.get(jobId);
    if (!job) throw new ScreenError("not_found", `No provider refresh job "${jobId}".`);
    if (job.status === "running") return { status: "running" };
    if (job.status === "failed")
      return { status: "failed", ...(job.error ? { error: job.error } : {}) };
    return { status: "done", state: readModelRoles(this.#host) };
  }

  /** Drop settled jobs past their TTL. */
  #prune(): void {
    const cutoff = Date.now() - REFRESH_JOB_TTL_MS;
    for (const [jobId, job] of this.#jobs) {
      if (job.settledAt !== undefined && job.settledAt < cutoff) this.#jobs.delete(jobId);
    }
  }

  /** Keep the map bounded: the oldest settled jobs go first. */
  #evictOverflow(): void {
    for (const [jobId, job] of this.#jobs) {
      if (this.#jobs.size <= MAX_REFRESH_JOBS) return;
      if (job.status !== "running") this.#jobs.delete(jobId);
    }
  }
}
