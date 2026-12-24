import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Predicate from "effect/Predicate";

/**
 * omp's `/fast` and `/ultrafast` tiers as T3's speed control. Which models take which tier mirrors
 * omp's `serviceTierFamily`, `shouldSendServiceTier` and `realizesPriorityServiceTier`
 * (`packages/ai/src/types.ts`); omp's RPC reports no per-model answer, so recheck on omp changes.
 */
export const OMP_SERVICE_TIER_OPTION_ID = "serviceTier";
export const OMP_STANDARD_SERVICE_TIER = "default";
export const OMP_FAST_SERVICE_TIER = "priority";
export const OMP_ULTRAFAST_SERVICE_TIER = "ultrafast";

export type OmpServiceTier =
  | typeof OMP_STANDARD_SERVICE_TIER
  | typeof OMP_FAST_SERVICE_TIER
  | typeof OMP_ULTRAFAST_SERVICE_TIER;

export type OmpServiceTierFamily = "openai" | "anthropic" | "google" | "devin";

const OPENAI_SERVICE_TIER_APIS: Record<string, true> = {
  "openai-completions": true,
  "openai-responses": true,
  "openai-codex-responses": true,
};

function isOpenAIServiceTierModel(model: unknown): boolean {
  const provider = recordString(model, "provider");
  // Fireworks has its own priority control; GitHub Copilot rejects OpenAI's service_tier field.
  return (
    provider !== "fireworks" &&
    provider !== "github-copilot" &&
    OPENAI_SERVICE_TIER_APIS[recordString(model, "api") ?? ""] === true &&
    identityClass(model) === "openai"
  );
}

/** The family whose tier governs `model` (an omp catalog record), or `undefined` when none does. */
export function ompServiceTierFamily(model: unknown): OmpServiceTierFamily | undefined {
  const provider = recordString(model, "provider");
  const api = recordString(model, "api");
  if (api === "devin-agent") return recordField(model, "priorityLane") ? "devin" : undefined;
  if (provider === "openrouter") {
    const identity = identityClass(model);
    if (identity === "anthropic") return "anthropic";
    if (identity === "gemini") return "google";
    if (identity === "openai") return "openai";
    return undefined;
  }
  if (provider === "openai" || provider === "openai-codex") return "openai";
  if (api === "anthropic-messages") return "anthropic";
  if (provider === "google" || provider === "google-vertex") return "google";
  if (isOpenAIServiceTierModel(model)) return "openai";
  return undefined;
}

function advertisesServiceTier(model: unknown, tier: string): boolean {
  const tiers = recordField(model, "serviceTiers");
  return Array.isArray(tiers) && tiers.includes(tier);
}

function sendsServiceTier(model: unknown, tier: "priority" | "ultrafast"): boolean {
  const provider = recordString(model, "provider");
  if (recordString(model, "api") === "openai-codex-responses") {
    const tiers = recordField(model, "serviceTiers");
    if (tier === "ultrafast") return advertisesServiceTier(model, tier);
    if (Array.isArray(tiers) && tiers.length > 0) return tiers.includes(tier);
  }
  if (tier === "ultrafast") {
    return (
      provider === "openai" ||
      (isOpenAIServiceTierModel(model) && advertisesServiceTier(model, "ultrafast"))
    );
  }
  return (
    provider === "openai" ||
    provider === "openai-codex" ||
    provider === "openrouter" ||
    isOpenAIServiceTierModel(model) ||
    provider === "google" ||
    provider === "google-vertex" ||
    provider === "fireworks"
  );
}

/** Whether omp would serve Fast (`priority`) on `model`, not just accept the setting. */
function realizesFast(model: unknown): boolean {
  const provider = recordString(model, "provider");
  if (provider === "anthropic") return true;
  if (recordString(model, "api") === "devin-agent") {
    return recordField(model, "priorityLane") !== undefined;
  }
  if (provider === "openrouter") {
    const family = ompServiceTierFamily(model);
    return family === "openai" || family === "google";
  }
  if (recordString(model, "api") === "anthropic-messages") return false;
  return sendsServiceTier(model, "priority");
}

/** The speed tiers `model` offers beyond Standard, in picker order. */
export function ompSpeedTiers(model: unknown): ReadonlyArray<OmpServiceTier> {
  const family = ompServiceTierFamily(model);
  if (family === undefined) return [];
  const tiers: Array<OmpServiceTier> = [];
  if (realizesFast(model)) tiers.push(OMP_FAST_SERVICE_TIER);
  if (family === "openai" && sendsServiceTier(model, "ultrafast")) {
    tiers.push(OMP_ULTRAFAST_SERVICE_TIER);
  }
  return tiers;
}

const SPEED_TIER_LABELS: Record<OmpServiceTier, string> = {
  default: "Standard",
  priority: "Fast",
  ultrafast: "Ultrafast",
};

/**
 * T3's picker shows a `serviceTier` select whose options are labelled Fast or Ultrafast as its
 * Standard/Fast speed switch, so the labels are load-bearing.
 */
export function ompServiceTierDescriptor(model: unknown): ProviderOptionDescriptor | undefined {
  const tiers = ompSpeedTiers(model);
  if (tiers.length === 0) return undefined;
  return {
    id: OMP_SERVICE_TIER_OPTION_ID,
    label: "Speed",
    type: "select",
    options: [OMP_STANDARD_SERVICE_TIER as OmpServiceTier, ...tiers].map((tier) => ({
      id: tier,
      label: SPEED_TIER_LABELS[tier],
      ...(tier === OMP_STANDARD_SERVICE_TIER ? { isDefault: true } : {}),
    })),
  };
}

export function ompServiceTierSelection(selection: ModelSelection): OmpServiceTier | undefined {
  const value = getModelSelectionStringOptionValue(selection, OMP_SERVICE_TIER_OPTION_ID);
  return value === OMP_STANDARD_SERVICE_TIER ||
    value === OMP_FAST_SERVICE_TIER ||
    value === OMP_ULTRAFAST_SERVICE_TIER
    ? value
    : undefined;
}

function identityClass(model: unknown): string | undefined {
  return recordString(recordField(model, "identity"), "class");
}

function recordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

function recordString(input: unknown, key: string): string | undefined {
  const value = recordField(input, key);
  return typeof value === "string" ? value : undefined;
}
