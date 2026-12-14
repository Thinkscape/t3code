/**
 * `get_settings_panel` / `apply_settings`: omp's `/settings` window, rows and conversions as the terminal's. Writes go
 * to the session's global layer through the session's Settings, validated as one batch and flushed before the reply;
 * nothing here switches the live session's model or thinking level.
 */
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { orderedSettings } from "@oh-my-pi/pi-coding-agent/config/all-settings";
import { type AnySetting, lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import type { SettingProvenance, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
  getAllSettingDefs,
  getSettingDef,
  getSettingsForTab,
  SETTING_TABS,
  type SettingDef,
  type SettingsDisplayEntry,
  type SettingsHost,
  type SubmenuOption,
  type SubmenuSettingDef,
  TAB_GROUPS,
} from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import {
  sanitizeDisplayLineField,
  sanitizeDisplaySingleLine,
} from "@oh-my-pi/pi-coding-agent/extensibility/inventory/display-text";
import { showsUsage } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import {
  normalizeProviderMaxInFlightRequests,
  validateProviderMaxInFlightRequests,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTodoBackend } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { listThemes } from "@oh-my-pi/pi-tui/theme/loader";
import type { HostSession } from "./host.ts";
import { ScreenError, type ScreenErrorDetail, type ScreenHandlers } from "./screen-error.ts";

/** How a settings row is edited. */
type SettingsPanelControl = SettingDef["type"];

interface SettingsPanelOption {
  value: string;
  label: string;
  description?: string;
}

interface SettingsPanelTab {
  id: string;
  label: string;
  /** Section headings in display order. */
  groups: string[];
}

interface SettingsPanelEntry {
  path: string;
  tab: string;
  group?: string;
  label: string;
  description: string;
  warning?: string;
  control: SettingsPanelControl;
  options?: SettingsPanelOption[];
  ordered?: boolean;
  /** Credential: `value` is never sent; `credentialSet` reports whether one is stored. */
  secret?: boolean;
  /** The stored value as the row shows it (see {@link displayValue}). */
  value?: unknown;
  credentialSet?: boolean;
  defaultValue: unknown;
  provenance: SettingProvenance;
  writable: boolean;
  visible: boolean;
  terminalOnly?: boolean;
}

interface SettingsPanel {
  revision: string;
  tabs: SettingsPanelTab[];
  entries: SettingsPanelEntry[];
}

interface ApplySettingsResult {
  revision: string;
  applied: string[];
  panel: SettingsPanel;
}

// ─── Settings host (ported from omp's config/settings-ui.ts, scoped) ─────────

/** What a row condition reads: effective setting values (a draft's where it has one) and their layers. */
interface SettingsReader {
  get(id: string): unknown;
  provenance(id: string): SettingProvenance | undefined;
}

/** Conditions on the machine omp runs on. */
const HOST_CONDITIONS: Record<string, () => boolean> = {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- omp's own condition; an extension has no HostProcess.
  macOS: () => process.platform === "darwin",
};

/**
 * Conditions on the terminal omp draws in. A host screen configures omp's terminal UI from outside it, so rows
 * behind these show regardless of the current terminal.
 */
const TERMINAL_CONDITIONS: Readonly<Record<string, true>> = {
  hasImageProtocol: true,
  nativeRendering: true,
};

/** Conditions on settings values, by the setting ids omp's own conditions read. */
const SETTINGS_CONDITIONS: Record<string, (read: SettingsReader) => boolean> = {
  advisorEnabled: (read) => read.get("advisor.enabled") === true,
  vimModeEnabled: (read) => read.get("tui.vimMode") === true,
  composerPredictionsEnabled: (read) => read.get("composer.predictions") === true,
  usageLinesShown: (read) => read.get("display.usage.enabled") === true,
  // The usage facts replies show: none while usage lines are off.
  requestUsageShown: (read) => {
    const items = read.get("display.usage.items");
    return (
      read.get("display.usage.enabled") === true &&
      showsUsage(new Set(Array.isArray(items) ? items : []), "request")
    );
  },
  hindsightActive: (read) => read.get("memory.backend") === "hindsight",
  mnemopiActive: (read) => read.get("memory.backend") === "mnemopi",
  autolearnActive: (read) => read.get("autolearn.enabled") === true,
  autoThinkingActive: (read) => read.get("defaultThinkingLevel") === "auto",
  usageAwareFallbackEnabled: (read) => read.get("retry.usageAwareFallback") === true,
  planModeEnabled: (read) => read.get("plan.enabled") === true,
  planAutosaveEnabled: (read) =>
    read.get("plan.enabled") === true && read.get("plan.autosave") === true,
  // These editors write the global layer; hide them so a project-supplied list is never promoted to global.
  contextFilesExtraNotProject: (read) => read.provenance("contextFiles.extra") !== "project",
  restrictedFoldersNotProject: (read) => read.provenance("tools.restrictedFolders") !== "project",
  perCallModelAllowNotProject: (read) => read.provenance("task.perCallModelAllow") !== "project",
  unpausedProvidersNotProject: (read) => read.provenance("auth.unpausedProviders") !== "project",
  lspProjectConfigNotProject: (read) => read.provenance("lsp.projectConfig") !== "project",
  lspLocalBinariesNotProject: (read) => read.provenance("lsp.localBinaries") !== "project",
  lspWorkspaceDiagnosticsNotProject: (read) =>
    read.provenance("lsp.workspaceDiagnostics") !== "project",
};

/**
 * Whether `setting` changes only omp's terminal UI: the Appearance tab (save its Images rows, which also govern what
 * reaches the model) and every row conditioned on what the terminal can draw.
 */
function isTerminalOnlySetting(setting: AnySetting): boolean {
  const ui = setting.ui;
  if (!ui) return false;
  if (ui.condition !== undefined && Object.hasOwn(TERMINAL_CONDITIONS, ui.condition)) return true;
  return ui.tab === "appearance" && ui.group !== "Images";
}

/** Description suffix telling the panel user that an environment variable is in play. */
function envNote(setting: AnySetting): string {
  if (!setting.envName || setting.envValue() === undefined) return "";
  return setting.envFallback
    ? ` Unset, it falls back to $${setting.envName}.`
    : ` $${setting.envName} overrides this setting while it is set.`;
}

/**
 * The settings panel's host over `scope`: it reads and writes the layers of `scope`, never an environment-supplied
 * value; row conditions read `draft` (stored values by setting id) in place of the stored value where it has one.
 */
function createScopedSettingsHost(
  scope: Settings,
  draft?: ReadonlyMap<string, unknown>,
): SettingsHost {
  const reader: SettingsReader = {
    get: (id) => (draft?.has(id) ? draft.get(id) : lookup(id)?.get(scope)),
    provenance: (id) => lookup(id)?.provenance(scope),
  };
  const condition = (name: string): (() => boolean) | undefined => {
    if (Object.hasOwn(HOST_CONDITIONS, name)) return HOST_CONDITIONS[name];
    if (Object.hasOwn(TERMINAL_CONDITIONS, name)) return () => true;
    if (!Object.hasOwn(SETTINGS_CONDITIONS, name)) return undefined;
    const test = SETTINGS_CONDITIONS[name]!;
    return () => test(reader);
  };
  const entries: SettingsDisplayEntry[] = [];
  for (const tab of SETTING_TABS) {
    for (const setting of orderedSettings()) {
      const ui = setting.ui;
      if (ui?.tab !== tab) continue;
      const note = envNote(setting);
      entries.push({
        path: setting.id,
        type: setting.type,
        defaultValue: setting.default,
        ui: note ? { ...ui, description: `${ui.description}${note}` } : ui,
        enumValues: setting.enumValues,
        credential: setting.isCredential,
        condition: ui.condition ? condition(ui.condition) : undefined,
      });
    }
  }
  const resolve = (path: string): AnySetting => {
    const setting = lookup(path);
    if (!setting) throw new Error(`Unknown setting: ${path}`);
    return setting;
  };
  return {
    entries,
    get: (path) => lookup(path)?.layered(scope),
    set: (path, value) => resolve(path).set(scope, value),
    unset: (path) => resolve(path).unset(scope),
    normalizeProviderLimits: normalizeProviderMaxInFlightRequests,
    validateProviderLimits: validateProviderMaxInFlightRequests,
  };
}

// ─── Values (ported from the host-screens branch's config/settings-values.ts) ─

/** Thinking level offered before the model's own efforts. */
const AUTO_THINKING = "auto";

/** Number settings stored as -1 for "the built-in default", shown and picked as `default`. */
const DEFAULT_SENTINEL_SETTINGS: Readonly<Record<string, true>> = {
  "compaction.thresholdPercent": true,
  "compaction.thresholdTokens": true,
};

/** The record setting edited as per-provider request limits. */
const PROVIDER_LIMITS_SETTING = "providers.maxInFlightRequests";

/**
 * The built-in composer shapes, in registration order, by their own copy (`ui/styles/composer/shapes.ts`, which an
 * extension cannot import). Extension shapes register only in the interactive terminal, never in RPC mode.
 */
const COMPOSER_SHAPES: readonly SubmenuOption[] = [
  {
    value: "band",
    label: "Status Band (Default)",
    description: "Flush soft-capped status band above a curved prompt, no frame",
  },
  {
    value: "box",
    label: "Rounded Box",
    description: "Status line embedded in top border, compact 2-line prompt",
  },
  {
    value: "claude",
    label: "Claude Code",
    description: "Full-width horizontal rules above and below, status line at bottom",
  },
  { value: "pi", label: "Pi", description: "Framed horizontal rules with status line at bottom" },
  {
    value: "borderless",
    label: "Borderless",
    description: "Clean prompt glyph with status line at bottom, no box borders",
  },
  {
    value: "rule",
    label: "Top Rule Dock",
    description: "Single top rule with status docked onto it and below",
  },
  {
    value: "field",
    label: "Compact Field",
    description: "Filled one-row field with accent end caps",
  },
  {
    value: "rail",
    label: "Accent Rail",
    description: "Filled one-row field anchored by a single accent rail",
  },
];

/** The settings pages' labels (`ui/overlays/settings/pages.ts`, which an extension cannot import). */
const TAB_LABELS: Readonly<Record<string, string>> = {
  appearance: "Appearance",
  model: "Model",
  interaction: "Interaction",
  context: "Context",
  memory: "Memory",
  files: "Files",
  shell: "Shell",
  tools: "Tools",
  tasks: "Tasks",
  providers: "Providers",
};

/** Runtime facts the settings menus need beyond the schema. */
interface SettingsChoices {
  /** Thinking levels the current model supports. */
  readonly availableThinkingLevels: readonly string[];
  readonly availableThemes: readonly string[];
  /** Host-supplied choices for menu settings, by setting path. */
  readonly runtimeOptions: ReadonlyMap<string, readonly SubmenuOption[]>;
  /** Provider ids for the in-flight limits editor. */
  readonly providers: readonly string[];
}

/** The session's settings choices, once its startup-deferred extensions have bound (their todo backends count). */
async function settingsChoices(host: HostSession): Promise<SettingsChoices> {
  const [availableThemes] = await Promise.all([listThemes(), host.loadDeferredExtensions()]);
  const model = host.currentModel();
  return {
    availableThinkingLevels: model ? [...getSupportedEfforts(model)] : [],
    availableThemes,
    runtimeOptions: new Map([[cfgTodoBackend.id, host.todoBackendOptions()]]),
    providers: [...new Set(host.availableModels().map((entry) => entry.provider))].sort((a, b) =>
      a.localeCompare(b),
    ),
  };
}

/** The choices a menu row lists: its declared options, or the runtime ones its setting takes. */
function submenuOptions(
  def: SubmenuSettingDef,
  choices: SettingsChoices,
): readonly SubmenuOption[] {
  if (def.path === "defaultThinkingLevel")
    return [AUTO_THINKING, ...choices.availableThinkingLevels].map(
      (level) =>
        def.options.find((option) => option.value === level) ?? { value: level, label: level },
    );
  if (def.path === "theme.dark" || def.path === "theme.light")
    return choices.availableThemes.map((name) => ({ value: name, label: name }));
  if (def.path === "composer.shape") return COMPOSER_SHAPES;
  const runtime = choices.runtimeOptions.get(def.path);
  if (!runtime) return def.options;
  return runtime.map((option) => ({
    value: option.value,
    label: sanitizeDisplaySingleLine(option.label),
    description: sanitizeDisplayLineField(option.description),
  }));
}

/** The option value a menu row shows for stored `value`. */
function submenuValue(path: string, value: unknown, choices: SettingsChoices): string {
  const raw = String(value ?? "");
  if (Object.hasOwn(DEFAULT_SENTINEL_SETTINGS, path) && (raw === "-1" || raw === ""))
    return "default";
  return choices.runtimeOptions.has(path) ? sanitizeDisplaySingleLine(raw) : raw;
}

/** The text a text row shows and edits for stored `value` (JSON for lists and records). */
function textValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** The strings a multi-select row has selected. */
function selectedValues(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/**
 * The stored value an edit of row `path` to `value` (a menu option or the text typed) writes: -1 for `default`
 * sentinels, JSON for lists and records (provider limits validated), and a number or boolean where the setting
 * currently holds one.
 *
 * @throws Error when list or record JSON does not parse to its kind, or provider limits are invalid.
 */
function settingValueFromText(host: SettingsHost, path: string, value: string): unknown {
  if (Object.hasOwn(DEFAULT_SENTINEL_SETTINGS, path) && value === "default") return -1;
  const def = getSettingDef(host.entries, path);
  if (def?.schemaType === "array") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`Invalid array JSON for ${path}`);
    }
    if (!Array.isArray(parsed)) throw new Error(`Invalid array JSON for ${path}`);
    return parsed;
  }
  if (def?.schemaType === "record") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value || "{}");
    } catch {
      throw new Error(`Invalid record JSON for ${path}`);
    }
    if (!isRecord(parsed)) throw new Error(`Invalid record JSON for ${path}`);
    return path === PROVIDER_LIMITS_SETTING ? host.validateProviderLimits(parsed) : parsed;
  }
  const current = host.get(path);
  if (typeof current === "number") return Number(value);
  if (typeof current === "boolean") return value === "true";
  return value;
}

// ─── Panel (ported from the host-screens branch's modes/rpc/rpc-settings-panel.ts) ─

/** Display values by path to write, and paths to unset. */
interface SettingsEdits {
  readonly set: Readonly<Record<string, unknown>>;
  readonly unset: readonly string[];
}

const NOT_A_PANEL_SETTING = "Not a settings panel setting";

/** A panel row with the schema it was built from. */
interface PanelRow {
  readonly def: SettingDef;
  readonly setting: AnySetting;
  readonly entry: SettingsPanelEntry;
}

/** A built panel, its rows by path, and the host they were read through. */
interface PanelModel {
  readonly panel: SettingsPanel;
  readonly rows: ReadonlyMap<string, PanelRow>;
  readonly host: SettingsHost;
}

/**
 * The value a row shows for stored `value`: a boolean (switch), the string option value (enum, submenu; `default`
 * for a -1 sentinel), the edited text (text; JSON for lists and records), the selected option values (multiselect),
 * or the limits by provider (provider limits).
 */
function displayValue(
  def: SettingDef,
  host: SettingsHost,
  choices: SettingsChoices,
  value: unknown,
): unknown {
  switch (def.type) {
    case "boolean":
      return Boolean(value);
    case "enum":
      return String(value ?? "");
    case "submenu":
      return submenuValue(def.path, value, choices);
    case "text":
      return textValue(value);
    case "providerLimits":
      return host.normalizeProviderLimits(value);
    case "multiselect":
      return selectedValues(value);
  }
}

function panelOption(option: SubmenuOption): SettingsPanelOption {
  return option.description
    ? { value: option.value, label: option.label, description: option.description }
    : { value: option.value, label: option.label };
}

/** The choices a row lists: an enum's values, a menu's resolved options, the providers a limit can name. */
function rowOptions(def: SettingDef, choices: SettingsChoices): SettingsPanelOption[] | undefined {
  switch (def.type) {
    case "enum":
      return def.values.map((value) => ({ value, label: value }));
    case "submenu":
      return submenuOptions(def, choices).map(panelOption);
    case "multiselect":
      return def.options.map(panelOption);
    case "providerLimits":
      return choices.providers.map((provider) => ({ value: provider, label: provider }));
    default:
      return undefined;
  }
}

/**
 * The stored value display `value` of row `def` writes, converted by the window's own rules; `undefined` for a
 * cleared text row, which the window unsets.
 *
 * @throws Error when the value has the wrong type, names no offered option, or the setting rejects it.
 */
function storedValue(
  def: SettingDef,
  setting: AnySetting,
  host: SettingsHost,
  choices: SettingsChoices,
  value: unknown,
): unknown {
  let stored: unknown;
  switch (def.type) {
    case "boolean":
      if (typeof value !== "boolean") throw new Error("Expected true or false");
      stored = value;
      break;
    case "enum":
      if (typeof value !== "string" || !def.values.includes(value))
        throw new Error(`Expected one of: ${def.values.join(", ")}`);
      stored = value;
      break;
    case "submenu": {
      const options = submenuOptions(def, choices);
      if (typeof value !== "string" || !options.some((option) => option.value === value))
        throw new Error(`Expected one of: ${options.map((option) => option.value).join(", ")}`);
      stored = settingValueFromText(host, def.path, value);
      break;
    }
    case "text":
      if (typeof value !== "string") throw new Error("Expected a string");
      if (value === "") return undefined;
      stored = settingValueFromText(host, def.path, value);
      break;
    case "multiselect": {
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))
        throw new Error("Expected a list of option values");
      const unknown = value.filter(
        (entry) => !def.options.some((option) => option.value === entry),
      );
      if (unknown.length > 0) throw new Error(`Unknown options: ${unknown.join(", ")}`);
      stored = value;
      break;
    }
    case "providerLimits":
      if (!isRecord(value)) throw new Error("Expected request limits keyed by provider id");
      stored = host.validateProviderLimits(value);
      break;
  }
  const normalize = setting.definition.normalize;
  setting.assertWritable(normalize ? normalize(stored) : stored);
  return stored;
}

/**
 * Layer supplying `setting`, as a global write would see it: a soft-pinned protocol default (which a global write
 * releases) reads as the default. (Stock omp 19.6 has no session model presets, so nothing reads as preset-held.)
 */
function rowProvenance(scope: Settings, setting: AnySetting): SettingProvenance {
  const provenance = setting.provenance(scope);
  return provenance === "runtime" && !scope.hasRuntimeOverride(setting) ? "default" : provenance;
}

/**
 * The panel over `scope`. With `edits`, row conditions read them as if applied (stored values, unset paths at their
 * default); invalid edits are left out. Values, provenance and the revision stay the stored state's.
 */
function buildPanel(scope: Settings, choices: SettingsChoices, edits?: SettingsEdits): PanelModel {
  const host = createScopedSettingsHost(scope);
  let conditionHost = host;
  if (edits) {
    const defs = new Map(getAllSettingDefs(host.entries).map((def) => [def.path, def]));
    const draft = new Map<string, unknown>();
    for (const [path, value] of Object.entries(edits.set)) {
      const def = defs.get(path);
      const setting = lookup(path);
      if (!def || !setting || setting.isCredential) continue;
      try {
        const stored = storedValue(def, setting, host, choices, value);
        draft.set(path, stored === undefined ? setting.default : stored);
      } catch {
        // An invalid edit leaves visibility as stored; apply reports it.
      }
    }
    for (const path of edits.unset) {
      const setting = lookup(path);
      if (setting && defs.has(path) && !setting.isCredential) draft.set(path, setting.default);
    }
    conditionHost = createScopedSettingsHost(scope, draft);
  }
  const conditions = new Map(conditionHost.entries.map((entry) => [entry.path, entry.condition]));

  const rows = new Map<string, PanelRow>();
  const entries: SettingsPanelEntry[] = [];
  const state: unknown[] = [];
  for (const tab of SETTING_TABS) {
    for (const def of getSettingsForTab(host.entries, tab)) {
      const setting = lookup(def.path);
      if (!setting) continue;
      const stored = host.get(def.path);
      const provenance = rowProvenance(scope, setting);
      const secret = setting.isCredential;
      const writable = !secret && (provenance === "default" || provenance === "global");
      const condition = conditions.get(def.path);
      const options = rowOptions(def, choices);
      const entry: SettingsPanelEntry = {
        path: def.path,
        tab: def.tab,
        ...(def.group ? { group: def.group } : {}),
        label: def.label,
        description: def.description,
        ...(def.warning ? { warning: def.warning } : {}),
        control: def.type,
        ...(options ? { options } : {}),
        ...(def.type === "multiselect" ? { ordered: def.ordered } : {}),
        ...(secret
          ? { secret: true, credentialSet: Boolean(stored), defaultValue: "" }
          : {
              value: displayValue(def, host, choices, stored),
              defaultValue: displayValue(def, host, choices, def.defaultValue),
            }),
        provenance,
        writable,
        visible: condition ? condition() : true,
        ...(isTerminalOnlySetting(setting) ? { terminalOnly: true } : {}),
      };
      entries.push(entry);
      rows.set(def.path, { def, setting, entry });
      // A credential enters the revision as set or not, never by value.
      state.push([def.path, provenance, secret ? Boolean(stored) : (stored ?? null)]);
    }
  }
  const revision = Bun.hash(JSON.stringify(state)).toString(36);
  const tabs = SETTING_TABS.map((id) => ({
    id,
    label: TAB_LABELS[id] ?? id,
    groups: [...TAB_GROUPS[id]],
  }));
  return { panel: { revision, tabs, entries }, rows, host };
}

/**
 * Re-read the config files first, so the panel and its revision follow writes another process or a file edit made
 * since the last reload. A source that fails to load keeps the layers already loaded.
 */
async function reloadSettings(scope: Settings): Promise<void> {
  try {
    await scope.reloadFromDisk({ includeParents: true });
  } catch (error) {
    logger.warn("Settings panel: config reload failed; using the loaded settings", {
      error: String(error),
    });
  }
}

/** Why panel row `row` may not be written; `undefined` when it may. */
function writeRefusal(row: PanelRow): string | undefined {
  if (row.entry.secret) return "Credentials cannot be written here";
  if (!row.entry.writable) return `Supplied by the ${row.entry.provenance} layer`;
  if (!row.entry.visible) return "Hidden by its condition";
  return undefined;
}

async function applySettings(
  host: HostSession,
  params: Record<string, unknown>,
): Promise<ApplySettingsResult> {
  const scope = host.settings;
  const set = (params.set ?? {}) as Record<string, unknown>;
  const unset = [...new Set((params.unset ?? []) as string[])];
  await reloadSettings(scope);
  const choices = await settingsChoices(host);
  const current = buildPanel(scope, choices);
  if (current.panel.revision !== params.revision)
    throw new ScreenError(
      "stale_revision",
      "Settings changed since the panel was read; reload it.",
    );

  // Rows a batch edit reveals (a feature turned on with its options) accept edits in the same batch.
  const proposed = buildPanel(scope, choices, { set, unset });
  const details: ScreenErrorDetail[] = [];
  const writes: { path: string; value: unknown }[] = [];
  for (const [path, value] of Object.entries(set)) {
    if (unset.includes(path)) {
      details.push({ path, message: "Both set and unset" });
      continue;
    }
    const row = proposed.rows.get(path);
    const refusal = row ? writeRefusal(row) : NOT_A_PANEL_SETTING;
    if (!row || refusal) {
      details.push({ path, message: refusal ?? NOT_A_PANEL_SETTING });
      continue;
    }
    try {
      writes.push({
        path,
        value: storedValue(row.def, row.setting, proposed.host, choices, value),
      });
    } catch (error) {
      details.push({ path, message: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const path of unset) {
    const row = proposed.rows.get(path);
    const refusal = row ? writeRefusal(row) : NOT_A_PANEL_SETTING;
    if (refusal) details.push({ path, message: refusal });
    else writes.push({ path, value: undefined });
  }
  if (details.length > 0) throw new ScreenError("invalid", "Settings were not applied.", details);

  for (const { path, value } of writes) {
    if (value === undefined) proposed.host.unset(path);
    else proposed.host.set(path, value);
  }
  await scope.flush();
  const next = buildPanel(scope, choices);
  return {
    revision: next.panel.revision,
    applied: writes.map((write) => write.path),
    panel: next.panel,
  };
}

/** The settings screen's handlers for `host`, keyed by command name. */
export function createSettingsPanelHandlers(host: HostSession): ScreenHandlers {
  return {
    get_settings_panel: async (params) => {
      const scope = host.settings;
      await reloadSettings(scope);
      const choices = await settingsChoices(host);
      const draft = params.draft as Record<string, unknown> | undefined;
      return buildPanel(scope, choices, draft ? { set: draft, unset: [] } : undefined).panel;
    },
    apply_settings: (params) => applySettings(host, params),
  };
}
