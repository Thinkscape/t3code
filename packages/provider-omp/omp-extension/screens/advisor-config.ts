/**
 * The advisor screen (`get_advisor_config`, `save_advisor_config`): `/advisor configure`'s data and save. omp's
 * `advisor/*` modules do not load in an extension, so the editor's `WATCHDOG.yml` load/save, path resolution, slug
 * rule and default tool names are copied here from omp 19.6.0 (`advisor/config.ts`, `advisor/advisor-config-types.ts`,
 * `advisor/advise-tool.ts`), and the validation and save from the host-screens branch's `advisor/config-edit.ts`.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- omp extension code: it runs inside omp, without Effect.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- omp extension code: it runs inside omp, without Effect.
import * as NodePath from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Model } from "@oh-my-pi/pi-ai";
import {
  resolveAdvisorRoleSelection,
  resolveModelOverride,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getAgentDir, getProjectDir, isEnoent, logger, slugify } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import type { HostSession } from "./host.ts";
import { ScreenError, type ScreenErrorDetail, type ScreenHandlers } from "./screen-error.ts";

// ─── Types (omp 19.6.0 advisor/advisor-config-types.ts) ─────────────────────

export const ADVISOR_REVIEW_MODES = ["turn", "agent-end"] as const;
export const ADVISOR_SYNC_BACKLOG_MODES = ["off", "1", "3", "5", "strict"] as const;
export const ADVISOR_SESSION_SCOPES = ["main", "subagent", "all"] as const;

type AdvisorReviewMode = (typeof ADVISOR_REVIEW_MODES)[number];
type AdvisorSyncBacklog = (typeof ADVISOR_SYNC_BACKLOG_MODES)[number];
type AdvisorSessionScope = (typeof ADVISOR_SESSION_SCOPES)[number];

/** One advisor declared in `WATCHDOG.yml`. */
interface AdvisorConfig {
  name: string;
  model?: string;
  tools?: string[];
  instructions?: string;
  enabled?: boolean;
  maxNotesPerUpdate?: number;
  reviewMode?: AdvisorReviewMode;
  reviewInterval?: number;
  syncBacklog?: AdvisorSyncBacklog;
  scope?: AdvisorSessionScope;
  includeReasoning?: boolean;
}

/** Which level a `WATCHDOG.yml` lives at: the project root or the user agent dir. */
type AdvisorConfigScope = "project" | "user";

/** Editable raw contents of one `WATCHDOG.yml`, without cross-level merging or `@import` expansion. */
interface WatchdogConfigDoc {
  instructions?: string;
  maxNotesPerUpdate?: number;
  advisors: AdvisorConfig[];
  /** Per-entry problems found while loading (dropped entries). */
  warnings?: string[];
}

/** omp 19.6.0 `advisor/advise-tool.ts`: the tools an advisor without `tools` gets. */
const ADVISOR_DEFAULT_TOOL_NAMES: readonly string[] = ["read", "grep", "glob"];

// ─── WATCHDOG.yml load/save (omp 19.6.0 advisor/config.ts) ──────────────────

const reviewIntervalSchema = type("1 <= number.integer <= 9007199254740991");
const syncBacklogSchema = type.enumerated(...ADVISOR_SYNC_BACKLOG_MODES);
const sessionScopeSchema = type.enumerated(...ADVISOR_SESSION_SCOPES);
const syncBacklogEntrySchema = type.enumerated(...ADVISOR_SYNC_BACKLOG_MODES, 1, 3, 5);
const SYNC_BACKLOG_NUMERIC_THRESHOLDS = { 1: "1", 3: "3", 5: "5" } as const;

function normalizeSyncBacklog(
  value: AdvisorSyncBacklog | keyof typeof SYNC_BACKLOG_NUMERIC_THRESHOLDS,
): AdvisorSyncBacklog {
  return typeof value === "number" ? SYNC_BACKLOG_NUMERIC_THRESHOLDS[value] : value;
}

const advisorEntrySchema = type({
  name: "string",
  "model?": "string",
  "tools?": "string[]",
  "reviewMode?": "'turn' | 'agent-end'",
  "reviewInterval?": reviewIntervalSchema,
  "syncBacklog?": syncBacklogEntrySchema,
  "instructions?": "string",
  "enabled?": "boolean",
  "maxNotesPerUpdate?": "number",
  "scope?": sessionScopeSchema,
  "includeReasoning?": "boolean",
});

type AdvisorYamlEntry = typeof advisorEntrySchema.infer;

/** Validate one parsed `WATCHDOG.yml` per entry: a malformed advisor drops out with a warning naming it. */
function parseWatchdogDoc(
  doc: Record<string, unknown>,
  filePath: string,
): {
  instructions: string | undefined;
  entries: AdvisorYamlEntry[];
  sharedMaxNotesPerUpdate: number | undefined;
  warnings: string[];
} {
  const warnings: string[] = [];
  const rawInstructions = doc.instructions;
  const instructions = typeof rawInstructions === "string" ? rawInstructions : undefined;
  if (rawInstructions !== undefined && instructions === undefined) {
    warnings.push(`${filePath}: instructions must be a string — ignored`);
  }
  const rawMaxNotes = doc.maxNotesPerUpdate;
  const sharedMaxNotesPerUpdate =
    typeof rawMaxNotes === "number" && Number.isFinite(rawMaxNotes) && rawMaxNotes >= 1
      ? Math.trunc(rawMaxNotes)
      : undefined;
  const rawAdvisors = doc.advisors;
  if (rawAdvisors !== undefined && !Array.isArray(rawAdvisors)) {
    warnings.push(`${filePath}: advisors must be a list — ignored`);
  }
  const entries: AdvisorYamlEntry[] = [];
  for (const [index, rawEntry] of (Array.isArray(rawAdvisors) ? rawAdvisors : []).entries()) {
    const result = advisorEntrySchema(rawEntry);
    if (result instanceof type.errors) {
      const rawName =
        rawEntry && typeof rawEntry === "object"
          ? (rawEntry as Record<string, unknown>).name
          : undefined;
      const label =
        typeof rawName === "string" && rawName.trim() ? `"${rawName}"` : `#${index + 1}`;
      warnings.push(`${filePath}: advisor ${label} dropped — ${result.summary}`);
      continue;
    }
    entries.push(result);
  }
  return { instructions, entries, sharedMaxNotesPerUpdate, warnings };
}

/** An advisor name's slug, which keys advisors in discovery; `"advisor"` when nothing survives. */
function slugifyAdvisorName(name: string): string {
  return slugify(name) || "advisor";
}

/** The `WATCHDOG.{yml,yaml}` a scope edits: the canonical `.yml`, or an existing `.yaml` when only that exists. */
async function resolveAdvisorConfigEditPath(
  scope: AdvisorConfigScope,
  dirs: { projectDir: string; agentDir: string },
): Promise<string> {
  const dir = scope === "user" ? dirs.agentDir : dirs.projectDir;
  const yml = NodePath.join(dir, "WATCHDOG.yml");
  const yaml = NodePath.join(dir, "WATCHDOG.yaml");
  if (!(await Bun.file(yml).exists()) && (await Bun.file(yaml).exists())) return yaml;
  return yml;
}

/** One `WATCHDOG.yml` for editing (raw, un-merged); missing or unparseable files yield an empty doc. */
async function loadWatchdogConfigFile(filePath: string): Promise<WatchdogConfigDoc> {
  let text: string;
  try {
    text = await Bun.file(filePath).text();
  } catch (err) {
    if (!isEnoent(err))
      logger.warn("Advisor config: failed to read for edit", {
        path: filePath,
        error: String(err),
      });
    return { advisors: [] };
  }
  let parsed: unknown;
  try {
    parsed = YAML.parse(text);
  } catch (err) {
    logger.warn("Advisor config: failed to parse for edit", { path: filePath, error: String(err) });
    return { advisors: [], warnings: [`${filePath}: failed to parse YAML (${String(err)})`] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const message = `${filePath}: expected a YAML mapping — file skipped`;
    logger.warn("Advisor config", { path: filePath, error: message });
    return { advisors: [], warnings: [message] };
  }
  const { instructions, entries, sharedMaxNotesPerUpdate, warnings } = parseWatchdogDoc(
    parsed as Record<string, unknown>,
    filePath,
  );
  for (const message of warnings) logger.warn("Advisor config", { path: filePath, error: message });
  const advisors = entries.map((a) => {
    const advisor: AdvisorConfig = { name: a.name };
    if (a.model?.trim()) advisor.model = a.model;
    if (a.tools !== undefined) advisor.tools = [...a.tools];
    if (a.reviewMode !== undefined) advisor.reviewMode = a.reviewMode;
    if (a.reviewInterval !== undefined) advisor.reviewInterval = a.reviewInterval;
    if (a.syncBacklog !== undefined) advisor.syncBacklog = normalizeSyncBacklog(a.syncBacklog);
    if (a.instructions?.trim()) advisor.instructions = a.instructions;
    if (a.enabled !== undefined) advisor.enabled = a.enabled;
    if (
      typeof a.maxNotesPerUpdate === "number" &&
      Number.isFinite(a.maxNotesPerUpdate) &&
      a.maxNotesPerUpdate >= 1
    ) {
      advisor.maxNotesPerUpdate = Math.trunc(a.maxNotesPerUpdate);
    }
    if (a.scope !== undefined) advisor.scope = a.scope;
    if (a.includeReasoning !== undefined) advisor.includeReasoning = a.includeReasoning;
    return advisor;
  });
  const doc: WatchdogConfigDoc = { advisors };
  if (instructions?.trim()) doc.instructions = instructions;
  if (sharedMaxNotesPerUpdate !== undefined) doc.maxNotesPerUpdate = sharedMaxNotesPerUpdate;
  if (warnings.length > 0) doc.warnings = warnings;
  return doc;
}

function appendYamlString(lines: string[], indent: string, key: string, value: string): void {
  const hasSignificantLeadingWhitespace = value.split("\n").some((line) => /^[ \t]/.test(line));
  if (!value.includes("\n") || hasSignificantLeadingWhitespace) {
    lines.push(`${indent}${key}: ${YAML.stringify(value)}`);
    return;
  }
  const normalized = value.replaceAll("\r\n", "\n");
  let trailingNewlines = 0;
  for (let index = normalized.length - 1; index >= 0 && normalized[index] === "\n"; index--) {
    trailingNewlines++;
  }
  const chomp = trailingNewlines === 0 ? "|2-" : trailingNewlines === 1 ? "|2" : "|2+";
  const body = trailingNewlines === 0 ? normalized : normalized.slice(0, -trailingNewlines);
  lines.push(`${indent}${key}: ${chomp}`);
  for (const line of body.split("\n")) lines.push(`${indent}  ${line}`);
  for (let index = 1; index < trailingNewlines; index++) lines.push(`${indent}  `);
}

/** An editable doc as canonical, hand-editable `WATCHDOG.yml`; `""` for an empty doc. */
function serializeWatchdogConfig(doc: WatchdogConfigDoc): string {
  const lines: string[] = [];
  if (doc.instructions?.trim()) appendYamlString(lines, "", "instructions", doc.instructions);
  if (
    typeof doc.maxNotesPerUpdate === "number" &&
    Number.isFinite(doc.maxNotesPerUpdate) &&
    doc.maxNotesPerUpdate >= 1
  ) {
    lines.push(`maxNotesPerUpdate: ${Math.trunc(doc.maxNotesPerUpdate)}`);
  }
  if (doc.advisors.length > 0) {
    lines.push("advisors:");
    for (const advisor of doc.advisors) {
      lines.push(`  - name: ${YAML.stringify(advisor.name)}`);
      if (advisor.model?.trim()) lines.push(`    model: ${YAML.stringify(advisor.model)}`);
      if (advisor.tools !== undefined) {
        if (advisor.tools.length === 0) {
          lines.push("    tools: []");
        } else {
          lines.push("    tools:");
          for (const tool of advisor.tools) lines.push(`      - ${YAML.stringify(tool)}`);
        }
      }
      if (advisor.reviewMode !== undefined)
        lines.push(`    reviewMode: ${YAML.stringify(advisor.reviewMode)}`);
      if (advisor.syncBacklog !== undefined) {
        syncBacklogSchema.assert(advisor.syncBacklog);
        lines.push(`    syncBacklog: ${YAML.stringify(advisor.syncBacklog)}`);
      }
      if (advisor.instructions?.trim())
        appendYamlString(lines, "    ", "instructions", advisor.instructions);
      if (advisor.enabled !== undefined) lines.push(`    enabled: ${advisor.enabled}`);
      if (
        typeof advisor.maxNotesPerUpdate === "number" &&
        Number.isFinite(advisor.maxNotesPerUpdate) &&
        advisor.maxNotesPerUpdate >= 1
      ) {
        lines.push(`    maxNotesPerUpdate: ${Math.trunc(advisor.maxNotesPerUpdate)}`);
      }
      if (advisor.reviewInterval !== undefined) {
        reviewIntervalSchema.assert(advisor.reviewInterval);
        lines.push(`    reviewInterval: ${advisor.reviewInterval}`);
      }
      if (advisor.scope !== undefined) {
        sessionScopeSchema.assert(advisor.scope);
        lines.push(`    scope: ${YAML.stringify(advisor.scope)}`);
      }
      if (advisor.includeReasoning !== undefined)
        lines.push(`    includeReasoning: ${advisor.includeReasoning}`);
    }
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** Write an editable doc to `WATCHDOG.yml`; an empty doc removes the file. */
async function saveWatchdogConfigFile(filePath: string, doc: WatchdogConfigDoc): Promise<void> {
  const content = serializeWatchdogConfig(doc);
  if (!content.trim()) {
    try {
      await NodeFSP.rm(filePath, { force: true });
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    return;
  }
  await Bun.write(filePath, content);
}

// ─── Editing (the host-screens branch's advisor/config-edit.ts) ─────────────

/**
 * "Project" scope edits the repo-root `WATCHDOG.yml` (the project-level file discovery walks), not the launch subdir;
 * "user" scope edits the agent dir's.
 */
function resolveAdvisorConfigDirs(cwd: string): { projectDir: string; agentDir: string } {
  let projectDir = cwd;
  try {
    projectDir = vcs.repo(cwd)?.root() ?? cwd;
  } catch {
    projectDir = cwd;
  }
  return { projectDir, agentDir: getAgentDir() ?? getProjectDir() };
}

/** The session-backed facts the editor shows and validates against. */
interface AdvisorConfigEditContext {
  resolveModel(selector: string): Model | undefined;
  readonly availableToolNames: readonly string[];
  /** The advisor-role model a seeded or unset advisor uses (`provider/id`). */
  readonly defaultModelLabel?: string;
}

function advisorConfigEditContext(host: HostSession): AdvisorConfigEditContext {
  // The advisor-role model, NOT the first live advisor (which may be a named advisor from another scope).
  const defaultModel = resolveAdvisorRoleSelection(
    host.settings,
    host.modelRegistry.getAvailable(),
  )?.model;
  return {
    resolveModel: (selector) =>
      resolveModelOverride([selector], host.modelRegistry, host.settings).model,
    availableToolNames: host.advisors.availableToolNames(),
    defaultModelLabel: defaultModel ? `${defaultModel.provider}/${defaultModel.id}` : undefined,
  };
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Every problem that keeps `doc` from being saved as the editor would save it: blank or colliding names (discovery
 * keys advisors by slug, so a collision silently drops one), unresolvable models, tools outside the available set,
 * and out-of-range or unknown field values. Empty when the doc is valid.
 */
function validateWatchdogConfigDoc(
  doc: WatchdogConfigDoc,
  context: AdvisorConfigEditContext,
): ScreenErrorDetail[] {
  const problems: ScreenErrorDetail[] = [];
  if (doc.maxNotesPerUpdate !== undefined && !isPositiveInteger(doc.maxNotesPerUpdate)) {
    problems.push({ path: "maxNotesPerUpdate", message: "Must be a positive integer." });
  }
  const available = new Set(context.availableToolNames);
  const slugs = new Map<string, number>();
  for (const [index, advisor] of doc.advisors.entries()) {
    const at = `advisors[${index}]`;
    const name = advisor.name.trim();
    if (!name) {
      problems.push({ path: `${at}.name`, message: "Name must not be empty." });
    } else {
      const slug = slugifyAdvisorName(name);
      const first = slugs.get(slug);
      if (first === undefined) slugs.set(slug, index);
      else
        problems.push({
          path: `${at}.name`,
          message: `"${name}" collides with advisor "${doc.advisors[first]!.name.trim()}"; names must be unique.`,
        });
    }
    const selector = advisor.model?.trim();
    if (selector && !context.resolveModel(selector)) {
      problems.push({ path: `${at}.model`, message: `Unavailable model: ${selector}` });
    }
    if (advisor.tools !== undefined) {
      const seen = new Set<string>();
      for (const tool of advisor.tools) {
        if (!available.has(tool)) {
          problems.push({
            path: `${at}.tools`,
            message: `Tool "${tool}" is not available to advisors.`,
          });
        } else if (seen.has(tool)) {
          problems.push({ path: `${at}.tools`, message: `Tool "${tool}" is listed twice.` });
        }
        seen.add(tool);
      }
    }
    if (advisor.reviewMode !== undefined && !ADVISOR_REVIEW_MODES.includes(advisor.reviewMode)) {
      problems.push({
        path: `${at}.reviewMode`,
        message: `Must be one of ${ADVISOR_REVIEW_MODES.join(", ")}.`,
      });
    }
    if (advisor.reviewInterval !== undefined && !isPositiveInteger(advisor.reviewInterval)) {
      problems.push({ path: `${at}.reviewInterval`, message: "Must be a positive integer." });
    }
    if (
      advisor.syncBacklog !== undefined &&
      !ADVISOR_SYNC_BACKLOG_MODES.includes(advisor.syncBacklog)
    ) {
      problems.push({
        path: `${at}.syncBacklog`,
        message: `Must be one of ${ADVISOR_SYNC_BACKLOG_MODES.join(", ")}.`,
      });
    }
    if (advisor.maxNotesPerUpdate !== undefined && !isPositiveInteger(advisor.maxNotesPerUpdate)) {
      problems.push({ path: `${at}.maxNotesPerUpdate`, message: "Must be a positive integer." });
    }
    if (advisor.scope !== undefined && !ADVISOR_SESSION_SCOPES.includes(advisor.scope)) {
      problems.push({
        path: `${at}.scope`,
        message: `Must be one of ${ADVISOR_SESSION_SCOPES.join(", ")}.`,
      });
    }
  }
  return problems;
}

/** The roster's seeded placeholder (the editor shows one for an empty file), which saving drops again. */
function isSyntheticDefaultAdvisorDoc(doc: WatchdogConfigDoc): boolean {
  if (doc.advisors.length !== 1) return false;
  const advisor = doc.advisors[0]!;
  return (
    advisor.name === "default" &&
    !advisor.model?.trim() &&
    advisor.tools === undefined &&
    advisor.reviewMode === undefined &&
    advisor.reviewInterval === undefined &&
    advisor.syncBacklog === undefined &&
    !advisor.instructions?.trim() &&
    advisor.enabled !== false &&
    advisor.maxNotesPerUpdate === undefined &&
    advisor.scope === undefined &&
    advisor.includeReasoning === undefined
  );
}

/** Opaque revision of a `WATCHDOG.yml`: a hash of its content, `""` when the file is absent. */
async function readAdvisorConfigRevision(filePath: string): Promise<string> {
  let text: string;
  try {
    text = await Bun.file(filePath).text();
  } catch (err) {
    if (isEnoent(err)) return "";
    throw err;
  }
  return Bun.hash(text).toString(16);
}

// ─── Handlers (the host-screens branch's modes/rpc/rpc-advisor-config.ts) ───

interface AdvisorConfigStat {
  name: string;
  status: string;
  tokens: { input: number; output: number; cacheRead: number };
  cost: number;
  contextWindow: number;
  contextTokens: number;
}

interface AdvisorConfigState {
  revision: string;
  scope: AdvisorConfigScope;
  path: string;
  doc: WatchdogConfigDoc;
  defaultModelLabel?: string;
  availableToolNames: string[];
  defaultToolNames: string[];
  stats: AdvisorConfigStat[];
}

async function advisorConfigState(
  host: HostSession,
  scope: AdvisorConfigScope,
): Promise<AdvisorConfigState> {
  const filePath = await resolveAdvisorConfigEditPath(scope, resolveAdvisorConfigDirs(host.cwd()));
  // Revision first: a write landing before the load makes the returned revision stale, never the doc.
  const revision = await readAdvisorConfigRevision(filePath);
  const doc = await loadWatchdogConfigFile(filePath);
  const context = advisorConfigEditContext(host);
  const state: AdvisorConfigState = {
    revision,
    scope,
    path: filePath,
    doc,
    availableToolNames: [...context.availableToolNames],
    defaultToolNames: [...ADVISOR_DEFAULT_TOOL_NAMES],
    stats: host.advisors.stats().advisors.map((stat) => ({
      name: stat.name,
      status: stat.status,
      tokens: {
        input: stat.tokens.input,
        output: stat.tokens.output,
        cacheRead: stat.tokens.cacheRead,
      },
      cost: stat.cost,
      contextWindow: stat.contextWindow,
      contextTokens: stat.contextTokens,
    })),
  };
  if (context.defaultModelLabel) state.defaultModelLabel = context.defaultModelLabel;
  return state;
}

export function createAdvisorConfigHandlers(host: HostSession): ScreenHandlers {
  return {
    get_advisor_config: (params) => advisorConfigState(host, params.scope as AdvisorConfigScope),
    save_advisor_config: async (params) => {
      const scope = params.scope as AdvisorConfigScope;
      const doc = params.doc as WatchdogConfigDoc;
      const problems = validateWatchdogConfigDoc(doc, advisorConfigEditContext(host));
      if (problems.length > 0) {
        throw new ScreenError(
          "invalid",
          `WATCHDOG.yml not saved: ${problems.length} problem${problems.length === 1 ? "" : "s"}.`,
          problems,
        );
      }
      const filePath = await resolveAdvisorConfigEditPath(
        scope,
        resolveAdvisorConfigDirs(host.cwd()),
      );
      if ((await readAdvisorConfigRevision(filePath)) !== params.revision) {
        throw new ScreenError("stale_revision", `${filePath} changed since it was loaded.`);
      }
      await saveWatchdogConfigFile(
        filePath,
        isSyntheticDefaultAdvisorDoc(doc) ? { ...doc, advisors: [] } : doc,
      );
      // Rebuild the live advisors from the merged project + user roster.
      await host.advisors.reload();
      const state = await advisorConfigState(host, scope);
      return { revision: state.revision, state };
    },
  };
}
