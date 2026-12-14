// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/crypto-random-uuid, effecttsgo/extends-native-error, effecttsgo/global-date -- omp extension code: it runs inside omp, without Effect.
/**
 * The `/agents` screen over omp's `createAgentsHubDeps`, with two deps replaced: stock `generateAgent` registers its
 * helper session as `Main` in the global agent registry (replacing, then removing, the live session), so generation
 * uses a private registry; stock `saveAgent` neither validates the identifier nor creates the file exclusively.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AgentRegistry, createAgentSession } from "@oh-my-pi/pi-coding-agent";
import {
  resolveConfiguredModelPatterns,
  resolveModelOverride,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { refreshAgentDiscovery } from "@oh-my-pi/pi-coding-agent/task";
import type { AgentSource } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { shortenPath } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { CONFIG_DIR_NAME, getAgentDir, isEexist, prompt } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import type { HostSession } from "./host.ts";
import { AGENT_CREATION_ARCHITECT_PROMPT, AGENT_CREATION_USER_PROMPT } from "./prompts.ts";
import { ScreenError, type ScreenErrorDetail, type ScreenHandlers } from "./screen-error.ts";

// The hub's types live in `ui/overlays/pickers/agents-hub.tsx`, which an extension cannot import; its deps carry them.
type AgentsHubDeps = ReturnType<typeof createAgentsHubDeps>;
type HubAgent = Awaited<ReturnType<AgentsHubDeps["loadAgents"]>>[number];
type PropertyKind = Parameters<AgentsHubDeps["setAgentOverride"]>[0];
type GeneratedAgentSpec = Parameters<AgentsHubDeps["saveAgent"]>[1];

/** Characters of an agent's system prompt a row previews. */
const PROMPT_PREVIEW_CHARS = 200;
/** Generation jobs kept at once (running and settled). */
const MAX_GENERATION_JOBS = 16;
/** Generations allowed to run at once. */
const MAX_RUNNING_GENERATIONS = 2;
/** How long a settled job (and its draft) stays retrievable. */
const GENERATION_JOB_TTL_MS = 30 * 60_000;
/** Registry id of the generation helper session, on its own private registry. */
const GENERATOR_AGENT_ID = "agent-generator";

const PROPERTIES: readonly PropertyKind[] = ["model", "prewalk", "advisor"];
/** Values the prewalk/advisor chips set; as a `model` value they would be read as a model pattern. */
const SWITCH_VALUES: Readonly<Record<string, true>> = {
  on: true,
  off: true,
  true: true,
  false: true,
};
/** The hub's pattern input refuses control characters. */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

interface HubAgentRow {
  name: string;
  description: string;
  source: AgentSource;
  filePath?: string;
  disabled: boolean;
  promptPreview: string;
  overrides: { model?: string; prewalk?: string; advisor?: string };
  effective: { modelPatterns?: string; model?: string; prewalk?: string; advisor?: string };
}

interface AgentsState {
  revision: string;
  agents: HubAgentRow[];
}

interface AgentGenerationStatus {
  status: "running" | "done" | "failed";
  text?: string;
  spec?: GeneratedAgentSpec;
  error?: string;
}

interface GenerationJob {
  status: AgentGenerationStatus["status"];
  text: string;
  spec?: GeneratedAgentSpec;
  error?: string;
  settledAt?: number;
}

// ─── Shared hub rules (the host-screens branch's task/agents-hub-shared.ts) ──

const SOURCE_ORDER: Readonly<Record<AgentSource, number>> = { project: 0, user: 1, bundled: 2 };

/** The hub's agent order: project, user, then bundled agents, each by name. */
function compareHubAgents(a: HubAgent, b: HubAgent): number {
  return SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.name.localeCompare(b.name);
}

/** Agent identifiers: lowercase kebab-case, two to six words. Doubles as the file name, so no path syntax fits. */
const AGENT_IDENTIFIER_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+){1,5}$/;

const IDENTIFIER_RULE = "must be lowercase kebab-case, 2+ words";

/** An agent file writer refused the spec (invalid identifier, file already present); nothing was written. */
class AgentSpecRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentSpecRejectedError";
  }
}

function extractJsonObject(raw: string): string {
  // A bare object may hold code fences inside its strings: keep it whole.
  try {
    JSON.parse(raw);
    return raw;
  } catch {}
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  return start >= 0 && end >= start ? raw.slice(start, end + 1).trim() : raw.trim();
}

/**
 * The architect's output as a {@link GeneratedAgentSpec}: a bare or fenced JSON object whose `identifier` is
 * lowercase kebab-case (2+ words), whose `whenToUse` starts "Use this agent when" and whose `systemPrompt` is set.
 */
function parseGeneratedAgentSpec(raw: string): GeneratedAgentSpec {
  const parsed: unknown = JSON.parse(extractJsonObject(raw));
  if (!parsed || typeof parsed !== "object") throw new Error("Model output is not a JSON object");
  const { identifier, whenToUse, systemPrompt } = parsed as Partial<
    Record<keyof GeneratedAgentSpec, unknown>
  >;
  if (
    typeof identifier !== "string" ||
    typeof whenToUse !== "string" ||
    typeof systemPrompt !== "string"
  )
    throw new Error(
      "Model output is missing required fields (identifier, whenToUse, systemPrompt)",
    );
  const spec = {
    identifier: identifier.trim(),
    whenToUse: whenToUse.trim(),
    systemPrompt: systemPrompt.trim(),
  };
  if (!AGENT_IDENTIFIER_PATTERN.test(spec.identifier))
    throw new Error(`Generated identifier is invalid (${IDENTIFIER_RULE})`);
  if (!spec.whenToUse.toLowerCase().startsWith("use this agent when"))
    throw new Error("Generated whenToUse must start with 'Use this agent when...'");
  if (!spec.systemPrompt) throw new Error("Generated systemPrompt is empty");
  return spec;
}

// ─── Replaced hub deps ──────────────────────────────────────────────────────

function extractAssistantText(messages: AgentMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const blocks = message.content;
    if (!Array.isArray(blocks)) continue;
    const text = blocks
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        if (!("type" in block) || block.type !== "text" || !("text" in block)) return "";
        const value = block.text;
        return typeof value === "string" ? value : "";
      })
      .join("\n")
      .trim();
    if (text.length > 0) return text;
  }
  return null;
}

/**
 * Stock `generateAgent` with the helper session on a private agent registry under its own id, so the live main
 * session's `Main` registration is never replaced or removed.
 */
async function generateAgent(
  host: HostSession,
  activeModelPattern: string | undefined,
  description: string,
  onText: (text: string) => void,
): Promise<string> {
  const { settings, modelRegistry } = host;
  await modelRegistry.refresh();
  const patterns = resolveConfiguredModelPatterns(
    activeModelPattern ?? settings.getModelRole("default"),
    settings,
  );
  const { model } = resolveModelOverride(patterns, modelRegistry, settings);
  const selectedModel = model ?? modelRegistry.getAvailable()[0];
  if (!selectedModel) throw new Error("No available model to generate agent specification.");
  const { session } = await createAgentSession({
    cwd: host.cwd(),
    authStorage: modelRegistry.authStorage,
    modelRegistry,
    settings,
    model: selectedModel,
    systemPrompt: [prompt.render(AGENT_CREATION_ARCHITECT_PROMPT, {})],
    hasUI: false,
    enableLsp: false,
    enableMCP: false,
    disableExtensionDiscovery: true,
    toolNames: ["__none__"],
    customTools: [],
    skills: [],
    contextFiles: [],
    promptTemplates: [],
    slashCommands: [],
    // A helper for the host session: the host keeps the process-wide effects and provider toggles.
    bindProcessState: false,
    agentRegistry: new AgentRegistry(),
    agentId: GENERATOR_AGENT_ID,
  });
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update" && "assistantMessageEvent" in event) {
      const ame = event.assistantMessageEvent;
      if (ame.type === "text_delta") onText(ame.delta);
    }
  });
  try {
    await session.prompt(prompt.render(AGENT_CREATION_USER_PROMPT, { request: description }), {
      expandPromptTemplates: false,
    });
    const raw = extractAssistantText(session.state.messages);
    if (!raw) throw new Error("No response returned by agent creation architect.");
    return raw;
  } finally {
    unsubscribe();
    await session.dispose();
  }
}

/**
 * Write `spec` as `<identifier>.md` in the scope's agents directory (omp's `getConfigDirs("agents")`): the identifier
 * is validated first so nothing lands outside that directory, and the file is created exclusively.
 * @throws AgentSpecRejectedError for an invalid identifier or an existing file.
 */
async function saveAgent(
  host: HostSession,
  scope: "project" | "user",
  spec: GeneratedAgentSpec,
): Promise<string> {
  if (!AGENT_IDENTIFIER_PATTERN.test(spec.identifier))
    throw new AgentSpecRejectedError(`Agent identifier is invalid (${IDENTIFIER_RULE})`);
  const cwd = host.cwd();
  const targetDir =
    scope === "user"
      ? NodePath.resolve(getAgentDir(), "agents")
      : NodePath.resolve(cwd, CONFIG_DIR_NAME, "agents");
  const filePath = NodePath.join(targetDir, `${spec.identifier}.md`);
  const frontmatter = YAML.stringify(
    { name: spec.identifier, description: spec.whenToUse },
    null,
    2,
  ).trimEnd();
  await NodeFSP.mkdir(targetDir, { recursive: true });
  // O_CREAT|O_EXCL: fails on an existing file (or symlink) instead of a stat-then-write race.
  try {
    await NodeFSP.writeFile(filePath, `---\n${frontmatter}\n---\n\n${spec.systemPrompt.trim()}\n`, {
      flag: "wx",
    });
  } catch (error) {
    if (isEexist(error))
      throw new AgentSpecRejectedError(`Agent file already exists: ${shortenPath(filePath)}`);
    throw error;
  }
  await refreshAgentDiscovery(cwd, host.extensionRoots());
  return filePath;
}

/** The hub's deps for `host`, read per command as the terminal reads them when the hub opens. */
function hubDeps(host: HostSession): AgentsHubDeps {
  const activeModel = host.currentModel();
  const activeModelPattern = activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined;
  const deps = createAgentsHubDeps(
    host.cwd(),
    host.settings,
    host.modelRegistry,
    () => host.extensionRoots(),
    activeModelPattern,
    host.settings.getModelRole("default"),
    (model) => host.effectiveServiceTier(model),
  );
  return {
    ...deps,
    generateAgent: (description, onText) =>
      generateAgent(host, activeModelPattern, description, onText),
    saveAgent: (scope, spec) => saveAgent(host, scope, spec),
  };
}

// ─── Handlers (the host-screens branch's modes/rpc/rpc-agents.ts) ───────────

export function createAgentsHandlers(host: HostSession): ScreenHandlers {
  const jobs = new Map<string, GenerationJob>();

  const pruneJobs = (): void => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.settledAt !== undefined && now - job.settledAt > GENERATION_JOB_TTL_MS)
        jobs.delete(id);
    }
  };

  const findJob = (jobId: string): GenerationJob => {
    pruneJobs();
    const job = jobs.get(jobId);
    if (!job)
      throw new ScreenError("not_found", `No agent generation job ${jobId} (unknown or expired).`);
    return job;
  };

  return {
    get_agents: async () => loadState(hubDeps(host)),

    apply_agents: async (params) => {
      const deps = hubDeps(host);
      const agents = await deps.loadAgents();
      if (params.revision !== agentsRevision(agents))
        throw new ScreenError(
          "stale_revision",
          "Agents changed since they were loaded; reload them.",
        );
      const byName = new Map(agents.map((agent) => [agent.name, agent]));
      const disabled = params.disabled as string[] | undefined;
      const overrides = params.overrides as
        | Partial<Record<PropertyKind, Record<string, string>>>
        | undefined;

      const details: ScreenErrorDetail[] = [];
      disabled?.forEach((name, index) => {
        if (!byName.has(name))
          details.push({ path: `disabled[${index}]`, message: `Unknown agent: ${name}` });
      });
      for (const property of PROPERTIES) {
        for (const [name, value] of Object.entries(overrides?.[property] ?? {})) {
          const entryPath = `overrides.${property}.${name}`;
          if (!byName.has(name))
            details.push({ path: entryPath, message: `Unknown agent: ${name}` });
          const problem = overrideProblem(property, value);
          if (problem) details.push({ path: entryPath, message: problem });
        }
      }
      if (details.length > 0)
        throw new ScreenError("invalid", "Agent edits were rejected.", details);

      if (disabled) {
        // The complete disabled set among discovered agents; entries for agents not found here stay.
        const wanted = new Set(disabled);
        for (const agent of agents) {
          const disable = wanted.has(agent.name);
          if (disable !== agent.disabled) deps.setAgentDisabled(agent.name, { disabled: disable });
        }
      }
      for (const property of PROPERTIES) {
        for (const [name, value] of Object.entries(overrides?.[property] ?? {})) {
          // The hub's `setOverride`: trimmed, blank clears.
          const next = value.trim() || undefined;
          const agent = byName.get(name)!;
          const current =
            property === "model"
              ? agent.overrideModel
              : property === "prewalk"
                ? agent.prewalkOverride
                : agent.advisorOverride;
          if (next !== current) deps.setAgentOverride(property, name, next);
        }
      }
      await host.settings.flush();
      return loadState(deps);
    },

    start_agent_generation: async (params) => {
      const description = String(params.description).trim();
      if (!description)
        throw new ScreenError("invalid", "Description is required.", [
          { path: "description", message: "Description is required." },
        ]);
      pruneJobs();
      let running = 0;
      for (const job of jobs.values()) if (job.status === "running") running++;
      if (running >= MAX_RUNNING_GENERATIONS)
        throw new ScreenError(
          "unavailable",
          "Too many agent generations are running; wait for one to finish.",
        );
      if (jobs.size >= MAX_GENERATION_JOBS) {
        // Evict the oldest settled job (insertion order is start order).
        for (const [id, job] of jobs) {
          if (job.status !== "running") {
            jobs.delete(id);
            break;
          }
        }
      }
      const jobId = crypto.randomUUID();
      const job: GenerationJob = { status: "running", text: "" };
      jobs.set(jobId, job);
      void (async () => {
        try {
          const output = await hubDeps(host).generateAgent(description, (text) => {
            job.text += text;
          });
          job.text = output;
          job.spec = parseGeneratedAgentSpec(output);
          job.status = "done";
        } catch (error) {
          job.error = error instanceof Error ? error.message : String(error);
          job.status = "failed";
        }
        job.settledAt = Date.now();
      })();
      return { jobId };
    },

    get_agent_generation: async (params) => {
      const job = findJob(String(params.jobId));
      const status: AgentGenerationStatus = { status: job.status };
      if (job.text) status.text = job.text;
      if (job.spec) status.spec = job.spec;
      if (job.error !== undefined) status.error = job.error;
      return status;
    },

    save_generated_agent: async (params) => {
      const jobId = String(params.jobId);
      const job = findJob(jobId);
      if (job.status !== "done" || !job.spec)
        throw new ScreenError(
          "invalid",
          job.status === "running"
            ? "The agent is still being generated."
            : "The agent generation failed.",
          [{ path: "jobId", message: `Generation is ${job.status}.` }],
        );
      const scope = params.scope;
      if (scope !== "project" && scope !== "user")
        throw new ScreenError("invalid", "Scope must be project or user.", [
          { path: "scope", message: `Unknown scope: ${String(scope)}` },
        ]);
      const deps = hubDeps(host);
      let filePath: string;
      try {
        filePath = await deps.saveAgent(scope, job.spec);
      } catch (error) {
        if (error instanceof AgentSpecRejectedError)
          throw new ScreenError("invalid", error.message, [
            { path: "identifier", message: error.message },
          ]);
        throw error;
      }
      // The draft is written: it cannot be saved again.
      jobs.delete(jobId);
      const { revision, agents } = await loadState(deps);
      return { path: filePath, revision, agents };
    },
  };
}

async function loadState(deps: AgentsHubDeps): Promise<AgentsState> {
  const agents = (await deps.loadAgents()).sort(compareHubAgents);
  return { revision: agentsRevision(agents), agents: agents.map((agent) => toRow(deps, agent)) };
}

/**
 * Content hash of what the rows derive from: agent definitions (an edited file changes it) and the disabled set and
 * overrides (another client or omp process changes it).
 */
function agentsRevision(agents: readonly HubAgent[]): string {
  const keyed = [...agents]
    .sort(compareHubAgents)
    .map((agent) => [
      agent.name,
      agent.source,
      agent.filePath,
      agent.description,
      agent.systemPrompt,
      agent.model,
      agent.prewalk,
      agent.advisor,
      agent.disabled,
      agent.overrideModel,
      agent.prewalkOverride,
      agent.advisorOverride,
    ]);
  return Bun.hash(JSON.stringify(keyed)).toString(36);
}

/** A row as the hub's list and summary show the agent. */
function toRow(deps: AgentsHubDeps, agent: HubAgent): HubAgentRow {
  const patterns = deps.effectiveModelPatterns(agent);
  const resolved = deps.resolvePatterns(patterns);
  const prewalk = deps.effectivePrewalkPattern(agent);
  const advisor = deps.effectiveAdvisorPattern(agent);
  const overrides: HubAgentRow["overrides"] = {};
  if (agent.overrideModel) overrides.model = agent.overrideModel;
  if (agent.prewalkOverride) overrides.prewalk = agent.prewalkOverride;
  if (agent.advisorOverride) overrides.advisor = agent.advisorOverride;
  const effective: HubAgentRow["effective"] = {};
  if (patterns.length > 0) effective.modelPatterns = patterns.join(",");
  if (resolved) effective.model = resolved;
  if (prewalk) effective.prewalk = prewalk;
  if (advisor) effective.advisor = advisor;
  const row: HubAgentRow = {
    name: agent.name,
    description: agent.description,
    source: agent.source,
    disabled: agent.disabled,
    promptPreview: agent.systemPrompt.trim().slice(0, PROMPT_PREVIEW_CHARS),
    overrides,
    effective,
  };
  if (agent.filePath) row.filePath = shortenPath(agent.filePath);
  return row;
}

/** Why `value` is not something the hub's chips or pattern input could set for `property`, if it is not. */
function overrideProblem(property: PropertyKind, value: unknown): string | undefined {
  if (typeof value !== "string") return "Expected a string.";
  if (CONTROL_CHARS.test(value)) return "Control characters are not allowed.";
  if (property === "model" && Object.hasOwn(SWITCH_VALUES, value.trim().toLowerCase()))
    return 'The model override takes a model pattern, not "on"/"off".';
  return undefined;
}
